import { createFaceModel } from '../shared/runtime/models.mjs';
import { captureVideoFrame } from './video-frame.mjs';
import { expressionCoefficients, expressionGeometry } from './expression.mjs';

// Optional on-device expression observations; coefficients describe visible movement,
// not happiness, personality or confidence. No images are saved.
export class FaceInput {
  constructor(video, onState, { onObservation = () => {} } = {}) {
    this.video = video;
    this.onState = onState;
    this.onObservation = onObservation;
    this.generation = 0;
    this.model = null;
    this.loading = false;
  }
  publish(state) {
    const observation = { at: performance.now(), points: null, faceConnections: [], ...state };
    this.onState(observation);
    this.onObservation({
      kind: 'face',
      ...observation,
      measurements: {
        smile: observation.smile ?? null,
        ...observation.blendshapes,
        geometryValid: observation.geometry?.valid ?? false,
        orientationLimited: observation.geometry?.orientationLimited ?? false,
        faceYaw: observation.geometry?.yaw ?? null,
        facePitch: observation.geometry?.pitch ?? null,
        faceRoll: observation.geometry?.roll ?? null,
        frameTime: this.video.currentTime,
        sourceWidth: this.video.videoWidth,
        sourceHeight: this.video.videoHeight,
        landmarkCount: observation.points?.length || 0,
      },
    });
  }
  async start() {
    if (this.model || this.loading) return;
    this.loading = true;
    const mine = ++this.generation;
    this.publish({ status: 'loading' });
    try {
      const model = await createFaceModel(
        {
          runningMode: 'VIDEO',
          numFaces: 1,
          outputFaceBlendshapes: true,
          minFaceDetectionConfidence: 0.65,
          minFacePresenceConfidence: 0.65,
          minTrackingConfidence: 0.65,
        },
        () => mine === this.generation,
      );
      if (!model) return;
      if (mine !== this.generation) {
        model.close();
        return;
      }
      this.model = model;
      // Use the model's topology, including iris rings; draw shared mesh edges once.
      const edges = [
        'FACE_LANDMARKS_TESSELATION',
        'FACE_LANDMARKS_CONTOURS',
        'FACE_LANDMARKS_LEFT_IRIS',
        'FACE_LANDMARKS_RIGHT_IRIS',
      ].flatMap((name) => model.constructor[name] || []);
      this.faceConnections = [
        ...new Map(
          edges.map((edge) => [
            `${Math.min(edge.start, edge.end)}:${Math.max(edge.start, edge.end)}`,
            edge,
          ]),
        ).values(),
      ];
      this.last = -Infinity;
      this.lastVideo = -1;
      this.loop();
    } catch (error) {
      if (mine === this.generation) this.publish({ status: 'error', message: error.message });
    } finally {
      if (mine === this.generation) this.loading = false;
    }
  }
  loop = () => {
    if (!this.model) return;
    const t = performance.now();
    if (
      t - this.last >= 300 &&
      this.video.readyState >= 2 &&
      this.video.currentTime !== this.lastVideo
    ) {
      this.last = t;
      this.lastVideo = this.video.currentTime;
      try {
        this.inputFrame = captureVideoFrame(this.video, this.inputFrame);
        const result = this.model.detectForVideo(this.inputFrame, t),
          categories = result.faceBlendshapes?.[0]?.categories,
          inferenceMs = performance.now() - t,
          points = result.faceLandmarks?.[0] || null;
        if (!categories?.length || !points?.length) {
          this.publish({ status: 'missing', at: t, inferenceMs, points });
        } else {
          const blendshapes = expressionCoefficients(categories);
          const smile = [blendshapes.mouthSmileLeft, blendshapes.mouthSmileRight].every(
            Number.isFinite,
          )
            ? (blendshapes.mouthSmileLeft + blendshapes.mouthSmileRight) / 2
            : null;
          this.publish({
            status: 'active',
            smile,
            blendshapes,
            geometry: expressionGeometry(points, this.video.videoWidth / this.video.videoHeight),
            at: t,
            points,
            inferenceMs,
            faceConnections: this.faceConnections || [],
          });
        }
      } catch (error) {
        this.stop();
        this.publish({ status: 'error', message: error.message });
        return;
      }
    }
    this.frame = requestAnimationFrame(this.loop);
  };
  stop() {
    this.generation++;
    cancelAnimationFrame(this.frame);
    this.model?.close();
    this.model = null;
    this.loading = false;
    this.inputFrame = undefined;
    this.publish({ status: 'off' });
  }
}
