import assert from 'node:assert/strict';

// Use Chromium's virtual microphone, a real AudioContext/worklet and a real
// clock. The previous silent-output graph slowed down after about 30 seconds.
export async function runRehearsalAudioClock(context, base) {
  const page = await context.newPage();
  await page.clock.resume();
  try {
    await page.goto(base + '/diagnostics.html');
    const result = await page.evaluate(async () => {
      const { AudioInput } = await import('/rehearsal/sensors.mjs');
      let firstAt,
        firstSample,
        lastSample = 0,
        packets = 0,
        rate;
      const input = new AudioInput({
        now: () => performance.now() / 1000,
        onLevel() {},
        onResult() {},
        onStatus() {},
        onReady() {},
        onSamples(samples, position) {
          firstAt ??= performance.now();
          lastSample = position.startSample + samples.length;
          firstSample ??= lastSample;
          rate = position.sampleRate;
          packets++;
        },
      });
      try {
        await input.start('english', { transcribe: false });
        const tracks = input.stream.getTracks();
        await new Promise((resolve) => setTimeout(resolve, 42000));
        const wallSeconds = (performance.now() - firstAt) / 1000;
        const audioSeconds = (lastSample - firstSample) / rate;
        input.cancel();
        return {
          wallSeconds,
          audioSeconds,
          packets,
          stopped: tracks.every((t) => t.readyState === 'ended'),
        };
      } finally {
        input.cancel();
      }
    });
    assert.ok(result.wallSeconds >= 40 && result.packets > 100, JSON.stringify(result));
    assert.ok(Math.abs(result.wallSeconds - result.audioSeconds) < 0.75, JSON.stringify(result));
    assert.equal(result.stopped, true);
    return ['real capture sample clock stays aligned beyond the 30-second silent-sink threshold'];
  } finally {
    await page.close();
  }
}
