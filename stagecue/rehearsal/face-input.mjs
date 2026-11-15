import { createFaceModel } from '../shared/runtime/models.mjs';

// Optional on-device expression cues; coefficients describe visible mouth movement,
// not happiness, personality or confidence. No images are retained.
export class FaceInput {
  constructor(video, onState) {
    this.video = video;
    this.onState = onState;
    this.generation = 0;
    this.model = null;
    this.loading = false;
  }
  async start() {
    if (this.model || this.loading) return;
    this.loading = true;
    const mine = ++this.generation;
    this.onState({ status: 'loading' });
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
      this.last = -Infinity;
      this.lastVideo = -1;
      this.neutralSince = null;
      this.loop();
    } catch (error) {
      if (mine === this.generation) this.onState({ status: 'error', message: error.message });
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
        const result = this.model.detectForVideo(this.video, t),
          categories = result.faceBlendshapes[0]?.categories;
        if (!categories) {
          this.neutralSince = null;
          this.onState({ status: 'missing' });
        } else {
          const score = (name) => categories.find((c) => c.categoryName === name)?.score ?? 0;
          const smile = (score('mouthSmileLeft') + score('mouthSmileRight')) / 2;
          if (smile < 0.18) this.neutralSince ??= t;
          else this.neutralSince = null;
          this.onState({
            status: 'active',
            smile,
            remind: this.neutralSince !== null && t - this.neutralSince > 8000,
            at: t,
          });
        }
      } catch (error) {
        this.stop();
        this.onState({ status: 'error', message: error.message });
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
    this.onState({ status: 'off' });
  }
}
