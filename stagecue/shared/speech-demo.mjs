export const speechDemo = {
  video: '/fixtures/bad-speech-example-45s.mp4',
  script: '/fixtures/bad-speech-reference-opening.txt',
  videoName: 'Bad Speech Example · Bassaleg ICT',
  scriptName: 'Bad Speech Example · Reference script',
};

export async function loadSpeechDemo(signal) {
  const [video, script] = await Promise.all([
    fetch(speechDemo.video, { signal }),
    fetch(speechDemo.script, { signal }),
  ]);
  if (!video.ok || !script.ok) throw new Error('本机缺少演示视频或讲稿，请查看演示素材安装说明。');
  const [clip, reference] = await Promise.all([video.blob(), script.text()]);
  if (!clip.size || !reference.trim() || reference.length > 15000)
    throw new Error('演示素材读取失败，请重新安装演示素材。');
  return { clip, reference: reference.trim() };
}
