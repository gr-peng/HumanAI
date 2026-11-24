import { clamp } from '../shared/math.mjs';

// Normalized face bounds, independent of CSS mirroring and viewport dimensions.
export function faceBounds(points) {
  const valid = (points || []).filter(
    (p) =>
      p &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y) &&
      p.x >= 0 &&
      p.x <= 1 &&
      p.y >= 0 &&
      p.y <= 1,
  );
  if (!valid.length) return null;
  return {
    left: Math.min(...valid.map((p) => p.x)),
    right: Math.max(...valid.map((p) => p.x)),
    top: Math.min(...valid.map((p) => p.y)),
    bottom: Math.max(...valid.map((p) => p.y)),
  };
}

export function smoothFaceBounds(previous, current) {
  if (!previous || !current) return current;
  // A new person/large movement should not leave the label at an old location.
  if (Math.abs(current.left - previous.left) > 0.2 || Math.abs(current.top - previous.top) > 0.2)
    return current;
  return Object.fromEntries(
    Object.keys(current).map((key) => [key, previous[key] + 0.4 * (current[key] - previous[key])]),
  );
}

export function projectFaceBounds(face, sourceWidth, sourceHeight, width, height) {
  if (!face || !sourceWidth || !sourceHeight) return null;
  const scale = Math.min(width / sourceWidth, height / sourceHeight),
    w = sourceWidth * scale,
    h = sourceHeight * scale,
    ox = (width - w) / 2,
    oy = (height - h) / 2;
  return {
    x: ox + (1 - face.right) * w,
    y: oy + face.top * h,
    width: (face.right - face.left) * w,
    height: (face.bottom - face.top) * h,
  };
}

const overlap = (a, b) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

// Captions prefer the bottom. If neither edge has room around the face, use the
// adjacent dock rather than covering a close-up. Coordinates stay in stage CSS pixels.
export function placeCaption({ bounds, width, height, faces = [] }) {
  if (height > bounds.height) return { side: 'dock' };
  const x = bounds.x + (bounds.width - width) / 2;
  for (const [side, y] of [
    ['bottom', bounds.y + bounds.height - height],
    ['top', bounds.y],
  ]) {
    const box = { x, y, width, height, side };
    const clear = faces.filter(Boolean).every(
      (face) =>
        !overlap(box, {
          x: face.x - 8,
          y: face.y - 8,
          width: face.width + 16,
          height: face.height + 16,
        }),
    );
    if (clear) return box;
  }
  return { side: 'dock' };
}

// Bounds already exclude the header, subtitles and bottom controls. Keep the
// previous side while it fits, then try the opposite side and above/below.
export function placeFaceCues({
  face,
  bounds,
  width,
  height,
  previousSide,
  obstacles = [],
  allowDock = false,
}) {
  if (allowDock && (width > bounds.width || height > bounds.height)) return { side: 'dock' };
  const limit = (x, y, side) => ({
    x: clamp(x, bounds.x, Math.max(bounds.x, bounds.x + bounds.width - width)),
    y: clamp(y, bounds.y, Math.max(bounds.y, bounds.y + bounds.height - height)),
    width,
    height,
    side,
  });
  const fallback = [
    limit(bounds.x, bounds.y, 'fixed'),
    limit(bounds.x + bounds.width - width, bounds.y, 'fixed'),
  ];
  if (allowDock)
    fallback.push(
      limit(bounds.x, bounds.y + bounds.height - height, 'fixed'),
      limit(bounds.x + bounds.width - width, bounds.y + bounds.height - height, 'fixed'),
    );
  if (!face) {
    const best = fallback.sort((a, b) =>
      obstacles.reduce((n, r) => n + overlap(a, r) - overlap(b, r), 0),
    )[0];
    return allowDock && obstacles.some((r) => overlap(best, r) > 0) ? { side: 'dock' } : best;
  }
  const gap = 12,
    middleY = face.y + (face.height - height) / 2,
    candidates = [
      limit(face.x + face.width + gap, middleY, 'right'),
      limit(face.x - width - gap, middleY, 'left'),
      limit(face.x + (face.width - width) / 2, face.y - height - gap, 'above'),
      limit(face.x + (face.width - width) / 2, face.y + face.height + gap, 'below'),
    ];
  if (previousSide === 'left') [candidates[0], candidates[1]] = [candidates[1], candidates[0]];
  // The score is only a last resort for an extreme close-up that leaves no
  // completely free rectangle; normal placements never overlap the face/cues.
  const best = [...candidates, ...fallback]
    .map((box) => ({
      box,
      score: overlap(box, face) + obstacles.reduce((n, r) => n + overlap(box, r), 0),
    }))
    .sort((a, b) => a.score - b.score)[0];
  return allowDock && best.score > 0 ? { side: 'dock' } : best.box;
}
