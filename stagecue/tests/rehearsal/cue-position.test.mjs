import test from 'node:test';
import assert from 'node:assert/strict';
import {
  faceBounds,
  smoothFaceBounds,
  projectFaceBounds,
  placeFaceCues,
  placeCaption,
} from '../../rehearsal/cue-position.mjs';

test('a crowded voice stack uses the adjacent dock rather than obscuring face, captions or existing cues', () => {
  assert.equal(
    placeFaceCues({
      face: { x: 100, y: 80, width: 110, height: 120 },
      bounds: { x: 12, y: 65, width: 296, height: 170 },
      width: 175,
      height: 125,
      allowDock: true,
    }).side,
    'dock',
  );
  assert.equal(
    placeFaceCues({
      face: null,
      bounds: { x: 12, y: 65, width: 296, height: 80 },
      width: 175,
      height: 125,
      allowDock: true,
    }).side,
    'dock',
  );
});

test('captions use the opposite edge of a low face and dock when both edges are occupied', () => {
  const options = { bounds: { x: 12, y: 65, width: 616, height: 345 }, width: 590, height: 73 };
  const lowFace = { x: 220, y: 260, width: 200, height: 150 };
  assert.equal(placeCaption(options).side, 'bottom');
  assert.equal(placeCaption({ ...options, faces: [lowFace] }).side, 'top');
  assert.equal(
    placeCaption({ ...options, faces: [{ x: 50, y: 20, width: 540, height: 440 }] }).side,
    'dock',
  );
  assert.equal(
    placeCaption({ ...options, bounds: { ...options.bounds, height: 50 } }).side,
    'dock',
  );
});

test('caption placement avoids the latest face while its smoothed position is still higher', () => {
  const options = { bounds: { x: 12, y: 65, width: 616, height: 345 }, width: 590, height: 73 };
  const previousFace = { x: 220, y: 155, width: 200, height: 150 };
  const observedFace = { ...previousFace, y: 220 };
  assert.equal(placeCaption({ ...options, faces: [previousFace] }).side, 'bottom');
  assert.equal(placeCaption({ ...options, faces: [previousFace, observedFace] }).side, 'top');
});

test('face bounds ignore invalid points and map the complete box through mirrored contain geometry', () => {
  const face = faceBounds([
    { x: 0.2, y: 0.25 },
    { x: 0.4, y: 0.5 },
    { x: NaN, y: 0.8 },
    { x: 2, y: 0.2 },
  ]);
  assert.deepEqual(face, { left: 0.2, right: 0.4, top: 0.25, bottom: 0.5 });
  assert.deepEqual(projectFaceBounds(face, 640, 480, 960, 480), {
    x: 544,
    y: 120,
    width: 128,
    height: 120,
  });
  assert.deepEqual(projectFaceBounds(face, 640, 480, 420, 720), {
    x: 252,
    y: 281.25,
    width: 84,
    height: 78.75,
  });
  assert.equal(faceBounds([]), null);
  assert.equal(projectFaceBounds(face, 0, 0, 960, 480), null);
});

test('small face movement is smoothed while large movement and loss discard the old anchor', () => {
  const previous = { left: 0.2, right: 0.4, top: 0.2, bottom: 0.5 };
  const moved = { left: 0.25, right: 0.45, top: 0.25, bottom: 0.55 };
  const result = smoothFaceBounds(previous, moved);
  assert.ok(Math.abs(result.left - 0.22) < 1e-10);
  assert.ok(Math.abs(result.bottom - 0.52) < 1e-10);
  assert.equal(smoothFaceBounds(previous, null), null);
  assert.equal(smoothFaceBounds(null, moved), moved);
  const jump = { left: 0.7, right: 0.9, top: 0.2, bottom: 0.5 };
  assert.equal(smoothFaceBounds(previous, jump), jump);
});

test('face cues change side at the edge and keep that side while there is enough room', () => {
  const bounds = { x: 12, y: 70, width: 876, height: 280 };
  const options = { bounds, width: 160, height: 80 };
  let result = placeFaceCues({ ...options, face: { x: 350, y: 100, width: 150, height: 150 } });
  assert.equal(result.side, 'right');
  assert.equal(result.x, 512);
  result = placeFaceCues({
    ...options,
    face: { x: 650, y: 100, width: 180, height: 150 },
    previousSide: 'right',
  });
  assert.equal(result.side, 'left');
  assert.ok(result.x + result.width < 650);
  result = placeFaceCues({
    ...options,
    face: { x: 350, y: 100, width: 150, height: 150 },
    previousSide: result.side,
  });
  assert.equal(result.side, 'left');
});

test('a measured subtitle boundary constrains the whole cue stack at narrow sizes', () => {
  const bounds = { x: 12, y: 65, width: 326, height: 125 };
  for (const x of [0, 120, 250]) {
    const placed = placeFaceCues({
      face: { x, y: 80, width: 100, height: 140 },
      bounds,
      width: 155,
      height: 85,
    });
    assert.ok(placed.x >= bounds.x);
    assert.ok(placed.x + placed.width <= bounds.x + bounds.width);
    assert.ok(placed.y >= bounds.y);
    assert.ok(placed.y + placed.height <= bounds.y + bounds.height);
  }
});

test('head and body cue rectangles cause the face cue stack to choose a free side', () => {
  const placed = placeFaceCues({
    face: { x: 350, y: 100, width: 150, height: 150 },
    bounds: { x: 12, y: 70, width: 876, height: 280 },
    width: 160,
    height: 80,
    obstacles: [{ x: 510, y: 100, width: 170, height: 160 }],
  });
  assert.equal(placed.side, 'left');
  assert.ok(placed.x + placed.width < 350);
});

test('no face uses a fixed visible location independent of camera and body coordinates', () => {
  const bounds = { x: 12, y: 65, width: 326, height: 180 };
  const placed = placeFaceCues({ face: null, bounds, width: 155, height: 40 });
  assert.equal(placed.side, 'fixed');
  assert.equal(placed.x, 12);
  assert.equal(placed.y, 65);
});

test('smoothed anchors avoid the latest face position during movement in either direction', () => {
  const previous = { left: 0.45, right: 0.65, top: 0.2, bottom: 0.6 };
  for (const [left, right, previousSide] of [
    [0.3, 0.5, 'right'],
    [0.6, 0.8, 'left'],
  ]) {
    const current = { ...previous, left, right },
      observed = projectFaceBounds(current, 640, 480, 960, 480),
      placed = placeFaceCues({
        face: projectFaceBounds(smoothFaceBounds(previous, current), 640, 480, 960, 480),
        bounds: { x: 12, y: 65, width: 936, height: 330 },
        width: 155,
        height: 80,
        previousSide,
        obstacles: [observed],
      });
    assert.ok(
      placed.x + placed.width <= observed.x ||
        placed.x >= observed.x + observed.width ||
        placed.y + placed.height <= observed.y ||
        placed.y >= observed.y + observed.height,
      'position smoothing must not hide the current face',
    );
  }
});
