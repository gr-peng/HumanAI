// A prerecorded clip supplies the same device-stream interface as a live round.
export function createDemoPlayback(clip, onEnded) {
  const video = document.createElement('video');
  if (typeof video.captureStream !== 'function')
    throw new Error('当前浏览器无法播放排练样片，请使用 Chrome 或 Edge。');
  const url = URL.createObjectURL(clip);
  video.playsInline = true;
  video.src = url;
  video.addEventListener('ended', onEnded, { once: true });
  let context, capture, sound, opening;
  let closed = false;

  async function open() {
    context = new AudioContext();
    const input = context.createMediaElementSource(video);
    const gain = context.createGain();
    const limiter = context.createDynamicsCompressor();
    sound = context.createMediaStreamDestination();
    // The sample is quiet. Boost the replay for the listener and the local detector.
    gain.gain.value = 4;
    input.connect(gain).connect(limiter);
    limiter.connect(sound);
    limiter.connect(context.destination);
    capture = video.captureStream();
    await Promise.all([context.resume(), video.play()]);
  }

  return {
    async stream(kind) {
      if (closed) throw new DOMException('Demo stopped', 'AbortError');
      await (opening ??= open());
      if (closed) throw new DOMException('Demo stopped', 'AbortError');
      const [track] = kind === 'video' ? capture.getVideoTracks() : sound.stream.getAudioTracks();
      if (!track) throw new Error('演示样片缺少所需的音视频轨道。');
      return new MediaStream([track.clone()]);
    },
    pause() {
      video.pause();
    },
    close() {
      if (closed) return;
      closed = true;
      video.removeEventListener('ended', onEnded);
      video.pause();
      capture?.getTracks().forEach((track) => track.stop());
      sound?.stream.getTracks().forEach((track) => track.stop());
      context?.close().catch(() => {});
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    },
  };
}
