// Capability manifest. Optional paid sentence repair lives in server/cloud.mjs.
export const repairProviders = Object.freeze({
  local: {
    id: 'local-dsp',
    enabled: true,
    capabilities: [
      'pace',
      'pauses',
      'level',
      'denoise',
      'pitch-example',
      'bounded-pose-warp',
      'synchronized-cuts',
    ],
  },
  generative: {
    id: 'elevenlabs-sync',
    enabled: false,
    requiresConfiguration: true,
    capabilities: ['sentence-tts', 'lip-resynthesis'],
    models: ['eleven_multilingual_v2', 'lipsync-2'],
    verifiedWithRealProvider: false,
    unsupported: ['motion-generation'],
    voiceRequiresOwnVoiceId: true,
  },
});

export function generationRequest({
  sourceId,
  instructions,
  range = null,
  desiredTranscript = null,
}) {
  if (!/^[-a-f0-9]{36}$/.test(sourceId)) throw new Error('需要有效的本机片段');
  return {
    schema: 'stagecue-generation-request-v1',
    sourceId,
    range,
    desiredTranscript,
    instructions: String(instructions).slice(0, 2000),
    preserve: { speakerIdentity: true, voice: true, meaning: true, sourceFile: true },
    output: { audio: true, video: true, sharedTimeMap: true, editReport: true },
    status: 'awaiting-provider',
    uploadAuthorized: false,
  };
}

export function buildRepairRequest({
  options,
  segments,
  poses,
  cuts,
  instructions = '',
  pending = [],
}) {
  return {
    schema: 'stagecue-edit-v2',
    options,
    segments,
    poses,
    cuts,
    revision: {
      instructions,
      unhandled: pending,
      provider: 'local-dsp',
      createdAt: new Date().toISOString(),
    },
  };
}
