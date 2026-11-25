import assert from 'node:assert/strict';
import path from 'node:path';

// Exercise actual HTML, CSS, view geometry and ResizeObserver without model inference.
const fixture = `
  import { createRehearsalView } from '/rehearsal/view.mjs';
  import { createRehearsalState } from '/rehearsal/session.mjs';
  import { renderMarkedText } from '/rehearsal/transcript.mjs';
  const session = createRehearsalState();
  session.phase = 'active';
  const camera = { active: true };
  const video = document.getElementById('cameraVideo');
  Object.defineProperties(video, { videoWidth: { value: 640 }, videoHeight: { value: 480 } });
  document.getElementById('cameraEmpty').hidden = true;
  const view = createRehearsalView({ session, now: () => 1, camera, audio: {},
    settings: () => ({}), recordSettings: () => {} });
  window.__captionLayout = {
    update({ face = null, text, cues = false, cameraActive = true, provisional = true, marked = false } = {}) {
      camera.active = cameraActive;
      session.faceState = { status: face ? 'active' : 'missing', at: performance.now(), points: face ? [
        { x: face.left, y: face.top }, { x: face.right, y: face.bottom }
      ] : [] };
      session.policy.active = cues ? [{ type: 'pace', id: 'fast' }, { type: 'smile' }] : [];
      const caption = document.getElementById('liveCaption');
      if (text !== undefined) document.getElementById('liveCaptionText').textContent = text;
      if (marked) renderMarkedText(document.getElementById('liveCaptionText'), text, [{
        start: text.lastIndexOf('Latest words visible.'), end: text.length, message: 'Check this phrase'
      }]);
      caption.hidden = false;
      caption.classList.toggle('provisional', provisional);
      view.drawOverlays();
    },
    hide() { document.getElementById('liveCaption').hidden = true; view.drawOverlays(); }
  };
`;

async function geometry(page) {
  return page.evaluate(async () => {
    const { faceBounds, projectFaceBounds } = await import('/rehearsal/cue-position.mjs');
    const caption = document.getElementById('liveCaption'),
      text = document.getElementById('liveCaptionText'),
      stage = document.querySelector('.stage'),
      r = stage.getBoundingClientRect(),
      box = (el) => {
        const b = el.getBoundingClientRect();
        return { x: b.x - r.x, y: b.y - r.y, width: b.width, height: b.height };
      };
    const face = window.__captionFace;
    const clip = text.getBoundingClientRect(),
      rows = [];
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode()); ) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const box of range.getClientRects()) {
        if (box.bottom > clip.top && box.top < clip.bottom)
          rows.push({ top: box.top - clip.top, bottom: box.bottom - clip.top });
      }
    }
    return {
      stage: { width: r.width, height: r.height },
      caption: box(caption),
      face: face
        ? projectFaceBounds(
            faceBounds([
              { x: face.left, y: face.top },
              { x: face.right, y: face.bottom },
            ]),
            640,
            480,
            r.width,
            r.height,
          )
        : null,
      cues: document.getElementById('faceCues').hidden
        ? null
        : box(document.getElementById('faceCues')),
      placement: caption.dataset.placement,
      dockHidden: document.getElementById('captionDock').hidden,
      sameCaption: caption === window.__originalCaption,
      textHeight: text.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(text).lineHeight),
      scrollHeight: text.scrollHeight,
      clientHeight: text.clientHeight,
      scrollTop: text.scrollTop,
      text: text.textContent,
      visibleRows: [...new Set(rows.map((r) => r.top))].length,
      clippedText: rows.some((r) => r.top < -0.5 || r.bottom > clip.height + 0.5),
    };
  });
}

const overlap = (a, b) =>
  b &&
  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1 &&
  Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1;

function assertCaption(g, text) {
  assert.equal(g.text, text, 'the full caption text remains available');
  assert.ok(
    g.textHeight <= 2 * g.lineHeight + 0.1,
    'visible caption is at most two complete lines',
  );
  assert.ok(g.scrollTop + g.clientHeight >= g.scrollHeight - 1, 'latest words remain in view');
  assert.ok(g.visibleRows <= 2, 'no fragment of a third text row is exposed');
  assert.equal(g.clippedText, false, 'visible letters must not be clipped at the viewport edge');
  assert.ok(!overlap(g.caption, g.face), 'caption must not cover the observed face');
  assert.equal(g.sameCaption, true, 'docking moves the same caption element');
  if (g.cues) {
    assert.ok(!overlap(g.caption, g.cues), 'moving captions must not cover face cues');
    assert.ok(g.cues.y >= 0 && g.cues.y + g.cues.height <= g.stage.height + 1);
  }
}

export async function runRehearsalCaptionLayout(context, base, output) {
  const page = await context.newPage(),
    errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/rehearsal/app.mjs', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: fixture }),
  );
  const text =
    'Continuous speech keeps adding meaningful words without any pause. '.repeat(50) +
    'Latest words visible.';
  const lowFace = { left: 0.42, right: 0.62, top: 0.65, bottom: 0.95 };
  const update = (args) =>
    page.evaluate((value) => {
      window.__captionFace = value.face || null;
      window.__captionLayout.update(value);
    }, args);
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.evaluate(() => (window.__originalCaption = document.getElementById('liveCaption')));
    await update({ face: lowFace, text, cues: true });
    assertCaption(await geometry(page), text);
    assert.equal((await geometry(page)).placement, 'top');

    // Resize without another subtitle update. The observer must reflow and follow the tail.
    for (const [name, size] of [
      ['mobile', { width: 390, height: 844 }],
      ['desktop', { width: 1440, height: 1000 }],
    ]) {
      await page.setViewportSize(size);
      await page.waitForFunction(() => {
        const t = document.getElementById('liveCaptionText');
        return t.scrollTop + t.clientHeight >= t.scrollHeight - 1;
      });
      assertCaption(await geometry(page), text);
      await page
        .locator('.stage')
        .screenshot({ path: path.join(output, `step3-caption-${name}.png`) });
    }
    // Large face leaves neither edge clear; no overlap is acceptable even in a close-up.
    const closeFace = { left: 0.05, right: 0.95, top: 0, bottom: 1 };
    await update({ face: closeFace, text });
    let g = await geometry(page);
    assert.equal(g.placement, 'dock');
    assert.equal(g.dockHidden, false);
    assert.ok(g.caption.y >= g.stage.height);
    assertCaption(g, text);
    await page
      .locator('.practice-live')
      .screenshot({ path: path.join(output, 'step3-caption-dock.png') });

    await update({ face: lowFace, text });
    assert.equal((await geometry(page)).placement, 'top');
    await update({ cameraActive: false, text, provisional: false });
    g = await geometry(page);
    assert.equal(g.placement, 'bottom');
    assert.equal(g.dockHidden, true);
    assertCaption(g, text);
    await page.setViewportSize({ width: 390, height: 844 });
    await update({ text, provisional: false, marked: true });
    assertCaption(await geometry(page), text);
    await update({ face: closeFace, text });
    await page.evaluate(() => window.__captionLayout.hide());
    assert.equal(await page.locator('#captionDock').isHidden(), true);
    assert.equal(await page.locator('.stage #liveCaption').count(), 1);
    assert.deepEqual(errors, []);
    return ['two-line captions follow the tail on resize, avoid low faces and dock for close-ups'];
  } finally {
    await page.close();
  }
}
