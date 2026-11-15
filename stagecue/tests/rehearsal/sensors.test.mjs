import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioInput } from '../../rehearsal/sensors.mjs';

test('late microphone permission after cancellation releases every track', async () => {
  const originalWorker = globalThis.Worker,
    originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let grant,
    stopped = 0,
    ready = 0;
  globalThis.Worker = class {
    postMessage(message) {
      queueMicrotask(() => this.onmessage?.({ data: { id: message.id, type: 'ready' } }));
    }
    terminate() {}
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () =>
          new Promise((resolve) => {
            grant = resolve;
          }),
      },
    },
  });
  try {
    const input = new AudioInput({
      onLevel: () => {},
      onResult: () => {},
      onStatus: () => {},
      onReady: () => ready++,
      now: () => 0,
    });
    const start = input.start('english');
    await new Promise((resolve) => setTimeout(resolve, 1));
    input.cancel();
    grant({ getTracks: () => [{ stop: () => stopped++ }] });
    await assert.rejects(start, { name: 'AbortError' });
    assert.equal(stopped, 1);
    assert.equal(ready, 0);
    assert.equal(input.active, false);
  } finally {
    globalThis.Worker = originalWorker;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});
