# 演示素材

- `mit-ana-bell.mp4` 来自 MIT OpenCourseWare 的 [6.0001 Lecture 1: What is Computation?](https://live.ocw.mit.edu/courses/6-0001-introduction-to-computer-science-and-programming-in-python-fall-2016/resources/lecture-1-what-is-computation/)，讲者 Ana Bell。截取源片约 05:27.36–06:10.00，并转码用于本地测试。本片段沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)。
- `jfk.wav` 由模型安装脚本从 [Transformers.js 文档样本](https://huggingface.co/datasets/Xenova/transformers.js-docs/blob/main/jfk.wav) 下载，用于语音自检。
- 排练和一遍过的演示导入共用 [Bad Speech Example — Bassaleg ICT](https://www.youtube.com/watch?v=SojAr3DdxrA) 的 45.5 秒片段。将已准备的视频保存为当前目录的 `bad-speech-example-45s.mp4` 即可。`bad-speech-reference-opening.txt` 随仓库提供，包含音频较清晰的开头，供排练和录后核对。
- 若只有原片，在仓库根目录用下列命令生成演示片段。片段保存在本机。录制页还可用「载入公开视频」体验完整版 `bad-speech-example.mp4` 或 MIT OCW 片段。

```powershell
ffmpeg -ss 6.27 -i stagecue/fixtures/bad-speech-example.mp4 -t 45.48 -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart stagecue/fixtures/bad-speech-example-45s.mp4
```
