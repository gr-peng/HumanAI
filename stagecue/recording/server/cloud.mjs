// Explicit opt-in, short sentence repair. Secrets live only in the server process.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { processorPaths } from '../../server/paths.mjs';
const round = (n) => Math.ceil(n * 100) / 100;
export function validateEdit(data, duration) {
  const start = Number(data.start),
    end = Number(data.end),
    text = String(data.text || '').trim();
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end > duration ||
    end - start < 2 ||
    end - start > 12
  )
    throw new Error('请选择原片内 2–12 秒的完整短句，边界尽量放在停顿处。');
  if (!text || text.length > 350) throw new Error('新台词请输入 1–350 个字符。');
  if (data.uploadAuthorized !== true || data.ownVoiceConfirmed !== true)
    throw new Error('请确认上传内容及本人声音授权。');
  return {
    start,
    end,
    text,
    previousText: String(data.previousText || '').slice(0, 350),
    nextText: String(data.nextText || '').slice(0, 350),
  };
}
export function estimateEdit(edit, rates) {
  // Count contextual text as well: a deliberately conservative reservation, not a bill.
  return {
    tts: round(
      (((edit.text.length + edit.previousText.length + edit.nextText.length) * rates.ttsPer1k) /
        1000) *
        1.25,
    ),
    sync: round((edit.end - edit.start + 0.08) * rates.syncPerSecond * 1.25),
  };
}
async function bounded(response, maxBytes) {
  if (!response.ok)
    throw new Error(
      `外部服务返回 HTTP ${response.status}；请检查账户额度、权限和服务状态。未自动重试。`,
    );
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('服务输出超过本地大小限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export function createCloudRepair({
  jobs,
  storageRoot,
  readJson,
  json,
  getActive,
  setActive,
  fetcher = fetch,
  processor = null,
  pollMs = 2500,
}) {
  let credentials = {
    elevenKey: process.env.ELEVENLABS_API_KEY || '',
    syncKey: process.env.SYNC_API_KEY || '',
    voiceId: process.env.ELEVENLABS_VOICE_ID || '',
    rates: null,
  };
  const ledgerPath = path.join(storageRoot, 'cloud-budget.json');
  let ledger = { budget: 50, subscription: 0, reservations: [] };
  if (fs.existsSync(ledgerPath)) {
    ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (!Array.isArray(ledger.reservations) || !Number.isFinite(ledger.subscription))
      throw new Error('云端预算记录损坏，请检查 cloud-budget.json');
  }
  const used = () =>
    round(ledger.subscription + ledger.reservations.reduce((n, x) => n + x.amount, 0));
  const saveLedger = () => {
    fs.mkdirSync(storageRoot, { recursive: true });
    fs.writeFileSync(ledgerPath + '.tmp', JSON.stringify(ledger, null, 2));
    fs.renameSync(ledgerPath + '.tmp', ledgerPath);
  };
  function reserve(amount, stage, id) {
    if (!Number.isFinite(amount) || amount <= 0 || used() + amount > 50)
      throw new Error('该请求将超过本轮 50 元估算预算，已阻止提交。');
    ledger.reservations.push({ id, stage, amount, at: new Date().toISOString() });
    saveLedger();
  }
  const config = () => ({
    elevenConfigured: !!credentials.elevenKey,
    syncConfigured: !!credentials.syncKey,
    voiceConfigured: !!credentials.voiceId,
    rates: credentials.rates,
    budgetRmb: 50,
    reservedRmb: used(),
    subscriptionRmb: ledger.subscription,
    models: { tts: 'eleven_multilingual_v2', lipsync: 'lipsync-2' },
    verifiedWithRealProvider: false,
  });
  const state = (job) =>
    job.cloud
      ? {
          ...job.cloud,
          files: {
            preview: `/api/repair/files/${job.id}/cloud-preview.wav`,
            video: `/api/repair/files/${job.id}/cloud-result.mp4`,
            audio: `/api/repair/files/${job.id}/cloud-result.wav`,
            report: `/api/repair/files/${job.id}/cloud-report.json`,
          },
        }
      : { state: 'idle' };
  async function processLocal(job, action) {
    if (processor) return processor(job, action);
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.env.STAGECUE_PYTHON || 'python',
        ['-X', 'utf8', processorPaths.cloud, action, job.dir],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let error = '';
      child.stderr.on('data', (b) => (error = (error + b).slice(-2000)));
      const timeout = setTimeout(() => child.kill(), 120000);
      child.on('error', (e) => {
        clearTimeout(timeout);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        code === 0
          ? resolve()
          : reject(new Error(error.trim().split('\n').at(-1) || '本地拼接超时或失败'));
      });
    });
  }
  function launch(job, action, task) {
    setActive(job.id);
    job.cloud.state = action;
    job.cloud.message = {
      synthesizing: '生成短句配音…',
      lipsyncing: '生成短句口型并拼回原片…',
      assembling: '对齐导入片段的声音与画面，拼回所选版本…',
    }[action];
    job.cloudDone = (async () => {
      try {
        await task();
      } catch (error) {
        job.cloud.state = 'error';
        job.cloud.message = error.message;
      } finally {
        job.updated = Date.now();
        setActive(null);
      }
    })();
  }
  async function route(req, res, url) {
    if (url.pathname === '/api/repair/cloud/config' && req.method === 'GET') {
      json(res, 200, config());
      return true;
    }
    if (url.pathname === '/api/repair/cloud/credentials' && req.method === 'POST') {
      const data = await readJson(req);
      if (getActive()) throw new Error('当前任务结束后再修改配置');
      if (data.clear) {
        credentials = { elevenKey: '', syncKey: '', voiceId: '', rates: null };
        json(res, 200, config());
        return true;
      }
      const next = { ...credentials };
      for (const key of ['elevenKey', 'syncKey', 'voiceId'])
        if (data[key]) {
          const value = String(data[key]).trim();
          const pattern = key === 'voiceId' ? /^[-_a-zA-Z0-9]+$/ : /^[-_.a-zA-Z0-9]+$/;
          if (value.length > 512 || !pattern.test(value))
            throw new Error('密钥或 Voice ID 格式无效');
          next[key] = value;
        }
      if (data.credentialsOnly === true) {
        credentials = { ...next, rates: null };
        json(res, 200, config());
        return true;
      }
      const rates = { ttsPer1k: Number(data.ttsPer1k), syncPerSecond: Number(data.syncPerSecond) };
      const subscription = Number(data.subscriptionRmb);
      if (
        data.pricesConfirmed !== true ||
        !Object.values(rates).every((x) => Number.isFinite(x) && x > 0) ||
        !Number.isFinite(subscription) ||
        subscription < ledger.subscription ||
        subscription > 50
      )
        throw new Error(
          '请按账户实际价格填写正数人民币单价，并确认价格。订阅累计费用不可小于已记金额或超过 50 元。',
        );
      if (subscription + used() - ledger.subscription > 50)
        throw new Error('订阅费用与已预留费用合计超过 50 元');
      next.rates = rates;
      ledger.subscription = subscription;
      saveLedger();
      credentials = next;
      json(res, 200, config());
      return true;
    }
    const match = url.pathname.match(
      /^\/api\/repair\/jobs\/([-a-f0-9]{36})\/cloud\/(status|preview|lipsync|import)$/,
    );
    if (!match) return false;
    const job = jobs.get(match[1]);
    if (!job?.analysis) throw new Error('片段尚未就绪或已过期');
    job.updated = Date.now();
    if (match[2] === 'status' && req.method === 'GET') {
      json(res, 200, state(job));
      return true;
    }
    if (req.method !== 'POST') return false;
    if (match[2] === 'import') {
      if (getActive()) throw new Error('已有任务正在进行，请等待完成');
      const start = Number(url.searchParams.get('start') ?? NaN);
      const end = Number(url.searchParams.get('end'));
      const useLocalRepair = url.searchParams.get('base') === 'repaired';
      if (
        !Number.isFinite(start + end) ||
        start < 0 ||
        end > job.analysis.duration ||
        end - start < 2 ||
        end - start > 15
      )
        throw new Error('请选择原片内 2–15 秒的替换范围');
      if (useLocalRepair && (job.state !== 'complete' || !job.report))
        throw new Error('请先生成本地修复版，或以原片为底片');
      const limit = 80 * 1024 * 1024;
      if (Number(req.headers['content-length']) > limit) throw new Error('替换片段最大 80 MB');
      setActive(job.id);
      try {
        const bytes = await bounded({ ok: true, body: req }, limit);
        if (bytes.length < 100) throw new Error('请选择一个有效的含声音视频');
        fs.writeFileSync(path.join(job.dir, 'replacement.bin'), bytes);
        const edit = { start, end, text: '', previousText: '', nextText: '' };
        const estimate = { tts: 0, sync: 0 };
        job.cloud = { edit, estimate, useLocalRepair, source: 'import', actionId: randomUUID() };
        fs.writeFileSync(path.join(job.dir, 'cloud-edit.json'), JSON.stringify(job.cloud, null, 2));
        fs.rmSync(path.join(job.dir, 'cancel'), { force: true });
        launch(job, 'assembling', async () => {
          await processLocal(job, 'import');
          job.cloud.state = 'complete';
          job.cloud.message = '已在本机替换选区并导出完整音视频。请试听前后衔接。';
        });
      } catch (error) {
        setActive(null);
        throw error;
      }
      json(res, 202, state(job));
      return true;
    }
    const data = await readJson(req);
    if (getActive()) throw new Error('已有任务正在进行，请等待完成');
    const keys = { ...credentials };
    if (!keys.rates) throw new Error('请先配置服务、账户单价和预算');
    if (match[2] === 'preview') {
      if (!keys.elevenKey || !keys.voiceId)
        throw new Error('尚未配置 ElevenLabs Key 和本人的 Voice ID');
      const edit = validateEdit(data, job.analysis.duration),
        estimate = estimateEdit(edit, keys.rates),
        actionId = randomUUID();
      if (used() + estimate.tts + estimate.sync > 50)
        throw new Error('配音及后续口型的合计估算超出剩余预算');
      reserve(estimate.tts, 'tts', actionId);
      job.cloud = {
        state: 'synthesizing',
        edit,
        estimate,
        actionId,
        model: 'eleven_multilingual_v2',
        generatedWords: true,
        lipSyncApplied: false,
        generatedGestures: false,
      };
      fs.writeFileSync(path.join(job.dir, 'cloud-edit.json'), JSON.stringify(job.cloud, null, 2));
      fs.rmSync(path.join(job.dir, 'cancel'), { force: true });
      launch(job, 'synthesizing', async () => {
        const response = await fetcher(
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(keys.voiceId)}?output_format=mp3_44100_128`,
          {
            method: 'POST',
            headers: { 'xi-api-key': keys.elevenKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: edit.text,
              model_id: 'eleven_multilingual_v2',
              previous_text: edit.previousText || undefined,
              next_text: edit.nextText || undefined,
              voice_settings: { stability: 0.5, similarity_boost: 0.75, use_speaker_boost: true },
            }),
            signal: AbortSignal.timeout(90000),
          },
        );
        fs.writeFileSync(
          path.join(job.dir, 'cloud-tts.mp3'),
          await bounded(response, 10 * 1024 * 1024),
        );
        await processLocal(job, 'preview');
        job.cloud.state = 'preview';
        job.cloud.message = '新声音已生成。请试听整句及衔接，再确认上传这段画面生成口型。';
      });
    } else if (match[2] === 'lipsync') {
      if (!keys.syncKey) throw new Error('尚未配置 Sync API Key');
      if (
        job.cloud?.state !== 'preview' ||
        data.actionId !== job.cloud.actionId ||
        data.audioApproved !== true ||
        data.uploadAuthorized !== true
      )
        throw new Error('请先试听并确认当前配音预览和画面上传');
      job.cloud.estimate.sync = Math.max(
        job.cloud.estimate.sync,
        estimateEdit(job.cloud.edit, keys.rates).sync,
      );
      const requestId = randomUUID();
      reserve(job.cloud.estimate.sync, 'lipsync', requestId);
      job.cloud.syncRequestId = requestId;
      fs.writeFileSync(path.join(job.dir, 'cloud-edit.json'), JSON.stringify(job.cloud, null, 2));
      launch(job, 'lipsyncing', async () => {
        const form = new FormData();
        form.append('model', 'lipsync-2');
        form.append(
          'video',
          new Blob([fs.readFileSync(path.join(job.dir, 'cloud-input.mp4'))], { type: 'video/mp4' }),
          'sentence.mp4',
        );
        form.append(
          'audio',
          new Blob([fs.readFileSync(path.join(job.dir, 'cloud-preview.wav'))], {
            type: 'audio/wav',
          }),
          'sentence.wav',
        );
        const response = await fetcher('https://api.sync.so/v2/generate', {
          method: 'POST',
          headers: { 'x-api-key': keys.syncKey, 'Idempotency-Key': requestId },
          body: form,
          signal: AbortSignal.timeout(90000),
        });
        let result = JSON.parse((await bounded(response, 1024 * 1024)).toString());
        if (!result.id || !/^[-a-zA-Z0-9_]+$/.test(result.id))
          throw new Error('服务未返回有效任务 ID；请检查账户任务记录，不会自动重试');
        job.cloud.providerJobId = result.id;
        fs.writeFileSync(path.join(job.dir, 'cloud-edit.json'), JSON.stringify(job.cloud, null, 2));
        const until = Date.now() + 10 * 60e3;
        while (!['COMPLETED', 'FAILED', 'REJECTED'].includes(result.status) && Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, pollMs));
          result = JSON.parse(
            (
              await bounded(
                await fetcher(`https://api.sync.so/v2/generate/${job.cloud.providerJobId}`, {
                  headers: { 'x-api-key': keys.syncKey },
                  signal: AbortSignal.timeout(20000),
                }),
                1024 * 1024,
              )
            ).toString(),
          );
        }
        if (result.status !== 'COMPLETED' || !result.outputUrl)
          throw new Error(
            `口型任务 ${job.cloud.providerJobId}：${result.status || '状态未知'}。可在服务控制台核对；未自动重试或再次收费。`,
          );
        const output = new URL(result.outputUrl);
        // No credentials on media download. Reject private addresses and redirects.
        if (
          output.protocol !== 'https:' ||
          output.username ||
          output.password ||
          !(
            output.hostname === 'storage.googleapis.com' ||
            /(^|\.)(sync\.so|synclabs\.so|amazonaws\.com|cloudfront\.net|replicate\.delivery)$/.test(
              output.hostname,
            )
          )
        )
          throw new Error('服务返回了尚未允许的下载域名，请从 Sync 控制台下载成片。');
        const video = await fetcher(output, {
          redirect: 'error',
          signal: AbortSignal.timeout(90000),
        });
        fs.writeFileSync(
          path.join(job.dir, 'cloud-generated.mp4'),
          await bounded(video, 80 * 1024 * 1024),
        );
        await processLocal(job, 'assemble');
        job.cloud.state = 'complete';
        job.cloud.lipSyncApplied = true;
        job.cloud.message = '换词与口型版本已生成。请对比音色、句子衔接和嘴部画面。';
      });
    }
    json(res, 202, state(job));
    return true;
  }
  return { route, config };
}
