// Offline, deterministic rule replay. No camera, microphone or network access.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PoseTracker, poseFeatures } from '../stagecue/rehearsal/tracking.mjs';
import { HeadCoach } from '../stagecue/rehearsal/coaching.mjs';
import { CuePolicy } from '../stagecue/rehearsal/cues.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = path.join(root, 'stagecue/tests/fixtures/rehearsal-baseline.json');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const rounded = (value) => Math.round(value * 1000) / 1000;

export function validateManifest(manifest) {
  const errors = [];
  const ids = new Set();
  const participants = new Map();
  for (const item of manifest.humanScenarios || []) {
    if (!item.id || ids.has(item.id)) errors.push(`Missing or duplicate scenario id: ${item.id}`);
    ids.add(item.id);
    if (!['calibration', 'held-out'].includes(item.split)) errors.push(`${item.id}: invalid split`);
    if (!['pending', 'collected', 'annotated'].includes(item.status))
      errors.push(`${item.id}: invalid collection status`);
    if (item.status !== 'pending') {
      for (const field of ['participant', 'consentRecord', 'mediaPath'])
        if (!item[field])
          errors.push(`${item.id}: ${field} required before collection is complete`);
      if (item.status === 'annotated' && !item.annotationPath)
        errors.push(`${item.id}: annotationPath required`);
    }
    if (item.participant) {
      const previous = participants.get(item.participant);
      if (previous && previous !== item.split)
        errors.push(`${item.id}: participant ${item.participant} appears in both splits`);
      participants.set(item.participant, item.split);
    }
  }
  if (!ids.size) errors.push('No human collection scenarios');
  return errors;
}

// Fixed keyframe columns: session seconds, lateral x offset, head roll degrees,
// visibility. Interpolate geometry only; missing tracking is a step state.
function sample(trace, t) {
  const keys = trace.keyframes;
  let index = keys.findIndex((frame) => frame[0] > t);
  if (index === -1) index = keys.length;
  const a = keys[Math.max(0, index - 1)],
    b = keys[Math.min(keys.length - 1, index)];
  const fraction = b[0] === a[0] ? 0 : (t - a[0]) / (b[0] - a[0]);
  if (!a[3]) return null;
  const x = a[1] + (b[1] - a[1]) * fraction;
  const tilt = a[2] + (b[2] - a[2]) * fraction;
  const points = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0 }));
  points[11] = { x: 0.35 + x, y: 0.4, visibility: a[3] };
  points[12] = { x: 0.65 + x, y: 0.4, visibility: a[3] };
  points[23] = { x: 0.38 + x, y: 0.75, visibility: a[3] };
  points[24] = { x: 0.62 + x, y: 0.75, visibility: a[3] };
  const dy = Math.tan((tilt * Math.PI) / 180) * 0.1 * trace.aspect;
  points[2] = { x: 0.45 + x, y: 0.22 - dy / 2, visibility: a[3] };
  points[5] = { x: 0.55 + x, y: 0.22 + dy / 2, visibility: a[3] };
  return points;
}

export function replayTrace(trace) {
  const pose = new PoseTracker(),
    head = new HeadCoach(),
    policy = new CuePolicy();
  const timeline = [],
    cues = [];
  const settings = {
    pace: false,
    posture: true,
    timer: false,
    head: true,
    cooldown: 20,
    duration: 5,
    minRate: 110,
    maxRate: 160,
    unit: '词/分',
  };
  for (let tick = 0; tick <= Math.round(trace.keyframes.at(-1)[0] / trace.interval); tick++) {
    const time = rounded(tick * trace.interval),
      points = sample(trace, time);
    const p = pose.update(poseFeatures(points, trace.aspect), time);
    const h = head.update(points, time, trace.aspect);
    const extraCandidates = h?.tilted
      ? [{ id: 'head', type: 'head', priority: 2, title: '头部回到自然位置' }]
      : [];
    const events = policy.update({
      now: time,
      pose: p,
      voiceActive: false,
      settings,
      extraCandidates,
    });
    for (const cue of events) cues.push({ time, id: cue.id });
    timeline.push({
      time,
      valid: p.valid,
      calibrated: p.calibrated,
      sway: !!p.sway,
      headReady: !!h?.ready,
      tilted: !!h?.tilted,
      range: Number.isFinite(p.range) ? rounded(p.range) : null,
      headDelta: Number.isFinite(h?.delta) ? rounded(h.delta) : null,
    });
  }
  const summary = {
    frames: timeline.length,
    invalidFrames: timeline.filter((x) => !x.valid).length,
    firstCalibratedAt: timeline.find((x) => x.valid && x.calibrated)?.time ?? null,
    firstSwayAt: timeline.find((x) => x.sway)?.time ?? null,
    firstTiltAt: timeline.find((x) => x.tilted)?.time ?? null,
    lastSway: timeline.at(-1).sway,
    lastHeadReady: timeline.at(-1).headReady,
    cues,
  };
  const failures = Object.entries(trace.expected).flatMap(([key, expected]) =>
    JSON.stringify(summary[key]) === JSON.stringify(expected)
      ? []
      : [`${key}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(summary[key])}`],
  );
  return { id: trace.id, summary, failures, timeline };
}

export function replayBaseline(fixture = readJson(fixturePath)) {
  return {
    schema: 'stagecue-rule-baseline-v1',
    fixtureSha256: hash(JSON.stringify(fixture.syntheticTraces)),
    evidence: 'synthetic-landmarks; tests existing rules, not model accuracy or human performance',
    traces: fixture.syntheticTraces.map(replayTrace),
  };
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout?.trim() || '',
    error: result.error?.message || result.stderr?.trim() || null,
  };
}

function environment(python) {
  if (!python)
    throw new Error('Pass --python with the humanAI python executable; no base fallback.');
  const script = `import sys,json,importlib.metadata as m,importlib.util
names=['numpy','opencv-python','faster-whisper','ctranslate2','sherpa-onnx','onnxruntime','librosa','pypdf','python-docx']
packages={}
for name in names:
 try: packages[name]=m.version(name)
 except m.PackageNotFoundError: packages[name]=None
modules={}
for name in ['numpy','cv2']:
 try:
  module=__import__(name); modules[name]=getattr(module,'__version__','unknown')
 except Exception as error: modules[name]={'error':str(error)}
print(json.dumps({'executable':sys.executable,'prefix':sys.prefix,'version':sys.version,'packages':packages,'modules':modules}))`;
  const probe = run(python, ['-c', script]);
  if (!probe.ok) throw new Error(`humanAI probe failed: ${probe.error}`);
  const interpreter = JSON.parse(probe.stdout);
  if (path.basename(interpreter.prefix).toLowerCase() !== 'humanai')
    throw new Error(`Expected humanAI environment, got ${interpreter.prefix}`);
  const manifest = readJson(path.join(root, 'stagecue/asset-manifest.json'));
  const assets = manifest.files.map((asset) => {
    const file = path.join(root, 'stagecue', asset.file);
    const data = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const sha256 = data ? hash(data) : null;
    return {
      file: asset.file,
      source: asset.url,
      bytes: data?.length ?? 0,
      sha256,
      expectedSha256: asset.sha256,
      verified: sha256 === asset.sha256,
    };
  });
  const status = run('git', ['status', '--short']);
  const sources = ['stagecue/rehearsal', 'stagecue/shared', 'tools/rehearsal-baseline.mjs'];
  const code = {};
  function visit(relative) {
    const absolute = path.join(root, relative);
    if (fs.statSync(absolute).isDirectory()) {
      for (const entry of fs.readdirSync(absolute).sort()) visit(`${relative}/${entry}`);
    } else if (/\.(mjs|html|css)$/.test(relative)) code[relative] = hash(fs.readFileSync(absolute));
  }
  sources.forEach(visit);
  return {
    capturedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    python: interpreter,
    gpu: run('nvidia-smi', [
      '--query-gpu=name,driver_version,memory.total',
      '--format=csv,noheader',
    ]),
    git: {
      head: run('git', ['rev-parse', 'HEAD']),
      branch: run('git', ['branch', '--show-current']),
      status,
      dirty: status.ok ? status.stdout.length > 0 : null,
    },
    sourceHashes: code,
    assets,
  };
}

function replayReference(reference, output) {
  // Extract a few source files read-only; never checkout, reset or change branches.
  if (!/^[a-f0-9]{7,40}$/i.test(reference)) throw new Error('--reference must be a commit SHA');
  const resolved = run('git', ['rev-parse', '--verify', `${reference}^{commit}`]);
  if (!resolved.ok) throw new Error(`Cannot resolve reference commit: ${reference}`);
  const source = path.join(output, 'reference-source');
  const files = [
    'stagecue/rehearsal/tracking.mjs',
    'stagecue/rehearsal/coaching.mjs',
    'stagecue/rehearsal/cues.mjs',
    'stagecue/shared/math.mjs',
    'stagecue/shared/text.mjs',
    'stagecue/shared/audio.mjs',
  ];
  for (const relative of files) {
    const result = run('git', ['show', `${resolved.stdout}:${relative}`]);
    if (!result.ok) throw new Error(`Cannot read reference file: ${relative}`);
    const target = path.join(source, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, result.stdout + '\n');
  }
  for (const relative of [
    'tools/rehearsal-baseline.mjs',
    'stagecue/tests/fixtures/rehearsal-baseline.json',
  ]) {
    const target = path.join(source, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, relative), target);
  }
  const result = run(process.execPath, [
    path.join(source, 'tools/rehearsal-baseline.mjs'),
    'replay',
    '--out',
    output,
  ]);
  if (!result.ok) throw new Error(result.error || result.stdout);
  const file = path.join(output, 'baseline.json'),
    baseline = readJson(file);
  baseline.reference = {
    commit: resolved.stdout,
    sourceFiles: files,
    harness:
      'Current synthetic fixtures replayed against committed rules; no old model inference executed.',
  };
  fs.writeFileSync(file, JSON.stringify(baseline, null, 2) + '\n');
  console.log(result.stdout);
  console.log(`Rules loaded from committed reference ${resolved.stdout}`);
}

function main() {
  const args = process.argv.slice(2),
    command = args.shift();
  const option = (name, fallback) => {
    const index = args.indexOf(name);
    if (index === -1) return fallback;
    if (!args[index + 1] || args[index + 1].startsWith('--'))
      throw new Error(`${name} needs a value`);
    return args[index + 1];
  };
  if (command === 'capture' || command === 'replay') {
    const output = path.resolve(
      option('--out', 'stagecue/tests/output/rehearsal-baseline/current'),
    );
    const reference = option('--reference');
    if (reference) {
      if (command !== 'replay') throw new Error('--reference is supported with replay only');
      replayReference(reference, output);
      return;
    }
    const baseline = replayBaseline();
    if (command === 'capture') baseline.environment = environment(option('--python'));
    const fixture = readJson(fixturePath);
    baseline.collection = {
      total: fixture.humanScenarios.length,
      pending: fixture.humanScenarios.filter((x) => x.status === 'pending').length,
      errors: validateManifest(fixture),
    };
    fs.mkdirSync(output, { recursive: true });
    const file = path.join(output, 'baseline.json');
    fs.writeFileSync(file, JSON.stringify(baseline, null, 2) + '\n');
    const failures = baseline.traces.flatMap((trace) =>
      trace.failures.map((s) => `${trace.id}: ${s}`),
    );
    console.log(`Saved ${file}`);
    console.log(`Synthetic traces: ${baseline.traces.length}; failures: ${failures.length}`);
    console.log(
      `Human scenarios: ${baseline.collection.pending}/${baseline.collection.total} pending; no real accuracy result.`,
    );
    for (const failure of failures) console.error(failure);
    if (
      failures.length ||
      baseline.collection.errors.length ||
      baseline.environment?.assets.some((a) => !a.verified)
    )
      process.exitCode = 1;
    return;
  }
  if (command === 'compare') {
    if (args.length !== 2)
      throw new Error('compare requires before/baseline.json after/baseline.json');
    const [before, after] = args.map(readJson);
    if (before.fixtureSha256 !== after.fixtureSha256)
      throw new Error('Fixture differs; cannot compare runs.');
    const changes = after.traces.flatMap((trace) => {
      const previous = before.traces.find((x) => x.id === trace.id);
      return Object.entries(trace.summary)
        .filter(([key, value]) => JSON.stringify(previous?.summary[key]) !== JSON.stringify(value))
        .map(([key, value]) => ({
          trace: trace.id,
          field: key,
          before: previous?.summary[key],
          after: value,
        }));
    });
    console.log(
      JSON.stringify(
        {
          comparable: true,
          changes,
          note: 'Rule behavior only; empty changes do not prove model accuracy or real-time improvement.',
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === 'validate-manifest') {
    const errors = validateManifest(readJson(args[0] || fixturePath));
    console.log(
      errors.length
        ? errors.join('\n')
        : 'Manifest valid. Pending entries are not collected evidence.',
    );
    if (errors.length) process.exitCode = 1;
    return;
  }
  throw new Error(
    'Use capture --python <humanAI/python> [--out <folder>], replay [--reference <commit SHA>] [--out <folder>], compare <before.json> <after.json>, or validate-manifest [file].',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
