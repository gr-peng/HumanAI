import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { repairProviders } from '../contracts.mjs';
import { createCloudRepair } from './cloud.mjs';
import { storageRoot } from '../../server/paths.mjs';
import { createRepairJobs } from './jobs.mjs';
const maxBytes = 200 * 1024 * 1024;

export function createRepairApi(headers) {
  const token = randomBytes(24).toString('hex');
  const json = (res, status, data) => {
    res.writeHead(status, {
      ...headers,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
  };
  const manager = createRepairJobs();
  const { jobs, state, remove, cleanup, launch } = manager;
  async function readJson(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error('分析数据超过限制');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const cloud = createCloudRepair({
    jobs,
    storageRoot,
    readJson,
    json,
    getActive: () => manager.active,
    setActive: (value) => {
      manager.active = value;
    },
  });
  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/repair/')) return false;
    cleanup();
    try {
      if (url.pathname === '/api/repair/config' && req.method === 'GET') {
        json(res, 200, {
          token,
          maxBytes,
          maxSeconds: 120,
          retentionHours: 2,
          localDefault: true,
          optionalCloud: true,
          providers: repairProviders,
        });
        return true;
      }
      const mutation = !['GET', 'HEAD'].includes(req.method);
      if (mutation) {
        const origin = `http://${req.headers.host}`;
        if (req.headers.origin !== origin || req.headers['x-stagecue-token'] !== token) {
          json(res, 403, { error: '请从 StageCue 本机页面发起操作' });
          return true;
        }
      }
      if (await cloud.route(req, res, url)) return true;
      if (url.pathname === '/api/repair/jobs' && req.method === 'POST') {
        if (manager.active) {
          json(res, 409, { error: '请等待当前处理任务完成' });
          return true;
        }
        if (jobs.size >= 4) {
          json(res, 409, { error: '本机最多保留 4 个片段，请先清除旧片段' });
          return true;
        }
        if (Number(req.headers['content-length']) > maxBytes) {
          json(res, 413, { error: '视频请小于 200 MB' });
          return true;
        }
        const id = randomUUID(),
          dir = path.join(storageRoot, id);
        fs.mkdirSync(dir, { recursive: true });
        const job = {
          id,
          dir,
          state: 'uploading',
          updated: Date.now(),
          progress: 0,
          message: '正在接收本机文件',
        };
        jobs.set(id, job);
        manager.active = id;
        let size = 0;
        const file = fs.openSync(path.join(dir, 'source.bin'), 'wx');
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > maxBytes) throw new Error('视频超过 200 MB 限制');
            fs.writeSync(file, chunk);
          }
          if (size < 100) throw new Error('文件为空或无效');
        } catch (error) {
          fs.closeSync(file);
          manager.active = null;
          remove(job);
          throw error;
        }
        fs.closeSync(file);
        manager.active = null;
        launch(job, 'prepare');
        json(res, 202, state(job));
        return true;
      }
      const match = url.pathname.match(
        /^\/api\/repair\/jobs\/([-a-f0-9]{36})(?:\/(render|cancel|delete))?$/,
      );
      if (match) {
        const job = jobs.get(match[1]);
        if (!job) {
          json(res, 404, { error: '本机片段已过期，请重新选择文件' });
          return true;
        }
        job.updated = Date.now();
        if (req.method === 'GET' && !match[2]) {
          json(res, 200, state(job));
          return true;
        }
        if (req.method === 'POST' && match[2] === 'render') {
          if (!job.analysis || manager.active) {
            json(res, 409, { error: '片段尚未准备好，或有任务正在运行' });
            return true;
          }
          const data = await readJson(req);
          if (manager.active) {
            json(res, 409, { error: '请等待当前处理任务完成' });
            return true;
          }
          if (
            !Array.isArray(data.segments) ||
            !Array.isArray(data.poses) ||
            data.poses.length > 800 ||
            data.segments.length > 200
          )
            throw new Error('无效的分析结果');
          fs.writeFileSync(path.join(job.dir, 'request.json'), JSON.stringify(data));
          job.report = null;
          launch(job, 'render');
          json(res, 202, state(job));
          return true;
        }
        if (req.method === 'POST' && ['cancel', 'delete'].includes(match[2])) {
          if (['synthesizing', 'lipsyncing'].includes(job.cloud?.state))
            throw new Error('云端请求已提交，请等待完成再清除；关闭页面不会取消外部计费。');
          if (job.cloud?.state === 'assembling' || (manager.active === job.id && !job.child))
            throw new Error('本机正在接收或处理片段，请等待完成再清除。');
          if (job.child) {
            fs.writeFileSync(path.join(job.dir, 'cancel'), 'user');
            job.message = '正在停止本机处理…';
            await job.done;
          }
          if (match[2] === 'delete') {
            remove(job);
            json(res, 200, { deleted: true });
          } else json(res, 200, state(job));
          return true;
        }
      }
      const media = url.pathname.match(
        /^\/api\/repair\/files\/([-a-f0-9]{36})\/(original\.mp4|analysis\.wav|result\.mp4|result\.wav|report\.json|cloud-preview\.wav|cloud-result\.(?:mp4|wav)|cloud-report\.json)$/,
      );
      if (media && ['GET', 'HEAD'].includes(req.method)) {
        const job = jobs.get(media[1]);
        if (!job) {
          json(res, 404, { error: '片段已过期' });
          return true;
        }
        if (
          media[2].startsWith('cloud-') &&
          !(media[2] === 'cloud-preview.wav'
            ? ['preview', 'lipsyncing', 'complete'].includes(job.cloud?.state)
            : job.cloud?.state === 'complete')
        ) {
          json(res, 404, { error: '云端版本尚未就绪' });
          return true;
        }
        const file = path.join(job.dir, media[2]);
        if (!fs.existsSync(file)) {
          json(res, 404, { error: '文件尚未生成' });
          return true;
        }
        const stat = fs.statSync(file),
          type = media[2].endsWith('.mp4')
            ? 'video/mp4'
            : media[2].endsWith('.wav')
              ? 'audio/wav'
              : 'application/json';
        let start = 0,
          end = stat.size - 1,
          code = 200;
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        if (range) {
          start = Number(range[1]);
          end = range[2] ? Math.min(Number(range[2]), end) : end;
          if (start > end || start >= stat.size) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
            return true;
          }
          code = 206;
        }
        res.writeHead(code, {
          ...headers,
          'Content-Type': type,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'Content-Length': end - start + 1,
          ...(code === 206 ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {}),
        });
        if (req.method === 'HEAD') {
          res.end();
          return true;
        }
        const stream = fs.createReadStream(file, { start, end });
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
        return true;
      }
      json(res, 404, { error: '未找到修复操作' });
      return true;
    } catch (error) {
      json(res, 400, { error: error.message });
      return true;
    }
  }
  handle.close = manager.close;
  return handle;
}
