import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { storageRoot as defaultStorageRoot, processorPaths } from '../../server/paths.mjs';

/** One cache and mutex for local processors and optional cloud jobs. */
export function createRepairJobs({
  storageRoot = defaultStorageRoot,
  processorPath = processorPaths.repair,
} = {}) {
  const jobs = new Map();
  let active = null;
  function state(job) {
    return {
      id: job.id,
      state: job.state,
      progress: job.progress,
      message: job.message,
      analysis: job.analysis,
      report: job.report,
      files: job.analysis
        ? {
            original: `/api/repair/files/${job.id}/original.mp4`,
            audio: `/api/repair/files/${job.id}/analysis.wav`,
            result: `/api/repair/files/${job.id}/result.mp4`,
            resultAudio: `/api/repair/files/${job.id}/result.wav`,
            report: `/api/repair/files/${job.id}/report.json`,
          }
        : null,
    };
  }

  function remove(job) {
    const target = path.resolve(job.dir);
    if (
      path.dirname(target) !== path.resolve(storageRoot) ||
      !/^[-a-f0-9]{36}$/.test(path.basename(target))
    )
      throw new Error('Unsafe cache path');
    fs.rmSync(target, { recursive: true, force: true });
    jobs.delete(job.id);
  }

  function cleanup() {
    for (const job of jobs.values())
      if (Date.now() - job.updated > 2 * 3600e3 && active !== job.id) remove(job);
    if (fs.existsSync(storageRoot))
      for (const entry of fs.readdirSync(storageRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[-a-f0-9]{36}$/.test(entry.name) && !jobs.has(entry.name)) {
          const dir = path.resolve(storageRoot, entry.name);
          if (
            path.dirname(dir) === path.resolve(storageRoot) &&
            Date.now() - fs.statSync(dir).mtimeMs > 2 * 3600e3
          )
            fs.rmSync(dir, { recursive: true, force: true });
        }
      }
  }

  function launch(job, action) {
    if (active) throw new Error('已有任务正在处理，请等待当前任务完成');
    active = job.id;
    job.state = action === 'prepare' ? 'preparing' : 'rendering';
    job.progress = 0;
    job.updated = Date.now();
    job.message = action === 'prepare' ? '准备本机音视频…' : '开始生成修复版本…';
    fs.rmSync(path.join(job.dir, 'cancel'), { force: true });
    const child = spawn(
      process.env.STAGECUE_PYTHON || 'python',
      ['-X', 'utf8', processorPath, action, job.dir],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    job.child = child;
    let buffer = '',
      errors = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          job.progress = event.progress ?? job.progress;
          job.message = event.message || job.message;
        } catch {}
      }
    });
    child.stderr.on('data', (chunk) => {
      errors = (errors + chunk).slice(-5000);
    });
    job.done = new Promise((resolve) => {
      let finished = false;
      const finish = (code, error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        job.child = null;
        active = null;
        job.updated = Date.now();
        const cancelled = fs.existsSync(path.join(job.dir, 'cancel'));
        if (code === 0) {
          try {
            job.analysis = JSON.parse(fs.readFileSync(path.join(job.dir, 'analysis.json'), 'utf8'));
            if (action === 'render')
              job.report = JSON.parse(fs.readFileSync(path.join(job.dir, 'report.json'), 'utf8'));
            job.state = action === 'render' ? 'complete' : 'ready';
            job.progress = 100;
            job.message =
              action === 'render'
                ? '修复版本已生成，请试听并检查动作。'
                : '音视频已就绪，可以开始分析。';
          } catch (e) {
            job.state = 'error';
            job.message = e.message;
          }
        } else {
          job.state = cancelled ? 'cancelled' : 'error';
          job.message = cancelled
            ? '已取消，原始文件未被修改。'
            : error?.message ||
              errors.trim().split('\n').at(-1) ||
              '处理失败，请检查本机 FFmpeg 与 Python 依赖。';
        }
        resolve();
      };
      const timeout = setTimeout(() => {
        fs.writeFileSync(path.join(job.dir, 'cancel'), 'timeout');
        job.message = '任务超时，正在停止…';
        setTimeout(() => child.kill(), 5000).unref();
      }, 15 * 60e3);
      timeout.unref();
      child.on('error', (error) => finish(1, error));
      child.on('close', (code) => finish(code));
    });
  }

  const cleanupTimer = setInterval(cleanup, 60000);
  cleanupTimer.unref();
  cleanup();
  function close() {
    clearInterval(cleanupTimer);
    for (const job of jobs.values())
      if (job.child) fs.writeFileSync(path.join(job.dir, 'cancel'), 'server closed');
  }
  return {
    jobs,
    state,
    remove,
    cleanup,
    launch,
    close,
    get active() {
      return active;
    },
    set active(value) {
      active = value;
    },
  };
}
