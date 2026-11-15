import { assets } from './assets.mjs';

// Only library/fileset setup is shared. Every caller owns and closes its model.
async function vision() {
  const module = await import(assets.visionModule);
  const files = await module.FilesetResolver.forVisionTasks(assets.visionWasm);
  return { module, files };
}

export async function createPoseModel(options, isCurrent = () => true) {
  const { module, files } = await vision();
  if (!isCurrent()) return null;
  return module.PoseLandmarker.createFromOptions(files, {
    ...options,
    baseOptions: { modelAssetPath: assets.poseModel, delegate: 'CPU', ...options.baseOptions },
  });
}

export async function createFaceModel(options, isCurrent = () => true) {
  const { module, files } = await vision();
  if (!isCurrent()) return null;
  return module.FaceLandmarker.createFromOptions(files, {
    ...options,
    baseOptions: { modelAssetPath: assets.faceModel, delegate: 'CPU', ...options.baseOptions },
  });
}
