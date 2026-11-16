// Materialize the displayed source pixels before MediaPipe's WebGL upload.
// Direct HTMLVideoElement uploads can use a differently cropped/scaled camera
// texture in some browsers. A 2D copy uses the video's intrinsic dimensions;
// no CSS mirroring, layout size or coordinate compensation belongs here.
export function captureVideoFrame(video, canvas = document.createElement('canvas')) {
  const width = video.videoWidth,
    height = video.videoHeight;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  canvas.getContext('2d').drawImage(video, 0, 0, width, height);
  return canvas;
}
