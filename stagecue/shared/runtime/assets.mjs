// Browser URLs, independent of page location. Model assets stay in one directory.
export const assets = Object.freeze({
  speechWorker: '/shared/runtime/speech-worker.mjs',
  audioWorklet: '/shared/runtime/audio-worklet.mjs',
  visionModule: '/vendor/vision.mjs',
  visionWasm: '/vendor/mediapipe',
  poseModel: '/models/pose_landmarker_lite.task',
  faceModel: '/models/face_landmarker.task',
  modelRoot: '/models/',
  onnxWasm: '/vendor/',
});
