import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { rehearsalSpeechPath } from '../../server/paths.mjs';

const prefix = '/api/rehearsal/speech/';
const bodyLimit = 256 * 1024;
const maxSessions = 4;
const maxPending = 8;
const sessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const problem = (message, status = 500) => Object.assign(new Error(message), { status });

/** Owns the rehearsal recognizer process; recording jobs keep their own lifecycle. */
export function createSpeechApi(headers = {}, options = {}) {
  const token = randomBytes(24).toString('hex');
  const sessions = new Map();
  const pending = new Map();
  const idleMs = options.idleMs ?? 30000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30000;
  let state = 'loading',
    message = '英文识别服务尚未加载',
    engine = null,
    child = null,
    lines = null,
    closed = false,
    nextId = 0,
    warming = null,
    resolveWarmup,
    rejectWarmup,
    startupTimer,
    processClosed = Promise.resolve(),
    stderr = '';

  function fail(error) {
    state = 'error';
    message = error.message;
    clearTimeout(startupTimer);
    rejectWarmup?.(error);
    rejectWarmup = resolveWarmup = null;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    sessions.clear();
    child?.kill();
  }

  function warmup() {
    if (closed || state === 'error') return Promise.reject(problem(message, 503));
    if (warming) return warming;
    warming = new Promise((resolve, reject) => {
      resolveWarmup = resolve;
      rejectWarmup = reject;
    });
    // Status starts loading without waiting for model initialization.
    warming.catch(() => {});
    message = '正在加载并预热英文识别模型';
    const command = options.command || process.env.STAGECUE_PYTHON || 'python';
    const args = options.args || ['-u', '-X', 'utf8', rehearsalSpeechPath];
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: options.env ? { ...process.env, ...options.env } : process.env,
      });
      processClosed = new Promise((resolve) => child.once('close', resolve));
      child.on('error', (error) => fail(problem(`英文识别服务无法启动：${error.message}`, 503)));
      child.stdin.on('error', (error) => {
        if (!closed && state !== 'error') fail(problem(`英文识别连接失败：${error.message}`, 503));
      });
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      child.on('close', (code) => {
        if (!closed && state !== 'error')
          fail(problem(`英文识别服务已退出 (${code})：${stderr.trim() || '进程连接中断'}`, 503));
      });
      lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        let result;
        try {
          result = JSON.parse(line);
          if (!result || typeof result !== 'object' || Array.isArray(result))
            throw new Error('Expected an IPC message object');
        } catch {
          fail(problem('英文识别服务返回了无效消息', 503));
          return;
        }
        if (state === 'error' || closed) return;
        if (result.type === 'ready') {
          clearTimeout(startupTimer);
          state = 'ready';
          engine = result.engine;
          message = '英文识别服务已就绪';
          resolveWarmup?.(result);
          rejectWarmup = resolveWarmup = null;
          return;
        }
        const request = pending.get(result.id);
        if (!request) {
          if (result.error) fail(problem(result.error, 503));
          return;
        }
        pending.delete(result.id);
        clearTimeout(request.timer);
        if (result.error) request.reject(problem(result.error));
        else if (result.sessionId !== request.sessionId || !Array.isArray(result.events))
          request.reject(problem('英文识别结果的会话或事件格式无效'));
        else request.resolve(result);
      });
      startupTimer = setTimeout(
        () => fail(problem('英文识别模型加载超时', 503)),
        options.startupTimeoutMs ?? 120000,
      );
      startupTimer.unref();
    } catch (error) {
      fail(problem(`英文识别服务无法启动：${error.message}`, 503));
    }
    return warming;
  }

  function request(type, data) {
    if (state !== 'ready' || closed) return Promise.reject(problem(message, 503));
    // Cancellation has four reserved slots, one for each possible active session.
    if (pending.size >= maxPending + (type === 'cancel' ? maxSessions : 0))
      return Promise.reject(problem('英文识别请求积压，请稍后重试', 429));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => fail(problem('英文识别处理超时，请重新启动本地服务', 503)),
        requestTimeoutMs,
      );
      timer.unref();
      pending.set(id, { sessionId: data.sessionId, resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, type, ...data }) + '\n');
    });
  }

  function cancel(sessionId, reason = '本轮英文识别已取消') {
    if (!sessions.delete(sessionId)) return;
    // Keep rejected requests in pending until Python replies: rapid cancellation
    // must not bypass the queue bound or deliver old results to another round.
    for (const request of pending.values())
      if (request.sessionId === sessionId) request.reject(problem(reason, 409));
    request('cancel', { sessionId }).catch(() => {});
  }

  const cleanupTimer = setInterval(
    () => {
      const now = Date.now();
      for (const [sessionId, session] of sessions)
        if (now - session.lastUsed >= idleMs) cancel(sessionId, '英文识别会话因闲置结束');
    },
    Math.min(idleMs, 1000),
  );
  cleanupTimer.unref();

  const json = (res, status, data) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      ...headers,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
  };

  async function readJson(req) {
    if (Number(req.headers['content-length']) > bodyLimit)
      throw problem('音频请求超过大小限制', 413);
    const body = await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > bodyLimit) {
          chunks.length = 0;
          reject(problem('音频请求超过大小限制', 413));
        } else chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
      req.on('aborted', () => reject(problem('音频请求已中断', 400)));
    });
    try {
      const data = JSON.parse(body);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data;
    } catch {
      throw problem('请求必须是 JSON 对象', 400);
    }
  }

  async function handle(req, res, url) {
    if (!url.pathname.startsWith(prefix)) return false;
    const action = url.pathname.slice(prefix.length);
    if (action === 'status' && req.method === 'GET') {
      warmup().catch(() => {});
      json(res, 200, { state, message, engine, token });
      return true;
    }
    if (!['start', 'audio', 'finish', 'cancel'].includes(action)) {
      json(res, 404, { error: '未知识别接口' });
      return true;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: '请使用 POST' });
      return true;
    }
    if (
      req.headers.origin !== `http://${req.headers.host}` ||
      req.headers['x-stagecue-speech-token'] !== token
    ) {
      json(res, 403, { error: '请从 StageCue 本机页面发起英文识别' });
      return true;
    }
    let session;
    let sessionId;
    try {
      const data = await readJson(req);
      sessionId = data.sessionId;
      if (!sessionPattern.test(sessionId || '')) throw problem('会话标识必须为 UUID', 400);
      if (action === 'cancel') {
        cancel(sessionId);
        json(res, 200, { sessionId, events: [] });
        return true;
      }
      if (!warming) warmup().catch(() => {});
      if (state !== 'ready') throw problem(message, 503);
      if (action === 'start') {
        if (sessions.has(sessionId) || [...pending.values()].some((p) => p.sessionId === sessionId))
          throw problem('本轮标识已经使用，请使用新的会话标识', 409);
        if (sessions.size >= maxSessions) throw problem('英文识别最多同时运行四轮', 429);
        if (pending.size >= maxPending) throw problem('英文识别请求积压，请稍后重试', 429);
        if (!Number.isFinite(data.audioOrigin) || data.audioOrigin < 0)
          throw problem('音频起点必须是本轮非负秒数', 400);
        session = { lastUsed: Date.now(), busy: true, nextSample: 0 };
        sessions.set(sessionId, session);
      } else {
        session = sessions.get(sessionId);
        if (!session) throw problem('英文识别会话已结束', 409);
        if (session.busy) throw problem('本轮音频尚在处理，请按顺序发送', 409);
      }

      let payload = { sessionId };
      let samples = 0;
      if (action === 'start') payload.audioOrigin = data.audioOrigin;
      if (action === 'audio') {
        if (!Number.isSafeInteger(data.startSample) || data.startSample !== session.nextSample)
          throw problem('音频位置不连续', 400);
        if (
          typeof data.audio !== 'string' ||
          !data.audio.length ||
          data.audio.length % 4 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(data.audio)
        )
          throw problem('音频必须是 base64 Float32 PCM', 400);
        const audio = Buffer.from(data.audio, 'base64');
        if (!audio.length || audio.length % 4 || audio.length > 16000 * 4)
          throw problem('每个音频块必须为 16 kHz 单声道 Float32，且不超过一秒', 400);
        for (let i = 0; i < audio.length; i += 4)
          if (!Number.isFinite(audio.readFloatLE(i))) throw problem('音频含有无效采样值', 400);
        samples = audio.length / 4;
        payload = { sessionId, startSample: data.startSample, audio: data.audio };
      }
      session.busy = true;
      session.lastUsed = Date.now();
      const disconnected = () => {
        if (!res.writableEnded && sessions.get(sessionId) === session)
          cancel(sessionId, '页面连接已关闭');
      };
      res.on('close', disconnected);
      try {
        const result = await request(action, payload);
        if (sessions.get(sessionId) !== session) throw problem('本轮英文识别已结束', 409);
        session.nextSample += samples;
        session.lastUsed = Date.now();
        if (action === 'finish') sessions.delete(sessionId);
        json(res, 200, { sessionId, events: result.events });
      } catch (error) {
        cancel(sessionId, error.message);
        throw error;
      } finally {
        session.busy = false;
        res.off('close', disconnected);
      }
    } catch (error) {
      json(res, error.status || 500, { error: error.message });
    }
    return true;
  }

  handle.warmup = warmup;
  handle.close = () => {
    if (!closed) {
      closed = true;
      clearInterval(cleanupTimer);
      fail(problem('英文识别服务已关闭', 503));
      lines?.close();
    }
    return processClosed;
  };
  return handle;
}
