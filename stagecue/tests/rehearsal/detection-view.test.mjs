import test from 'node:test';
import assert from 'node:assert/strict';
import {
  drawDetections,
  detectionPresentation,
  createDetectionView,
} from '../../rehearsal/detection-view.mjs';

test('insufficient or failed input is not presented as an untriggered or normal result', () => {
  for (const rule of ['unmet', 'off', 'muted']) {
    for (const detection of ['missing', 'stale', 'collecting', 'error']) {
      const result = detectionPresentation({ id: 'pace', rule, detection, displayed: false });
      assert.match(result.state, /数据不足|暂无法判断|检测失败/);
      assert.ok(result.reason);
      assert.doesNotMatch(result.state, /正常|未触发/);
    }
  }
  assert.equal(detectionPresentation({ detection: 'off' }).state, '未开启');
  assert.equal(detectionPresentation({ detection: 'loading' }).state, '加载中');
});

test('available observations distinguish reminder state without changing the underlying rule', () => {
  const row = { id: 'pose', detection: 'tracked', displayed: false };
  for (const [rule, label] of [
    ['off', '提醒未开启'],
    ['unmet', '未触发提醒'],
    ['muted', '提醒已暂停'],
    ['snoozed', '提醒已延后'],
  ])
    assert.equal(detectionPresentation({ ...row, rule }).state, label);
  assert.equal(
    detectionPresentation({ ...row, rule: 'displayed', displayed: true }).state,
    '正在提醒',
  );
  assert.equal(
    detectionPresentation({ ...row, id: 'asr', rule: 'monitoring' }).state,
    '字幕更新中',
  );
});

test('a tracked face still needs reliable temporal expression evidence', () => {
  const row = {
    id: 'face',
    detection: 'tracked',
    rule: 'unavailable',
    displayed: false,
    reason: '等待可靠面部与表情变化证据',
  };
  assert.deepEqual(detectionPresentation({ ...row, expressionStatus: 'collecting' }), {
    state: '数据不足',
    reason: row.reason,
  });
  assert.equal(
    detectionPresentation({ ...row, expressionStatus: 'unavailable' }).state,
    '暂无法判断',
  );
  assert.equal(detectionPresentation({ ...row, rule: 'off' }).state, '提醒未开启');
  assert.equal(detectionPresentation({ ...row, rule: 'unmet' }).state, '未触发提醒');
});

test('text candidates cannot make unavailable pitch appear untriggered or hide reminder state', () => {
  const row = {
    id: 'voice',
    detection: 'tracked',
    rule: 'unmet',
    displayed: false,
    measurements: { rangeSemitones: null, recentIssues: 2 },
  };
  assert.deepEqual(detectionPresentation(row), {
    state: '部分数据不足',
    reason: '音高暂不可用；文字候选见字幕。',
  });
  assert.equal(
    detectionPresentation({ ...row, rule: 'displayed', displayed: true }).state,
    '正在提醒',
  );
  for (const [rule, state] of [
    ['off', '提醒未开启'],
    ['muted', '提醒已暂停'],
    ['snoozed', '提醒已延后'],
  ])
    assert.equal(detectionPresentation({ ...row, rule }).state, state);
  for (const measurements of [{ rangeSemitones: 3 }, {}])
    assert.equal(detectionPresentation({ ...row, measurements }).state, '未触发提醒');
});

test('cards render only a name, current state and optional reason while retaining diagnostic data', () => {
  const element = (tagName = 'div') => ({
    tagName,
    children: [],
    dataset: {},
    textContent: '',
    append(child) {
      this.children.push(child);
    },
  });
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const container = element(),
      summary = element(),
      button = element();
    const render = createDetectionView(container, summary, button);
    const row = {
      id: 'pose',
      label: '身体',
      detection: 'tracked',
      rule: 'unmet',
      displayed: false,
      reason: 'threshold 0.42; raw_debug_field = 456',
      measurements: { sourceWidth: 1280, queueDepth: 3, requiredReversals: 2 },
      inferenceMs: 123,
      resultAgeMs: 456,
    };
    const before = structuredClone(row);
    render([row], true);
    const card = container.children[0];
    assert.equal(card.children.length, 3);
    assert.deepEqual(
      card.children.map((child) => child.textContent),
      ['身体', '未触发提醒', ''],
    );
    assert.equal(card.children[2].hidden, true);
    assert.equal(button.disabled, false);
    assert.deepEqual(row, before, 'the view preserves all measurements for diagnostic exports');
    render([{ ...row, detection: 'error', reason: 'raw stack or model failure details' }], true);
    assert.equal(card.children[1].textContent, '检测失败');
    assert.equal(card.children[2].hidden, false);
    assert.doesNotMatch(
      card.children.map((child) => child.textContent).join(' '),
      /raw|stack|1280|queue|123|456|threshold/,
    );
    render([{ ...row, detection: 'off', rule: 'off' }], false);
    assert.equal(container.children.length, 1, 'state updates reuse the existing card');
    assert.equal(card.children[1].textContent, '未开启');
    assert.equal(card.children[2].textContent, '');
    assert.equal(card.children[2].hidden, true);
    assert.equal(button.disabled, true);
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

function drawing() {
  const moves = [],
    lines = [],
    dots = [],
    clears = [];
  const context = {
    setTransform() {},
    clearRect: (...v) => clears.push(v),
    beginPath() {},
    stroke() {},
    fill() {},
    moveTo: (...v) => moves.push(v),
    lineTo: (...v) => lines.push(v),
    arc: (...v) => dots.push(v),
  };
  const canvas = {
    width: 300,
    height: 150,
    getContext: () => context,
    getBoundingClientRect() {
      throw new Error('Layout dimensions must not enter source coordinates');
    },
  };
  return { canvas, moves, lines, dots, clears };
}

test('overlay uses native video pixels for both models, without layout or letterbox offsets', () => {
  const { canvas, moves, lines, dots, clears } = drawing();
  const video = { videoWidth: 1280, videoHeight: 720 };
  const posePoints = [];
  posePoints[11] = { x: 0.25, y: 0.5, visibility: 0.9 };
  posePoints[12] = { x: 0.75, y: 0.5, visibility: 0.9 };
  posePoints[13] = { x: 0.5, y: 0.5, visibility: 0.2 };
  posePoints[14] = { x: NaN, y: 0.5, visibility: 1 };
  const facePoints = [
    { x: 0.25, y: 0.5 },
    { x: 0.75, y: 0.5 },
  ];
  drawDetections(canvas, video, {
    posePoints,
    poseConnections: [
      { start: 11, end: 12 },
      { start: 11, end: 13 },
    ],
    facePoints,
    faceConnections: [{ start: 0, end: 1 }],
  });
  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 720);
  assert.deepEqual(moves, [
    [320, 360],
    [320, 360],
  ]);
  assert.deepEqual(lines, [
    [960, 360],
    [960, 360],
  ]);
  assert.equal(dots.length, 4, 'unreliable body nodes and invalid coordinates are excluded');
  drawDetections(canvas, video, {});
  assert.deepEqual(clears, [
    [0, 0, 1280, 720],
    [0, 0, 1280, 720],
  ]);
  assert.equal(moves.length, 2, 'missing observations never redraw stale marks');
});

test('all 478 face and 33 pose points are drawn, even points without a connection', () => {
  const { canvas, dots } = drawing();
  const facePoints = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, visibility: 0 }));
  const posePoints = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0.9 }));
  drawDetections(canvas, { videoWidth: 640, videoHeight: 480 }, { facePoints, posePoints });
  assert.equal(dots.length, 478 + 33, 'face visibility=0 is not a confidence signal');
  dots.length = 0;
  facePoints[0].x = Infinity;
  facePoints[1].y = 1.1;
  posePoints[0].visibility = 0.4;
  posePoints[1].x = -0.1;
  drawDetections(canvas, { videoWidth: 640, videoHeight: 480 }, { facePoints, posePoints });
  assert.equal(dots.length, 476 + 31);
});

test('translation, rotation and source resolution changes retain normalized coordinates', () => {
  for (const [width, height] of [
    [640, 480],
    [1280, 720],
    [480, 640],
  ]) {
    const { canvas, dots } = drawing();
    for (const angle of [-Math.PI / 6, 0, Math.PI / 6]) {
      // Move a source point around a fixed center, then translate it right.
      const x = 0.5 + 0.15 * Math.cos(angle) + 0.1;
      const y = 0.5 + 0.15 * Math.sin(angle);
      drawDetections(
        canvas,
        { videoWidth: width, videoHeight: height },
        {
          posePoints: [{ x, y, visibility: 0.9 }],
          facePoints: [{ x, y, visibility: 0 }],
        },
      );
      assert.deepEqual(dots.at(-1).slice(0, 2), [x * width, y * height]);
      assert.deepEqual(dots.at(-2).slice(0, 2), [x * width, y * height]);
    }
    assert.equal(canvas.width, width);
    assert.equal(canvas.height, height);
  }
});

test('missing video metadata clears marks without inventing a 640x480 source', () => {
  const { canvas, dots, clears } = drawing();
  drawDetections(canvas, { videoWidth: 0, videoHeight: 0 }, { facePoints: [{ x: 0.5, y: 0.5 }] });
  assert.equal(dots.length, 0);
  assert.deepEqual(clears, [[0, 0, 300, 150]]);
});
