import test from 'node:test';
import assert from 'node:assert/strict';
import { drawDetections } from '../../rehearsal/detection-view.mjs';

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
