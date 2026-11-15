import { pipeline, env } from '../../vendor/transformers.js';
import { assets } from './assets.mjs';
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = assets.modelRoot;
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = assets.onnxWasm;
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.proxy = false;
let recognizer;
self.onmessage = async ({ data }) => {
  try {
    recognizer ??= await pipeline('automatic-speech-recognition', 'whisper-tiny', {
      device: 'wasm',
      dtype: 'q8',
      progress_callback: (p) =>
        self.postMessage({ type: 'progress', id: data.id, progress: p.progress, status: p.status }),
    });
    if (data.type === 'init') {
      self.postMessage({ type: 'ready', id: data.id });
      return;
    }
    const start = performance.now(),
      audio = new Float32Array(data.audio);
    try {
      const result = await recognizer(audio, {
        language: data.language || 'english',
        task: 'transcribe',
        return_timestamps: data.timestamps ? 'word' : false,
        chunk_length_s: data.timestamps ? 25 : 0,
        stride_length_s: data.timestamps ? 3 : 0,
        max_new_tokens: data.timestamps ? 256 : 128,
        do_sample: false,
      });
      self.postMessage({
        type: 'result',
        id: data.id,
        text: result.text.trim(),
        chunks: result.chunks || [],
        inferenceMs: performance.now() - start,
      });
    } finally {
      audio.fill(0);
    }
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, error: error.message });
  }
};
