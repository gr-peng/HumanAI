import test from 'node:test';
import assert from 'node:assert/strict';
import { PaceTracker } from '../../rehearsal/tracking.mjs';
import {
  LocalSpeech,
  StreamingResampler,
  CaptionRevisions,
} from '../../rehearsal/local-speech.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const response = (value) => ({ ok: true, json: async () => value });
const event = (sessionId, revision, state = 'partial') => ({
  sessionId,
  resultId: `${sessionId}:0`,
  revision,
  state,
  start: 2,
  end: 2.2,
  audioEnd: 2.2,
  text: 'hello world',
  stableText: state === 'partial' ? '' : state === 'final' ? 'hello world' : 'hello',
  stableWordCount: state === 'partial' ? 0 : state === 'final' ? 2 : 1,
  words: [
    { text: 'hello', start: 2.02, end: null, timingSource: 'zipformer-token-start' },
    { text: 'world', start: 2.12, end: null, timingSource: 'zipformer-token-start' },
  ],
});

test('late ASR readiness uses the accepted sample offset but preserves the original pace denominator', async () => {
  const calls = [],
    gaps = [],
    pace = new PaceTracker();
  let ready;
  const client = new LocalSpeech({
    onEvent() {},
    onStatus() {},
    onProgress: (p) => pace.progress(p),
    onGap: (gap) => {
      gaps.push(gap);
      pace.invalidate(gap);
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith('/status'))
        return new Promise((resolve) => {
          ready = () => resolve(response({ state: 'ready' }));
        });
      calls.push({ action: url.split('/').at(-1), ...JSON.parse(options.body) });
      return response({ events: [] });
    },
  });
  const prepared = client.prepare();
  pace.progress({ audioOrigin: 2, capturedEnd: 7, processedEnd: 2 });
  client.feed(new Float32Array(16000), { sampleRate: 16000, startSample: 0, audioOrigin: 2 });
  assert.equal(client.buffered, 0, 'preparation does not buffer raw audio');
  ready();
  await prepared;
  client.feed(new Float32Array(6400), { sampleRate: 16000, startSample: 80000, audioOrigin: 2 });
  await client.finish();
  assert.equal(calls.find((c) => c.action === 'start').audioOrigin, 7);
  assert.deepEqual(
    calls.filter((c) => c.action === 'audio').map((c) => c.startSample),
    [0, 3200],
  );
  assert.deepEqual(
    gaps.map(({ start, end }) => ({ start, end })),
    [{ start: 2, end: 7 }],
  );
  assert.equal(pace.audioOrigin, 2);
  assert.equal(pace.capturedEnd, 7.4);
  assert.equal(pace.summary().duration, 5.4);
});

test('finishing while ASR is preparing cancels preparation and rejects its late response', async () => {
  let ready;
  const statuses = [];
  const client = new LocalSpeech({
    onEvent() {},
    onStatus: (...s) => statuses.push(s),
    fetchImpl: async () =>
      new Promise((resolve) => {
        ready = () => resolve(response({ state: 'ready' }));
      }),
  });
  const preparing = client.prepare().catch((e) => e);
  assert.deepEqual(await client.finish(), { incomplete: true });
  ready();
  assert.equal((await preparing).name, 'AbortError');
  assert.equal(client.active, false);
  assert.equal(
    statuses.some(([s]) => s === 'active'),
    false,
  );
});

test('streaming resampling keeps 44.1 kHz positions across unequal worklet blocks', () => {
  const input = Float32Array.from({ length: 44100 }, (_, i) => Math.sin(i / 137));
  const whole = new StreamingResampler(44100).push(input, 0);
  const sampler = new StreamingResampler(44100),
    pieces = [];
  for (let start = 0; start < input.length; start += 2048)
    pieces.push(...sampler.push(input.subarray(start, start + 2048), start));
  assert.equal(whole.length, 16000);
  assert.deepEqual(Float32Array.from(pieces), whole);
  assert.throws(() => sampler.push(new Float32Array(10), 44099), /不连续/);
});

test('caption revisions replace one result, reject late/duplicate versions and isolate sessions', () => {
  const captions = new CaptionRevisions();
  assert.equal(captions.accept(event('a', 1), 'a'), true);
  assert.equal(captions.accept(event('a', 1), 'a'), false);
  assert.equal(captions.accept(event('b', 2), 'a'), false);
  assert.equal(captions.accept(event('a', 2, 'stable'), 'a'), true);
  assert.equal(captions.accept(event('a', 3, 'final'), 'a'), true);
  assert.equal(captions.accept(event('a', 4), 'a'), false);
  assert.equal(captions.results.size, 1);
  assert.throws(() => captions.accept({ ...event('a', 5), end: NaN }, 'a'), /无效/);
  assert.throws(() => captions.accept({ ...event('a', 5), audioEnd: 1 }, 'a'), /音频时间/);
});

test('display casing preserves recognized words and all character offsets', () => {
  const captions = new CaptionRevisions();
  assert.equal(captions.accept({ ...event('a', 1), displayText: 'Hello World' }, 'a'), true);
  for (const displayText of ['Hello, world', 'hello earth', null])
    assert.throws(() => captions.accept({ ...event('a', 2), displayText }, 'a'), /无效/);
});

test('word timing unknowns remain usable captions; stable counts are independent of display casing', () => {
  const captions = new CaptionRevisions();
  const original = event('a', 1, 'stable');
  original.words[0].start = null;
  assert.equal(captions.accept(original, 'a'), true);
  assert.equal(
    captions.accept({ ...original, revision: 2, displayText: 'Hello World' }, 'a'),
    true,
  );
  assert.equal(captions.results.size, 1);
  assert.equal(captions.results.get('a:0').stableWordCount, 1);
  assert.equal(captions.results.get('a:0').words[0].start, null);
  assert.equal(captions.results.get('a:0').words[0].end, null);
  const final = event('a', 3, 'final');
  // The recognizer can place distinct words on the same coarse frame.
  final.words[1].start = final.words[0].start;
  assert.equal(captions.accept(final, 'a'), true);
  assert.equal(captions.results.get('a:0').stableWordCount, 2);
});

test('malformed stable prefixes and invalid word times fail without replacing a good revision', () => {
  const captions = new CaptionRevisions();
  const good = event('a', 1, 'stable');
  captions.accept(good, 'a');
  const invalid = [
    { stableWordCount: undefined },
    { stableWordCount: -1 },
    { stableWordCount: 0.5 },
    { stableWordCount: 3 },
    { state: 'final' },
    { state: 'partial' },
    { stableText: 'different' },
    { words: null },
    { words: [{ text: '', start: 2.02, end: null }] },
    { words: [{ text: 'hello', start: undefined, end: null }] },
    { words: [{ text: 'hello', start: 2.02, end: undefined }] },
    ...[NaN, Infinity, '2.1', 1.99, 2.21].map((start) => ({
      words: [{ text: 'hello', start, end: null }],
    })),
    { words: [{ text: 'hello', start: 2.1, end: 2.05 }] },
    { words: [{ text: 'hello', start: null, end: 2.3 }] },
    {
      words: [
        { text: 'hello', start: 2.15, end: null },
        { text: 'unknown', start: null, end: null },
        { text: 'world', start: 2.1, end: null },
      ],
    },
    {
      words: [
        { text: 'hello', start: null, end: 2.15 },
        { text: 'world', start: null, end: 2.1 },
      ],
    },
  ];
  for (const fields of invalid) {
    assert.throws(() => captions.accept({ ...good, revision: 2, ...fields }, 'a'), /字幕已暂停/);
    assert.equal(captions.results.get('a:0'), good);
  }
});

test('local stream sends sequential PCM positions and drains a short final block', async () => {
  const calls = [],
    events = [];
  const client = new LocalSpeech({
    onEvent: (value) => events.push(value),
    onStatus() {},
    fetchImpl: async (url, options) => {
      const request = options.body ? JSON.parse(options.body) : {};
      calls.push({ action: url.split('/').at(-1), ...request });
      if (url.endsWith('/status'))
        return response({ state: 'ready', token: 'token', engine: 'test' });
      if (url.endsWith('/audio')) return response({ events: [event(request.sessionId, 1)] });
      if (url.endsWith('/finish'))
        return response({ events: [event(request.sessionId, 2, 'final')] });
      return response({ events: [] });
    },
  });
  await client.prepare();
  client.feed(new Float32Array(7200).fill(0.1), {
    sampleRate: 16000,
    startSample: 0,
    audioOrigin: 2,
  });
  assert.deepEqual(await client.finish(), { incomplete: false });
  assert.deepEqual(
    calls.filter((x) => x.action === 'audio').map((x) => x.startSample),
    [0, 3200, 6400],
  );
  assert.deepEqual(
    calls.filter((x) => x.action === 'audio').map((x) => Buffer.from(x.audio, 'base64').length / 4),
    [3200, 3200, 800],
  );
  assert.equal(calls.find((x) => x.action === 'start').audioOrigin, 2);
  assert.equal(events.length, 2, 'duplicate partial responses are not re-emitted');
  assert.equal(events.at(-1).state, 'final');
});

test('cancel rejects late results and a new round has a fresh ID and sample origin', async () => {
  let delayed;
  const events = [];
  const client = new LocalSpeech({
    onEvent: (e) => events.push(e),
    onStatus() {},
    fetchImpl: async (url, options) => {
      if (url.endsWith('/status')) return response({ state: 'ready', token: 'token' });
      const request = JSON.parse(options.body);
      if (url.endsWith('/audio'))
        return new Promise((resolve) => {
          delayed = () => resolve(response({ events: [event(request.sessionId, 1)] }));
        });
      return response({ events: [] });
    },
  });
  await client.prepare();
  client.feed(new Float32Array(3200), { sampleRate: 16000, startSample: 0, audioOrigin: 2 });
  await tick();
  const oldId = client.sessionId;
  client.cancel();
  delayed();
  await tick();
  assert.deepEqual(events, []);
  await client.prepare();
  client.feed(new Float32Array(3200), { sampleRate: 16000, startSample: 0, audioOrigin: 0 });
  assert.notEqual(client.sessionId, oldId);
  client.cancel();
});

test('progress advances on silent acknowledgements and finish, with separate captured and processed times', async () => {
  const progress = [];
  let releaseAudio;
  const client = new LocalSpeech({
    onEvent() {
      assert.fail('silence has no caption events');
    },
    onStatus() {},
    onProgress: (value) => progress.push(value),
    fetchImpl: async (url) => {
      if (url.endsWith('/status')) return response({ state: 'ready', token: 'token' });
      if (url.endsWith('/audio'))
        return new Promise((resolve) => {
          releaseAudio = () => resolve(response({ events: [] }));
        });
      return response({ events: [] });
    },
  });
  await client.prepare();
  client.feed(new Float32Array(3200), { sampleRate: 16000, startSample: 0, audioOrigin: 5 });
  await tick();
  client.feed(new Float32Array(1600), { sampleRate: 16000, startSample: 3200, audioOrigin: 5 });
  assert.deepEqual(progress.at(-1), { audioOrigin: 5, capturedEnd: 5.3, processedEnd: 5 });
  releaseAudio();
  await tick();
  assert.deepEqual(progress.at(-1), { audioOrigin: 5, capturedEnd: 5.3, processedEnd: 5.2 });
  const finished = client.finish();
  await tick();
  releaseAudio();
  assert.deepEqual(await finished, { incomplete: false });
  assert.deepEqual(
    progress.slice(-2),
    [
      { audioOrigin: 5, capturedEnd: 5.3, processedEnd: 5.3 },
      { audioOrigin: 5, capturedEnd: 5.3, processedEnd: 5.3 },
    ],
    'the final short block and finish acknowledgement both report progress',
  );
});

test('cancelled audio and finish acknowledgements cannot report progress into a new round', async () => {
  for (const heldAction of ['audio', 'finish']) {
    const progress = [];
    let release;
    const client = new LocalSpeech({
      onEvent() {},
      onStatus() {},
      onProgress: (value) => progress.push(value),
      fetchImpl: async (url) => {
        if (url.endsWith('/status')) return response({ state: 'ready', token: 'token' });
        if (url.endsWith(`/${heldAction}`))
          return new Promise((resolve) => {
            release = () => resolve(response({ events: [] }));
          });
        return response({ events: [] });
      },
    });
    await client.prepare();
    client.feed(new Float32Array(3200), { sampleRate: 16000, startSample: 0, audioOrigin: 2 });
    await tick();
    const finished = heldAction === 'finish' ? client.finish() : null;
    await tick();
    client.cancel();
    await client.prepare();
    client.feed(new Float32Array(1600), { sampleRate: 16000, startSample: 0, audioOrigin: 9 });
    const count = progress.length;
    release();
    await tick();
    if (finished) assert.deepEqual(await finished, { incomplete: true });
    assert.equal(progress.length, count, `${heldAction} response belongs to the cancelled round`);
    assert.deepEqual(progress.at(-1), { audioOrigin: 9, capturedEnd: 9.1, processedEnd: 9 });
    client.cancel();
  }
});

test('backpressure reports an explicit invalid gap and stops collecting audio', async () => {
  const statuses = [],
    gaps = [];
  const client = new LocalSpeech({
    onEvent() {},
    onStatus: (...args) => statuses.push(args),
    onGap: (gap) => gaps.push(gap),
    fetchImpl: async (url) =>
      url.endsWith('/status')
        ? response({ state: 'ready', token: 'token' })
        : url.endsWith('/start')
          ? new Promise(() => {})
          : response({ events: [] }),
  });
  await client.prepare();
  client.feed(new Float32Array(50000), { sampleRate: 16000, startSample: 0, audioOrigin: 0 });
  assert.equal(client.active, false);
  assert.equal(client.buffered, 0);
  assert.equal(statuses.at(-1)[0], 'error');
  assert.equal(gaps[0].valid, false);
  assert.ok(gaps[0].end > 3);
  assert.equal((await client.finish()).incomplete, true);
});

test('cancel during preparation cannot overwrite a newly prepared round', async () => {
  let releaseOld;
  let first = true;
  const client = new LocalSpeech({
    onEvent() {},
    onStatus() {},
    fetchImpl: async () => {
      if (first) {
        first = false;
        return new Promise((resolve) => {
          releaseOld = resolve;
        });
      }
      return response({ state: 'ready', token: 'new' });
    },
  });
  const old = client.prepare().catch((error) => error);
  await client.prepare();
  releaseOld(response({ state: 'ready', token: 'old' }));
  assert.equal((await old).name, 'AbortError');
  assert.equal(client.active, true);
  assert.equal(client.token, 'new');
  assert.equal(client.failed, false);
  client.cancel();
});

test('malformed current-session results fail visibly instead of looking like successful silence', async () => {
  const statuses = [],
    gaps = [];
  const client = new LocalSpeech({
    onEvent() {
      assert.fail('invalid result must not be published');
    },
    onStatus: (state) => statuses.push(state),
    onGap: (gap) => gaps.push(gap),
    fetchImpl: async (url, options) => {
      if (url.endsWith('/status')) return response({ state: 'ready', token: 'token' });
      const request = JSON.parse(options.body);
      return response({
        events: url.endsWith('/audio')
          ? [{ ...event(request.sessionId, 1), state: 'unknown' }]
          : [],
      });
    },
  });
  await client.prepare();
  client.feed(new Float32Array(3200), { sampleRate: 16000, startSample: 0, audioOrigin: 2 });
  await tick();
  assert.equal(statuses.at(-1), 'error');
  assert.equal(client.active, false);
  assert.equal(gaps[0].valid, false);
  assert.match(gaps[0].reason, /无效/);
  assert.equal(gaps[0].start, 2, 'received audio without a final transcript is an explicit gap');
  assert.equal(gaps[0].end, 2.2);
});
