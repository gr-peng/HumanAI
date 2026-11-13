# HumanAI · StageCue 演讲伴航

HumanAI 是人本 AI 课程项目。**排练**在你讲的时候提供可关闭的提示，**一遍过**在录完之后分析素材，让你先听、先看，再决定哪些地方要改。

| 板块 | 入口 | 模型与实现 | 已实现 |
| --- | --- | --- | --- |
| 实时排练 | [排练首页](http://127.0.0.1:8793/) | Whisper tiny multilingual Q8，经 Transformers.js 和 ONNX Runtime Web 在浏览器 WASM 中推理。MediaPipe Pose Landmarker Lite 提取身体关键点，可选 Face Landmarker 提取微笑相关系数。 | 增量字幕、语速和音高变化提示、疑似重复与犹豫标记、可选讲稿辅助、晃动与歪头提醒。可以暂停或延后提示、标记误判、导出复盘 JSON。 |
| 一遍过 · 本地 | [录制工作台](http://127.0.0.1:8793/repair.html) | 默认复用浏览器 Whisper tiny 与 Pose Landmarker Lite。可选 faster-whisper small（CPU INT8，目前增强转写为英文）和 Silero VAD。FFmpeg、Rubber Band 与 OpenCV 处理音视频。 | 摄像头录制或导入、逐段分析和回听、确认后同步剪除、保守调速与长停顿压缩、音量调整和降噪、轻微姿态平滑、补充意见转为可确认的调整清单。支持前后对比和导出。 |
| 一遍过 · 云端短句 | 录制工作台底部 | ElevenLabs `eleven_multilingual_v2` 配音与 Sync `lipsync-2` 口型。 | 代码支持选取 2–12 秒、手动改词、试听配音、确认后生成口型并拼回原片。直接 API 流程经过模拟响应与真实本地拼接测试。真实换词样片在 **Sync Studio** 中另行使用授权音色和 `sync-3` 生成，时长 10.08 秒。 |

排练把语速、音高和姿态指标交给规则判断，结合个人基线和提醒间隔控制打扰。字幕可能随识别结果修订，标红文字需要回听确认。另有默认关闭的 Web Speech API 模式，开启后浏览器可能使用其在线识别服务。

本地一遍过保留原始素材，用同一条时间映射同步处理音频和视频。可信转写才允许自动调速（每段最多 ±8%）。Silero VAD、词级时间戳与音量共同保护轻声语句。降噪可使用 RNNoise bd（FFmpeg `arnndn`），也支持 FFT 回退。语调示范和肩髋几何平滑属于可选实验功能。转写文本可以纠正识别错误，实际改词要走配音流程。

### 待实现

- 提升中英文口误检测，区分真正错词、口音、故意重复与模型误识别。
- 把真实换词试验接入工作台，验证多句修复、音色一致、句间衔接和口型自然度。
- 实现语义重音与表达意图分析，以及镜头视线反馈。
- 实现抬头、移出插兜手臂等动作重建。目前局部姿态平滑只处理小幅几何偏移。
- 做队友试用和用户研究，记录误报、打扰、重录次数和修复接受度。

## 克隆与运行

需要 **Git、Node.js 20+、Python 3.10–3.12**。排练用 Chrome 或 Edge，浏览器会请求摄像头和麦克风权限。首次安装会联网下载模型与推理库。

```powershell
git clone https://github.com/gr-peng/HumanAI.git
cd HumanAI
python stagecue/setup_models.py
node stagecue/server.mjs
```

打开 [http://127.0.0.1:8793/](http://127.0.0.1:8793/)。[模型自检页](http://127.0.0.1:8793/diagnostics.html)可用公开语音样本检查依赖。若端口已占用，可在 PowerShell 设置 `$env:STAGECUE_PORT = '8794'` 后启动。

使用**一遍过**时，还需安装 FFmpeg 和 FFprobe，并把它们加入 PATH。FFmpeg 构建需包含 `libx264`、`aac`、`rubberband`、`afftdn` 和 `arnndn`。在运行服务的同一个环境安装 Python 依赖，重启服务后进入录制页，可用“试用公开样本”验证。

```powershell
python -m pip install -r requirements.txt
ffmpeg -version
ffprobe -version
```

可选的英文增强转写需要约 500 MB 模型。用 Python 3.12 运行一次 `stagecue/setup_local_speech.py`，然后重新导入或录制片段。基础排练和本地录制无需云端密钥。云端模型需要各自的服务账号、授权音色、密钥和账户单价，可在录制页配置。详细操作见 [录制与数据说明](docs/recording.md)。

## 目录

```text
HumanAI/
├── README.md
├── requirements.txt
├── docs/                录制说明、演示讲稿、模型来源
└── stagecue/
    ├── index.html       排练入口
    ├── repair.html      一遍过入口
    ├── server.mjs       本地 HTTP 服务
    ├── *.mjs            浏览器交互、模型推理、修复接口
    ├── *.py             模型安装与本地音视频处理
    ├── fixtures/        公开演示素材与署名
    └── tests/           规则、接口及音视频测试
```

`models/` 和 `vendor/` 在安装时生成，`.local-media/` 保存本机的临时录制、修复产物与预算记录。这些目录由 Git 忽略。排练过程中默认在本地分析，录制导入默认交给本机服务处理。云端操作在用户确认后发送选定文本、配音或短视频片段。

## 测试

```powershell
$env:STAGECUE_SKIP_ASR = '1'
node --test stagecue/tests/*.test.mjs
python stagecue/tests/repair_test.py
python stagecue/tests/repair_format_test.py
python stagecue/tests/denoise_test.py
python stagecue/tests/cloud_processor_test.py
Remove-Item Env:STAGECUE_SKIP_ASR
```

测试使用合成或公开素材。同步测试检查时间轴和已知音画事件，真人音色、自然口型和动作质量需另行人工评价。
