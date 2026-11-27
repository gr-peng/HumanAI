// Explicit browser surface; server/processors/tests/data are never static roots.
export const publicFiles = new Set([
  'rehearsal/app.mjs',
  'rehearsal/index.html',
  'rehearsal/sensors.mjs',
  'rehearsal/browser-speech.mjs',
  'rehearsal/local-speech.mjs',
  'rehearsal/demo-playback.mjs',
  'rehearsal/face-input.mjs',
  'rehearsal/expression.mjs',
  'rehearsal/video-frame.mjs',
  'rehearsal/session.mjs',
  'rehearsal/view.mjs',
  'rehearsal/detection-view.mjs',
  'rehearsal/diagnostics.mjs',
  'rehearsal/tracking.mjs',
  'rehearsal/stance.mjs',
  'rehearsal/cues.mjs',
  'rehearsal/cue-position.mjs',
  'rehearsal/coaching.mjs',
  'rehearsal/acoustics.mjs',
  'rehearsal/emphasis.mjs',
  'rehearsal/script-guide.mjs',
  'rehearsal/script-input.mjs',
  'rehearsal/transcript.mjs',
  'rehearsal/styles.css',
  'rehearsal/experience.css',
  'legacy/core.mjs',
  'legacy/coaching.mjs',
  'legacy/styles.css',
  'legacy/experience.css',
  'recording/browser/app.mjs',
  'recording/browser/index.html',
  'recording/browser/styles.css',
  'recording/browser/cloud-ui.mjs',
  'recording/browser/session.mjs',
  'recording/browser/view.mjs',
  'recording/browser/api.mjs',
  'recording/browser/experience.css',
  'recording/contracts.mjs',
  'recording/editing.mjs',
  'shared/math.mjs',
  'shared/audio.mjs',
  'shared/speech-demo.mjs',
  'shared/i18n.mjs',
  'shared/ui-copy.mjs',
  'shared/text.mjs',
  'shared/runtime/assets.mjs',
  'shared/runtime/models.mjs',
  'shared/runtime/speech-worker.mjs',
  'shared/runtime/audio-worklet.mjs',
  'shared/styles/base.css',
  'shared/styles/experience.css',
  'diagnostics/index.html',
  'diagnostics/app.mjs',
]);
export const legacyAliases = {
  'app.mjs': 'rehearsal/app.mjs',
  'index.html': 'rehearsal/index.html',
  'sensors.mjs': 'rehearsal/sensors.mjs',
  'browser-speech.mjs': 'rehearsal/browser-speech.mjs',
  'face-input.mjs': 'rehearsal/face-input.mjs',
  'core.mjs': 'legacy/core.mjs',
  'coaching.mjs': 'legacy/coaching.mjs',
  'repair.mjs': 'recording/browser/app.mjs',
  'repair.html': 'recording/browser/index.html',
  'repair.css': 'recording/browser/styles.css',
  'cloud-ui.mjs': 'recording/browser/cloud-ui.mjs',
  'repair-provider.mjs': 'recording/contracts.mjs',
  'speech-worker.mjs': 'shared/runtime/speech-worker.mjs',
  'audio-worklet.mjs': 'shared/runtime/audio-worklet.mjs',
  'styles.css': 'legacy/styles.css',
  'experience.css': 'legacy/experience.css',
  'diagnostics.html': 'diagnostics/index.html',
  'diagnostics.mjs': 'diagnostics/app.mjs',
};
export function resolvePublicFile(name) {
  if (name.includes('..')) return null;
  if (name === '/') return { file: 'rehearsal/index.html' };
  const relative = name.slice(1);
  if (Object.hasOwn(legacyAliases, relative)) {
    const file = legacyAliases[relative];
    return relative.endsWith('.html') ? { file } : { redirect: '/' + file };
  }
  if (publicFiles.has(relative)) return { file: relative };
  if (/^\/(vendor\/[\w./-]+|models\/[\w./-]+|fixtures\/[\w.-]+)$/.test(name))
    return { file: relative };
  return null;
}
