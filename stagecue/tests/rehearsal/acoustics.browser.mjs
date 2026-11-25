import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Real AudioInput, AudioWorklet, clocks and page; engineered PCM, no personal devices.
export async function runRehearsalAcoustics(context, base, output) {
  const page = await context.newPage(),
    errors = [],
    timeline = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/api/rehearsal/speech/status', (r) =>
    r.fulfill({ json: { state: 'loading', message: 'Test: delayed ASR' } }),
  );
  await page.route('**/rehearsal/app.mjs', async (r) =>
    r.fulfill({
      contentType: 'text/javascript',
      body: fs.readFileSync('stagecue/rehearsal/app.mjs', 'utf8') + '\nwindow.__session = session;',
    }),
  );
  await page.addInitScript(() => {
    window.__audioTest = { mode: 'flat', streams: [] };
    navigator.mediaDevices.getUserMedia = async ({ audio }) => {
      if (!audio) throw Error('Only virtual audio is enabled');
      const ac = new AudioContext({ sampleRate: 16000 }),
        dest = ac.createMediaStreamDestination();
      const buffer = ac.createBuffer(1, 16000 * 30, 16000),
        x = buffer.getChannelData(0);
      let phase = 0;
      for (let i = 0; i < x.length; i++) {
        const t = i / 16000;
        phase += (2 * Math.PI * 150) / 16000;
        x[i] =
          0.12 *
          (0.2 + 0.8 * Math.sin(Math.PI * t * 4) ** 2) *
          (Math.sin(phase) + 0.35 * Math.sin(phase * 2));
        if (t >= 4 && t < 5) x[i] = 0;
      }
      const source = ac.createBufferSource(),
        gain = ac.createGain();
      source.buffer = buffer;
      source.loop = true;
      source.connect(gain);
      gain.connect(dest);
      await ac.resume();
      source.start();
      window.__audioTest.source = source;
      window.__audioTest.gain = gain;
      window.__audioTest.context = ac;
      window.__audioTest.startedAt = performance.now();
      window.__audioTest.streams.push(dest.stream);
      return dest.stream;
    };
  });
  try {
    await page.goto(base);
    await page.locator('#useCamera').uncheck();
    for (const id of ['goalPace', 'goalSmile', 'goalTime', 'goalHead', 'goalPose'])
      await page.locator('#' + id).uncheck();
    await page.locator('#start').click();
    await page.waitForFunction(() => window.__session.phase === 'active', null, { timeout: 5000 });
    await page.waitForFunction(() => !document.querySelector('#toneCue').hidden, null, {
      timeout: 9000,
    });
    const first = await page.evaluate(() => ({
      delay: (performance.now() - window.__audioTest.startedAt) / 1000,
      state: window.__session.acousticState,
      asr: document.querySelector('#asrBadge').textContent,
      title: document.querySelector('#cueTitle').textContent,
      evidence: document.querySelector('#toneEvidence').textContent,
      mainEvidence: document.querySelector('#cueEvidence').textContent,
    }));
    // Four seconds of speech, a one-second sentence pause, then resumed speech.
    assert.ok(first.delay >= 6 && first.delay <= 9, JSON.stringify(first));
    assert.ok(first.state.speechSeconds >= 5.5 && first.state.speechSeconds <= 8);
    assert.ok(first.state.silenceSeconds >= 0.85);
    assert.equal(first.title, '试着让声音更有起伏 🎶');
    assert.equal(first.evidence, first.mainEvidence);
    assert.match(first.asr, /准备/);
    await page.locator('.stage').screenshot({ path: path.join(output, 'voice-no-camera.png') });
    for (let i = 0; i < 12; i++) {
      await page.waitForTimeout(250);
      timeline.push(await page.locator('#toneCue').isVisible());
    }
    assert.ok(timeline.every(Boolean), 'stable speech must not flicker');
    assert.equal(await page.locator('#history li').count(), 1);
    await page.locator('#toggleCues').click();
    assert.equal(await page.locator('#toneCue').isHidden(), true);
    await page.locator('#toggleCues').click();
    assert.equal(await page.locator('#toneCue').isVisible(), true);
    assert.equal(await page.locator('#history li').count(), 1);
    await page.locator('#snooze').click();
    assert.equal(await page.locator('#toneCue').isHidden(), true);
    assert.match(await page.locator('#cueTitle').textContent(), /秒后恢复提醒/);
    // Exercise the existing 30-second snooze without adding a product control.
    await page.evaluate(() => {
      window.__session.policy.snoozedUntil = 0;
    });
    await page.waitForFunction(() => !document.querySelector('#toneCue').hidden);
    await page.evaluate(() => {
      window.__audioTest.gain.gain.value = 0;
    });
    const quietAt = Date.now();
    await page.waitForFunction(() => document.querySelector('#toneCue').hidden, null, {
      timeout: 2000,
    });
    assert.ok(Date.now() - quietAt < 2000);
    await page.waitForTimeout(400);
    assert.equal(await page.locator('#toneAdvice').textContent(), '停顿中');
    await page.locator('#stop').click();
    await page.waitForFunction(() => window.__session.phase === 'finished', null, {
      timeout: 3000,
    });
    assert.equal(
      await page.evaluate(() =>
        window.__audioTest.streams.every((s) =>
          s.getTracks().every((t) => t.readyState === 'ended'),
        ),
      ),
      true,
    );
    assert.equal(
      await page.evaluate(() => window.__session.acoustics.pcm.every((x) => x === 0)),
      true,
    );
    assert.deepEqual(errors, []);
    fs.writeFileSync(
      path.join(output, 'voice-page-timing.json'),
      JSON.stringify({ first, steadySamples: timeline, errors }, null, 2),
    );
    return [
      'real AudioWorklet: first cue after 5–8s speech including a retained sentence pause, pending ASR, stable visibility, shared evidence, pause/snooze/history and release',
    ];
  } finally {
    await page.evaluate(() => window.__audioTest.context?.close()).catch(() => {});
    await page.close();
  }
}

export async function runRehearsalVoiceLayout(context, base, output) {
  const page = await context.newPage();
  // Render real production view with explicit known observations for geometry.
  await page.route('**/rehearsal/app.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: '' }),
  );
  const results = [];
  try {
    await page.goto(base);
    await page.evaluate(async () => {
      const { createRehearsalState } = await import('/rehearsal/session.mjs');
      const { createRehearsalView } = await import('/rehearsal/view.mjs');
      window.__positions = await import('/rehearsal/cue-position.mjs');
      const session = createRehearsalState();
      session.phase = 'active';
      session.policy.active = [
        {
          id: 'flat',
          type: 'voice',
          title: '试着让声音更有起伏 🎶',
          evidence: 'Shared acoustic evidence',
        },
        { id: 'fast', type: 'pace' },
        { id: 'smile', type: 'smile' },
        { id: 'head', type: 'head' },
      ];
      session.currentCue = session.policy.active[0];
      const camera = { active: true };
      const video = document.querySelector('#cameraVideo');
      Object.defineProperty(video, 'videoWidth', { value: 640 });
      Object.defineProperty(video, 'videoHeight', { value: 480 });
      document.querySelector('#cameraEmpty').hidden = true;
      document.querySelector('#liveCaption').hidden = false;
      document.querySelector('#liveCaptionText').textContent =
        'These are two lines of English captions, kept clear of the face and all current advice.';
      window.__layout = {
        session,
        camera,
        view: createRehearsalView({
          session,
          now: () => 12,
          settings: () => ({ showDetection: false }),
          camera,
          audio: { active: true },
          recordSettings() {},
        }),
      };
    });
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      for (const withCamera of [true, false]) {
        await page.evaluate((withCamera) => {
          const { session, camera, view } = window.__layout;
          camera.active = withCamera;
          session.faceState = {
            status: 'active',
            at: performance.now(),
            points: [
              { x: 0.41, y: 0.15 },
              { x: 0.59, y: 0.39 },
            ],
          };
          session.headState = withCamera ? { x: 0.5, y: 0.16 } : null;
          view.drawOverlays();
          view.renderCueCard(12, true);
        }, withCamera);
        const rects = await page.evaluate(() => {
          const ids = ['paceCue', 'smileCue', 'toneCue', 'headCue', 'liveCaption'];
          const rects = ids
            .filter((id) => !document.getElementById(id).hidden)
            .map((id) => {
              const r = document.getElementById(id).getBoundingClientRect();
              return { id, x: r.x, y: r.y, width: r.width, height: r.height };
            });
          if (window.__layout.camera.active) {
            const { projectFaceBounds, faceBounds } = window.__positions;
            const stage = document.querySelector('.stage').getBoundingClientRect();
            const face = projectFaceBounds(
              faceBounds(window.__layout.session.faceState.points),
              640,
              480,
              stage.width,
              stage.height,
            );
            rects.push({ ...face, id: 'face', x: face.x + stage.x, y: face.y + stage.y });
          }
          return rects;
        });
        for (let i = 0; i < rects.length; i++)
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i],
              b = rects[j];
            // Existing head advice can clamp into a high face. This change must
            // keep the new voice stack clear of both; it does not redesign head cues.
            if ([a.id, b.id].includes('headCue') && [a.id, b.id].includes('face')) continue;
            const overlap =
              Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
              Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
            assert.ok(overlap < 1, JSON.stringify({ width, withCamera, a, b }));
          }
        assert.ok(rects.every((r) => r.x >= 0 && r.x + r.width <= width + 1));
        results.push({ width, withCamera, rects });
        await page
          .locator('.practice-live')
          .screenshot({ path: path.join(output, `voice-layout-${width}-${withCamera}.png`) });
      }
    }
    fs.writeFileSync(path.join(output, 'voice-layout.json'), JSON.stringify(results, null, 2));
    return [
      'voice/pace/expression/head coexist with captions at 1440/390/320px and without camera',
    ];
  } finally {
    await page.close();
  }
}
