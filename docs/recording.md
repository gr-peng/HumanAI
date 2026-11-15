# 一遍过录制与数据

1. 在工作台录制或导入最长约 120 秒、200 MB 的视频。也可点击“试用公开样本”。
2. 核对分段转写与疑似口误。可以回听、保留原话，或确认剪去指定区间。
3. 选择语速、停顿、音量、降噪等调整，再生成预览。补充意见由本地规则整理成调整清单，确认后应用。
4. 对照原片试听并下载 MP4、WAV 或 JSON 报告。

## 云端短句流程

工作台的直接 API 流程使用 ElevenLabs `eleven_multilingual_v2` 和 Sync `lipsync-2`。在本机页面填写各自密钥、ElevenLabs 的授权 Voice ID 及账户单价。密钥保存在当前服务进程内存中，也可从 `ELEVENLABS_API_KEY`、`ELEVENLABS_VOICE_ID`、`SYNC_API_KEY` 环境变量读取。

先选择 2–12 秒原片范围并填写新台词。确认后，配音阶段将文本及 Voice ID 发送给 ElevenLabs。接受试听后，可再次确认将选区的静音画面与新音频发送给 Sync。完成后在本地将结果拼回原片，另存一版。界面的人民币估算预算预留包含订阅及请求估算，实际收费以服务商账户为准。

真实试验在 Sync Studio 单独完成，使用授权音色与 `sync-3` 生成 10.08 秒换词样片。该试验使用的 Sync 音色 ID 与直接 API 流程的 ElevenLabs Voice ID 属于不同配置。工作台的直接 API 端到端真实账户验收仍待完成。

## 本机存储与故障排查

- Node 服务监听 `127.0.0.1`。录制任务在 `stagecue/.local-media/` 暂存，服务运行时闲置约两小时后清理。也可用页面按钮清除本机片段。
- Python 默认由 `python` 命令启动。可用 `STAGECUE_PYTHON` 指定虚拟环境解释器，`STAGECUE_FFMPEG` 和 `STAGECUE_FFPROBE` 指定工具路径。
- 用 `ffmpeg -filters` 检查 `rubberband` 和 `arnndn`。若浏览器提示模型缺失，重新运行 `python stagecue/setup_models.py` 并刷新页面。
- 启用增强识别后，录制分析会调用另一个本地 Python 进程。模型不可用时回退到保守模式。

## 重构后的代码位置与兼容入口

- 录制页面及浏览器会话、视图、API 调用在 `stagecue/recording/browser/`；录后指令解析与请求数据整理在 `stagecue/recording/editing.mjs`、`contracts.mjs`。
- Node 任务、上传与云端流程在 `stagecue/recording/server/`；本地分析、修复、可选增强识别和公共媒体工具在 `stagecue/recording/processors/`。云端处理器与本地修复处理器共用 `media.py`，不相互导入。
- 录后测试在 `stagecue/tests/recording/`，跨页面与本地服务集成测试在 `stagecue/tests/integration/`。数据字段和原片/输出时间基准见 [contracts.md](contracts.md)。
- `/repair.html` 和原有 API 路径保持兼容。`python stagecue/setup_models.py`、`python stagecue/setup_local_speech.py` 仍可使用，安装实现位于 `stagecue/tools/`；旧 Python 处理器和测试入口为兼容包装，新功能修改对应的 canonical 文件。
- 模型、配置、`vendor/` 和 `.local-media/` 仍在原来的 `stagecue/` 下，不随处理器迁移。`setup_local_speech.py` 中 `vendor/python312` 是沿用的目录名，安装使用当前解释器；在本项目中应先激活 `humanAI` 再执行。
