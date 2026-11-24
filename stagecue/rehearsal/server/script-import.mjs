import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const maxBytes = 2 * 1024 * 1024;
const maxCharacters = 15000;
const parserPath = fileURLToPath(new URL('./script_extract.py', import.meta.url));
const problem = (message, status = 400) => Object.assign(new Error(message), { status });

export async function extractScript(data, format, options = {}) {
  if (!['txt', 'docx'].includes(format))
    throw problem('只支持 TXT 和 DOCX；PDF、OCR 和旧版 DOC 暂不支持，请改选文件或改用 UTF-8 TXT');
  if (data.length > maxBytes) throw problem('讲稿文件不能超过 2 MB', 413);
  if (!data.length) throw problem('讲稿文件为空，请改选文件或改用 UTF-8 TXT');
  let text;
  if (format === 'txt') {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      throw problem('TXT 需要使用 UTF-8 编码，请另存为 UTF-8 后重新导入');
    }
    if (text.includes('\0')) throw problem('TXT 含有二进制内容，请改选文本文件或改用 UTF-8 TXT');
  } else {
    text = await new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(problem('讲稿导入已取消', 499));
        return;
      }
      const child = spawn(
        options.python || process.env.STAGECUE_PYTHON || 'python',
        ['-X', 'utf8', parserPath],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let output = '',
        finished = false;
      const finish = (error, value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        if (error) {
          child.kill();
          reject(error);
        } else resolve(value);
      };
      const abort = () => finish(problem('讲稿导入已取消', 499));
      const timer = setTimeout(
        () => finish(problem('DOCX 提取超时，请另存为 UTF-8 TXT 后重新导入', 503)),
        10000,
      );
      timer.unref();
      options.signal?.addEventListener('abort', abort, { once: true });
      child.on('error', () =>
        finish(problem('无法启动 DOCX 提取，请在 humanAI 环境运行服务或改用 UTF-8 TXT', 503)),
      );
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') finish(problem('DOCX 提取连接中断', 503));
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        output += chunk;
        if (output.length > 128 * 1024) finish(problem('DOCX 提取内容过大，请缩短正文', 413));
      });
      child.stderr.resume();
      child.on('close', (code) => {
        if (finished) return;
        if (code !== 0) {
          finish(problem('DOCX 提取失败，请确认文件有效后重新选择', 503));
          return;
        }
        try {
          const result = JSON.parse(output);
          if (result.error) finish(problem(result.error));
          else if (typeof result.text !== 'string') finish(problem('DOCX 提取未返回正文', 503));
          else finish(null, result.text);
        } catch {
          finish(problem('DOCX 提取未返回有效结果', 503));
        }
      });
      child.stdin.end(data);
    });
  }
  text = text.replace(/\r\n?/g, '\n');
  if (text.length > maxCharacters)
    throw problem('讲稿不能超过 15000 个字符，请只导入需要练习的部分', 413);
  if (!text.trim()) throw problem('讲稿没有可导入的文字，请改选文件或改用 UTF-8 TXT');
  return {
    text,
    format,
    warnings:
      format === 'docx'
        ? [
            '仅导入正文与表格文字；图片、页眉页脚、批注和格式不保留。修订保留插入文字，忽略删除文字。请检查预览。',
          ]
        : [],
  };
}

/** Stateless, local-only import; it owns no recording or recognition resources. */
export function createScriptImportApi(headers = {}, options = {}) {
  const active = new Set();
  const json = (res, status, data) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
  };
  const handle = async (req, res, url) => {
    if (url.pathname !== '/api/rehearsal/script/import') return false;
    if (req.method !== 'POST') {
      json(res, 405, { error: '请使用 POST 导入讲稿' });
      return true;
    }
    if (req.headers.origin !== `http://${req.headers.host}`) {
      json(res, 403, { error: '请从 StageCue 本机页面导入讲稿' });
      return true;
    }
    const controller = new AbortController();
    const disconnect = () => {
      if (!res.writableEnded) controller.abort();
    };
    try {
      if (active.size >= 2) throw problem('讲稿正在导入，请稍后重试', 429);
      const format = url.searchParams.get('format');
      if (!['txt', 'docx'].includes(format))
        throw problem('只支持 TXT 和 DOCX；PDF、OCR 和旧版 DOC 暂不支持，请改选文件或改用 UTF-8 TXT');
      if (Number(req.headers['content-length']) > maxBytes)
        throw problem('讲稿文件不能超过 2 MB', 413);
      active.add(controller);
      res.on('close', disconnect);
      const chunks = [];
      let size = 0;
      await new Promise((resolve, reject) => {
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            chunks.length = 0;
            reject(problem('讲稿文件不能超过 2 MB', 413));
          } else chunks.push(chunk);
        });
        req.on('end', resolve);
        req.on('error', reject);
        req.on('aborted', () => reject(problem('讲稿导入已取消', 499)));
      });
      const result = await extractScript(Buffer.concat(chunks), format, {
        python: options.python,
        signal: controller.signal,
      });
      json(res, 200, result);
    } catch (error) {
      json(res, error.status || 500, { error: error.message });
    } finally {
      active.delete(controller);
      res.off('close', disconnect);
    }
    return true;
  };
  handle.close = () => {
    for (const controller of active) controller.abort();
  };
  return handle;
}
