// Duration-preserving PCM resampling; no capture or scheduling state.
export function resample(input, sourceRate, targetRate = 16000) {
  if (sourceRate === targetRate) return input.slice();
  // Area averaging provides a simple low-pass during downsampling.
  const ratio = sourceRate / targetRate,
    out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = i * ratio,
      b = (i + 1) * ratio;
    let sum = 0;
    for (let j = Math.floor(a); j < Math.ceil(b); j++)
      sum += (input[j] || 0) * (Math.min(j + 1, b) - Math.max(j, a));
    out[i] = sum / ratio;
  }
  return out;
}
