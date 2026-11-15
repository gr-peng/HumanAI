// Pure numeric helpers shared by browser features.
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function quantile(values, q) {
  if (!values.length) return 0;
  const a = [...values].sort((x, y) => x - y),
    p = (a.length - 1) * q,
    i = Math.floor(p);
  return a[i] + (a[Math.min(i + 1, a.length - 1)] - a[i]) * (p - i);
}
