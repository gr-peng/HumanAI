# HumanAI · StageCue 演讲伴航

StageCue 是 AIAA 3800 Human-Centered AI 课程的期末项目，是一个帮助用户练习和改进演讲的 AI 教练。项目结合语音、身体姿态和面部动作分析，让用户在演讲过程中获得提示，也能在录制后回看问题、选择需要的调整。

项目强调用户对反馈和修改的控制：排练提示可以关闭、延后或标记为误判；录后修改需要用户确认，并提供原片与修复版本的对比。当前系统以可观察的语音和动作指标为依据，尚不具备完整的情绪或演讲意图理解能力。

## 主要功能（目前已实现）

### 实时排练

通过麦克风和摄像头分析演讲过程，在页面上提供字幕、声音建议和画面提示：

- 英文流式字幕、语速和连续声音变化反馈，以及疑似重复、犹豫和重说标记。实时首版面向英文演讲，包括非母语英语；录后语言能力独立。
- 可选导入TXT或DOCX英文讲稿，统一比较完整讲稿，定位并列出待核对的词面差异。
- 身体晃动、歪头提醒，以及默认开启、可关闭的表情变化提醒；表情只依据可靠画面，停顿、静音或关闭麦克风时仍可判断，视觉证据不足时暂停。
- 可调整的目标语速、提醒间隔和功能开关；支持导出字幕、指标及用户反馈，供练习后回顾。

字幕会随着识别结果更新，稳定文字中的重复／犹豫及讲稿差异可实时标红，不必等语段定稿。视频内字幕与下方记录统一将待核对候选显示为红字及红色背景。红字不代表确认口误，识别修订或回撤后同步更新；未稳定尾部暂不标记，普通稳定前缀下划线只表示识别状态。用户练后确认的口误以实线和字重区分，标为有意表达或识别错误的候选取消红色。姿态反馈会参考个人基线，提醒策略也会考虑持续时间和打扰频率。

表情变化检测目前作为步骤7阶段版本保留，仍可能出现误提醒、短促提示、撤下偏晚和可用画面覆盖不足。嘴型暂不可比较时主要依据眉部，细微或渐变表情可能漏检；提示只描述近期可观察变化，不判断情绪或整场表现，尚未达到全部验收目标。

声音变化分析在浏览器连续处理收音，结合音高、响度包络、节奏及本轮基线，目标是在可靠低变化讲话累计约5–8秒后提示“试着让声音更有起伏 🎶”，真实停顿不计入讲话时间。视频气泡与左侧详细依据使用同一判断，空间不足时紧邻视频呈现。短换气不强制闪断；约0.8–2秒句间停顿会撤下提示、保留仍新鲜的证据，恢复后需新增讲话短确认。更长停顿、断流或质量失效重新积累。确认静音不稀释音高覆盖率，清辅音、弱声、噪声和音高失败仍计入非静音分母；单个旧峰值不反复清零计时，持续新变化会撤下。轻声、噪声和数据不足不会显示为“表现正常”。它仍是经验规则，可能漏报、误报或短促提醒，未完成跨人物准确率验证；不判断情绪、语义重音或整场表现。

点击开始后收音不等待英文字幕服务准备。字幕服务延迟或不可用时，声音分析仍可运行；未被字幕覆盖的开头明确记为缺口，不补造转写或时间。上述本机功能无需密钥，沿用“语调与流畅度”开关、暂停、延后和历史反馈。

配置可选的 DeepSeek 官方 `deepseek-flash` 后，导入讲稿成功即自动生成重点建议，无需开始排练，不依赖麦克风或“语调与流畅度”开关。仅发送讲稿文字及必要提示，实际转写、音视频和检测留在本机。右侧只读原稿以琥珀色高亮可选重点；点击后在短语旁查看理由和表达建议，可用×、Esc或点击外部关闭。长稿保持段落，正文限高并支持滚轮、方向键、PageUp/PageDown及Tab/Enter；不会主动滚动、打开卡片或抢焦点。数量按内容选择，无固定配额；未标位置也可以强调。

讲稿建议不再分析或评判实际声音中的强调情况。原有整体声音变化提醒继续运行，字幕红字及词面差异反馈独立保留。桌面以视频为主体；窄屏先显示视频，再显示讲稿。关键点开关、检测概览、诊断导出、练习指标及提醒足迹保持可用。

### 录制与录后修复

“一遍过”工作台支持摄像头录制或导入视频。用户可以逐段回听、修改转写文本、确认剪除范围，再生成修复版本。

- 同步剪除选定片段，适度调整语速、长停顿和音量，提供可选降噪。
- 支持轻微姿态平滑和语调示范等实验功能。
- 将补充意见整理成可确认的调整清单，提供前后对比及视频、音频和处理报告导出。

系统保留原始素材，并使用同一份时间映射同步处理音频和视频。自动调速和停顿压缩需要足够的识别依据；依据不足时会保留原速或停顿。修改转写文本只是在纠正识别结果，不会替换原声。姿态平滑只处理小幅偏移，不能生成新的肢体动作。

### 可选云端短句修复

工作台提供实验性的短句配音与口型修复：选取 2–12 秒片段，输入修改后的句子，试听配音，确认后生成口型并拼回原片。该功能需要配置云端账户、授权音色和费用信息；真实服务的完整流程与生成质量仍需进一步验证。

基础排练和本地修复不需要云端密钥。默认情况下，排练由浏览器采集音视频，英文字幕在本机 Python 服务识别，身体和面部在浏览器分析；录后素材交给独立的本机处理流程。可选的 Web Speech 字幕可能使用浏览器的在线服务；云端短句修复会在用户确认后发送相应文本、音频或视频片段。

## 技术实现

| 模块           | 主要技术                                                        | 用途                                                         |
| -------------- | --------------------------------------------------------------- | ------------------------------------------------------------ |
| 浏览器界面     | 原生 HTML、CSS、JavaScript ES Modules                           | 页面交互、媒体采集、提示与结果展示，无需前端构建步骤         |
| 本地服务       | Node.js                                                         | 提供页面、管理录后任务、调用 Python 处理器和云端服务         |
| 实时英文字幕   | sherpa-onnx 英文流式 Zipformer（CPU）                            | 常驻本机识别服务，逐块收音、字幕修订与语段结束确认           |
| 基础语音识别   | Whisper tiny multilingual Q8、Transformers.js、ONNX Runtime Web | 在浏览器中通过 WASM 生成转写文本                             |
| 姿态与面部动作 | MediaPipe Pose Landmarker Lite、Face Landmarker                 | 提取身体关键点及眉毛、嘴角等表情系数，为时序规则提供输入     |
| 可选增强识别   | faster-whisper small（CPU INT8）、Silero VAD                    | 为录后处理提供转写、词时间戳和语音活动区间，目前主要面向英文 |
| 本地媒体处理   | Python、NumPy、OpenCV、FFmpeg、Rubber Band                      | 分析和处理音视频、同步剪辑、调速、降噪及姿态平滑             |
| 云端短句修复   | ElevenLabs `eleven_multilingual_v2`、Sync `lipsync-2`           | 生成配音和口型同步片段                                       |

## 安装与运行

需要准备 Git、Node.js 20.12+（支持原生 `.env` 加载）、Python 3.11 或 3.12，以及 Chrome 或 Edge 浏览器。录后修复还需要 FFmpeg 和 FFprobe。以下命令以 **Windows PowerShell 和 conda** 为例。

### 1. 获取项目并创建环境

```powershell
git clone https://github.com/gr-peng/HumanAI.git
cd HumanAI
conda create -n humanAI python=3.11 -y
conda activate humanAI
python -m pip install -r requirements.txt
```

`humanAI` 是示例环境名，可以按需更换。`pip install` 会安装本地媒体处理和实时英文字幕所需的 Python 依赖。根目录的 `requirements.txt` 包含实时字幕依赖清单，统一保留其固定版本；模型文件在下一步单独下载。下面的命令都在仓库根目录执行。

### 2. 下载模型与浏览器推理库

```powershell
python stagecue/setup_models.py
```

安装器会联网下载资源到 `stagecue/models/` 和 `stagecue/vendor/`，并校验文件完整性。再次运行时会复用校验通过的文件。

在同一个 `humanAI` 环境下载实时英文字幕模型：

```powershell
python stagecue/rehearsal/asr/setup_models.py --engine zipformer
```

该命令同时准备 Zipformer 和英文大小写显示模型，资源单独保存在 `stagecue/models/rehearsal/`；已有文件会复用。大小写模型使用已有 sherpa-onnx 运行时，无需额外安装依赖。`small.en` 是评测用对照，可通过同一下载器的 `--engine small.en` 下载，不参与默认运行。默认 Zipformer 不要求 GPU。

### 3. 配置媒体工具

如果只使用实时排练，可以跳过这一步。录后修复需要包含 `libx264`、`aac` 编码器，以及 `rubberband`、`afftdn`、`arnndn` 滤镜的 FFmpeg 构建。

安装 FFmpeg 和 FFprobe 后，将其可执行文件所在目录加入 PATH，并检查所需功能：

```powershell
ffprobe -version
ffmpeg -hide_banner -filters | Select-String 'rubberband|afftdn|arnndn'
ffmpeg -hide_banner -encoders | Select-String 'libx264|aac'
```

不同 FFmpeg 构建包含的功能可能不同。如果检查结果缺少上述项目，需要换用包含相应功能的构建。也可以通过环境变量指定工具位置，下面的示例路径需要替换为实际安装路径：

```powershell
$env:STAGECUE_FFMPEG = 'C:\path\to\ffmpeg\bin\ffmpeg.exe'
$env:STAGECUE_FFPROBE = 'C:\path\to\ffmpeg\bin\ffprobe.exe'
```

### 4. 启动服务

可选的讲稿重点建议需要各成员自己的 DeepSeek API key。首次配置时，将根目录 [.env.example](.env.example) 复制为 `.env`，编辑其中的 `DEEPSEEK_API_KEY=`，在等号后填写密钥。已有 `.env` 时直接编辑，避免覆盖其他配置。不要只粘贴裸密钥。

`npm start` 和 `node stagecue/server.mjs` 都会用 Node 原生能力自动加载仓库根目录 `.env`，无需 dotenv 或 SDK；已有进程环境变量优先。配置更改后重启服务。密钥仅由后端读取，不返回浏览器，不进入报告；`.env` 及真实配置被 Git 忽略，`.env.example` 仅保留空值和说明，可随项目提交。

缺少或留空密钥时服务正常启动，重点建议区显示“未配置”，本机声音分析、字幕及录后功能继续工作。无效密钥、余额不足、限流、网络错误和20秒超时会显示具体可用状态，不自动重试或切换模型。输出截断、缺段或格式不完整时整批拒绝发布；不静默截取讲稿或删除后半篇。每页复用完整讲稿、模型和提示版本一致的有效建议；开始/结束排练和ASR修订不重新请求。换稿或移除会取消旧请求并隔离迟到结果；服务不可用时原稿仍可阅读。失败后可重新导入同一文件重试。

在已激活 Python 环境、已配置媒体工具的终端中运行：

```powershell
$env:STAGECUE_PYTHON = (Get-Command python).Source
node stagecue/server.mjs
```

`STAGECUE_PYTHON` 用来指定本地服务调用的 Python 解释器，确保处理器使用的是刚才安装依赖的环境。服务启动后，在浏览器中打开：

| 页面           | 地址                                                                             |
| -------------- | -------------------------------------------------------------------------------- |
| 实时排练       | [http://127.0.0.1:8793/](http://127.0.0.1:8793/)                                 |
| 录制与录后修复 | [http://127.0.0.1:8793/repair.html](http://127.0.0.1:8793/repair.html)           |
| 模型自检       | [http://127.0.0.1:8793/diagnostics.html](http://127.0.0.1:8793/diagnostics.html) |

首次使用可以先打开模型自检页。排练时按浏览器提示允许摄像头和麦克风访问；停止练习后会释放设备。结束使用时，在服务终端按 `Ctrl+C` 停止服务。

实时页面固定使用英文和本机英文流式字幕，保留服务加载、就绪及失败提示；不提供字幕引擎切换。计划时长仍可选择，倒计时、进度及时间提醒保持原有行为。临时文字会修订，下划线表示当前稳定前缀，语段结束后转为最终字幕。

字幕显示会恢复英文大小写，原始转写仍保留。视频内只显示最新两行，连续讲话时也会滚动更新；有可靠人脸位置时避开人脸，极端近景没有空位则移到紧邻画面下方。下方字幕记录始终保留全文。

讲稿可留空，或导入 UTF-8 TXT / DOCX（最多2 MB、15000个UTF-16字符）。文件在本机提取，DOCX使用已有Python标准库，无需新增依赖；正文和表格提取为只读文字，不保留格式、图片、页眉页脚或批注，修订采用插入文字并忽略删除文字。页面显示文件名、提取说明与完整预览；PDF/OCR暂不支持。需要修改时请编辑原文件后重新导入，失败不会覆盖旧稿。准备阶段或结束后可更换或“移除”，排练和识别收尾时锁定文件操作，但原稿浏览与重点卡片继续可用。

每轮开始时固定当前完整讲稿，统一进行词面差异核对，不判断语义等价。结束后准备新稿不会改变上一轮核对、反馈或导出中的原文与文件名。建议仍在生成时可以开始或结束练习；属于该轮讲稿的返回可继续更新其建议记录，换稿后的结果不会覆盖旧轮。报告保留所有建议，关闭卡片或滚出视口不会丢失数据，不含重点声音核对状态。

讲稿比较处理插词、漏词、替换及重新定位，位置不唯一或证据不足时明确显示暂无法定位。稳定前缀有足够前后匹配文字时即可生成讲稿差异候选；重复和犹豫候选直接使用已稳定文字，不再等待整句定稿。识别修订会重新计算，回撤后旧标记移除，定稿后只保留一份最终候选。尚未稳定的尾部不参与判断；讲稿差异处在前缀边缘、缺少上下文时仍需等待后续稳定词或定稿。差异可能来自改述或识别错误，不等于发音或表达错误，也不会用讲稿补写字幕或计入语速。练后可展开“讲稿与实际转写核对”，查看原文、实际转写、可用词起点或片段时间，并可选将具体候选标为有意表达、识别错误或确认口误。这些反馈只记录该片段，不屏蔽后续新问题。

导出的练习记录另含本轮完整讲稿原文、UTF-16文字位置及最新识别修订的对齐关联。只有词起点时词尾保持未知，缺少时间不补造。短句、严重漏识别、大幅改述和重复段落仍可能无法定位；系统不进行语义或发音评估。

“查看检测结果”只展示各项名称、当前状态和必要的简短原因，区分未开启、数据不足、检测失败与未触发提醒。可单独打开关键点显示；详细测量和错误仍保留在诊断导出中，暂停或延后提醒不会停止观测。

实时语速使用稳定英文单词的音频时间，显示已确认音频区间内的8秒统计和30秒趋势，单位为词/分钟，均包含区间内的停顿；连续讲话不必等到整句结束。窗口不把尚未确认的尾部作为零词，页面同时显示数据落后时间。8秒统计约需先积累5秒已确认音频。局部偏快提醒独立观察近期2–4秒的稳定词及末尾节奏，详情说明实际片段与语速，可能先于8秒平均发生变化。正常分批到达的稳定词之间会保留仍有效的偏快判断，页面继续注明依据年龄；新证据恢复正常或依据过期会撤下。长停顿后的慢速提醒仍等待足够新讲话依据。缺少词时间、识别积压、证据过期或数据缺口时暂停相应判断并说明原因。

首次偏快提醒还会检查用于确认的新增词区间，避免仅凭前一句的快词延续判断。偏慢提醒需要至少2秒的新增稳定词区间继续偏慢，较新的局部节奏恢复正常或加快时撤下。识别漏词或词时间误差仍可能造成迟到、漏报或误报；首次提醒也会包含等待稳定识别的时间。

步骤4当前作为阶段版本保留，尚未达到全部验收目标：语速估计仍有偏差，部分慢讲会漏报，偏快提醒仍可能在快段结束后才出现，后续需继续验证和优化。

计词时，撇号词（`don't`）、整体缩写（`AIAA`、`U.S.`）和数字（`1,000.5`）各算一个，连字符分词（`well-known` 算两个），重复及 `um/uh` 均保留。数字按转写写法计数，不推测其读法。这是基于识别的估计，稳定不代表识别正确；结束后的均值、趋势和 `stagecue-session-v4` 导出沿用同一计词规则。整轮均值使用完整音频时长，实时指标保留各自统计区间、数据年龄和偏快判断依据，不用最终字幕回写历史值。录后计词与调速规则独立保持原样。

也可以用 `npm start` 启动，或在 Windows 终端运行 `stagecue/start-stagecue.cmd`。这些命令不要求安装 npm 开发依赖，也不会自动激活 Python 环境。如果端口被占用，可在启动前设置 `$env:STAGECUE_PORT = '8794'`，然后访问相应端口。

### 可选：增强录后语音识别

在已激活的 Python 环境中执行：

```powershell
python stagecue/setup_local_speech.py
```

安装器会下载额外的识别依赖和模型，并记录使用的 Python 解释器。安装完成后重新启动服务，再导入或录制素材。增强识别使用 faster-whisper 和 Silero VAD；未安装时，录制工作台使用浏览器 Whisper，并在缺少可靠依据时保守处理调速和停顿。

云端账户配置、修复操作和数据处理方式见[录制使用说明](docs/recording.md)。

## 目录与职责

```text
HumanAI/
├── README.md
├── package.json / package-lock.json    开发依赖、格式化和测试命令
├── requirements.txt                   Python 依赖（媒体处理与实时字幕）
├── requirements-dev.txt               Python 格式化工具
├── .prettierrc.json / .gitattributes   格式和换行约定
├── tools/
│   ├── test.mjs                       按业务分组运行 JavaScript 测试
│   ├── browser-smoke.mjs              两页加载、真实模型自检、模拟设备交互
│   └── recording-smoke.mjs            录制页实际导入、分析、生成与清理验证
├── docs/
│   ├── contracts.md                   字幕、词时间戳、姿态、请求/报告及时间基准
│   └── recording.md                   录制/修复操作和数据边界说明
└── stagecue/
    ├── server.mjs                     单个 HTTP 服务入口与路由组合
    ├── start-stagecue.cmd             Windows 启动脚本
    ├── server/
    │   ├── paths.mjs                  Node 根目录、存储和处理器路径
    │   └── static.mjs                 公开文件白名单与页面、资源 URL 映射
    ├── rehearsal/                     实时排练模块
    │   ├── index.html                 实时排练页面
    │   ├── app.mjs                    事件绑定、设备生命周期与业务调度
    │   ├── session.mjs                本轮状态、计时、重置与复盘导出
    │   ├── view.mjs / transcript.mjs   指标、叠加提示、字幕标记等 DOM/Canvas 渲染
    │   ├── sensors.mjs                实时音频分段/队列、Pose 采集与取消
    │   ├── browser-speech.mjs         可选 Web Speech 字幕生命周期
    │   ├── face-input.mjs             面部关键点与表情系数采集
    │   ├── expression.mjs             可靠画面中的表情变化与证据质量
    │   ├── tracking.mjs / cues.mjs    语速/姿态跟踪、提醒策略
    │   ├── coaching.mjs               实时声学、歪头、讲稿辅助
    │   └── styles.css / experience.css 实时页面专属样式
    ├── recording/                     录制与录后修复模块
    │   ├── contracts.mjs              修复请求、能力说明及生成请求构造
    │   ├── editing.mjs                补充意见解析、时间定位与剪除候选
    │   ├── browser/
    │   │   ├── index.html / app.mjs   录制页面与初始化入口
    │   │   ├── session.mjs            录制、导入、批量分析、确认、取消及修复调度
    │   │   ├── view.mjs               页面渲染与用户输入读取
    │   │   ├── api.mjs / cloud-ui.mjs 请求封装与云端操作界面
    │   │   └── styles.css / experience.css 录制页面专属样式
    │   ├── server/
    │   │   ├── api.mjs                录后 API、鉴权、上传与媒体下载
    │   │   ├── jobs.mjs               任务缓存、互斥、进程、取消和清理
    │   │   └── cloud.mjs              云端配置、确认、预算与提供方调用
    │   └── processors/
    │       ├── repair.py / cloud.py   本地修复、云端返回片段的本地拼接
    │       ├── speech.py              可选 Python 增强识别
    │       ├── media.py               FFmpeg/FFprobe、WAV、取消等共用媒体工具
    │       └── paths.py               Python 处理器的文件定位
    ├── shared/                        两条功能线共用的代码与样式
    │   ├── math.mjs / audio.mjs       基础统计、重采样
    │   ├── text.mjs                   计数、分词、疑似重复/重说规则
    │   ├── runtime/
    │   │   ├── assets.mjs / models.mjs 浏览器资源 URL 与模型加载
    │   │   └── speech-worker.mjs / audio-worklet.mjs 共享识别和音频采集代码
    │   └── styles/                    公共布局、控件及导航样式
    ├── diagnostics/                   跨模块自检页面
    ├── tools/                         模型与可选识别组件的安装逻辑
    ├── legacy/                        模块导出与样式的兼容入口
    ├── *_processor.py / local_speech.py Python 处理器的调用入口
    ├── setup_models.py / setup_local_speech.py 安装命令入口
    ├── asset-manifest.json            下载源、资源路径和 SHA-256
    ├── models/ / vendor/              模型与推理库；安装生成、不提交
    ├── fixtures/                      公开演示素材与署名
    ├── .local-media/                  本机私有任务数据；不提交、不作静态目录
    └── tests/
        ├── rehearsal/                 实时规则、会话、设备和增量字幕测试
        ├── recording/                 录后 JS、Python 单元与真实媒体处理测试
        ├── shared/                    公共计数、音频和文本测试
        ├── integration/               HTTP/API、资源图、公开边界和依赖方向
        ├── *.test.mjs / *_test.py     测试命令兼容入口
        └── output/                    可再生成的验证素材和报告；不提交
```

实时排练和录后修复各自管理业务状态，均使用 `shared/` 中的公共工具。两条功能线不互相导入，共享模块也不依赖具体业务，因此可以分别开发和测试。Python 处理器通过 `media.py` 复用媒体读取、子进程执行和取消操作等工具。

模型资源和识别 worker 的代码由两边共用，但每次练习或录后分析分别创建、管理和释放自己的实例。实时音频需要持续接收和处理增量结果，由 `rehearsal/sensors.mjs` 调度；录后分析面对完整素材，由 `recording/browser/session.mjs` 调度。

浏览器可访问的源码由 `stagecue/server/static.mjs` 中的白名单控制。服务端代码、Python 处理器、配置和测试文件不会作为静态资源公开。录制素材及生成结果保存在 `.local-media/`，通过受限的媒体 API 访问；模型、临时媒体和测试产物均不提交到 Git。

## 多人协作约定

以下路径均相对于仓库根目录。

| 负责内容                       | 代码位置                                                                                     | 对应测试                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 实时排练界面、检测、提醒和复盘 | `stagecue/rehearsal/`                                                                        | `stagecue/tests/rehearsal/`                        |
| 录制、剪辑、补充意见和云端修复 | `stagecue/recording/`                                                                        | `stagecue/tests/recording/`，以及相关集成测试      |
| 公共文本、音频、模型接口和样式 | `stagecue/shared/`                                                                           | `stagecue/tests/shared/`，以及两条功能线的相关测试 |
| 服务入口、资源路径和安装       | `stagecue/server.mjs`、`stagecue/server/`、`stagecue/tools/`、`stagecue/asset-manifest.json` | `stagecue/tests/integration/` 和浏览器自检         |

新增功能放在对应业务目录中，公共代码的修改由两位负责人共同检查。新增浏览器模块时，需要同时更新静态文件白名单。一次提交尽量解决一个明确问题，便于审阅和定位错误。

共享数据格式见[接口说明](docs/contracts.md)，其中定义了字幕、词时间戳、姿态点、修复请求和报告的字段及时间单位。修改这些格式时，应一起检查发送方、接收方和对应测试。模型的调用方负责取消任务、忽略过期结果和释放资源，避免影响下一轮练习或分析。

## 测试与格式检查

在配置好项目环境后，安装开发工具：

```powershell
npm ci
python -m pip install -r requirements-dev.txt
```

JavaScript、HTML、CSS、JSON 和 Markdown 使用 Prettier，Python 使用 Black。可以在提交前检查格式：

```powershell
npm run format:check
python -m black --check --workers 1 stagecue
```

完整测试需要已安装模型、Python 依赖和具备所需功能的 FFmpeg。下面的媒体测试暂时跳过可选的 Python 增强识别，便于在统一条件下检查处理结果；浏览器 Whisper 不受这个设置影响。

```powershell
$env:STAGECUE_PYTHON = (Get-Command python).Source
$env:STAGECUE_SKIP_ASR = '1'
npm test
python stagecue/tests/recording/repair_test.py
python stagecue/tests/recording/repair_format_test.py
python stagecue/tests/recording/denoise_test.py
python stagecue/tests/recording/cloud_processor_test.py
python stagecue/tests/recording/processor_paths_test.py
Remove-Item Env:STAGECUE_SKIP_ASR
```

开发某一模块时，可以单独运行 `npm test -- rehearsal` 或 `npm test -- recording`；`npm test` 会运行共享、实时、录后和集成四组 JavaScript 测试。Python 测试使用上面的命令分别运行，其中 `repair_test.py` 还会执行实际媒体处理流程。

浏览器测试使用 Playwright 检查页面、模型加载和主要操作流程，摄像头与麦克风使用模拟设备。先安装测试浏览器，再运行：

```powershell
npx playwright install chromium
npm run test:browser
# 实时排练链路回归（可控字幕，不运行识别模型）
npm run test:rehearsal
# 录制页端到端验证（需要相同 Python/FFmpeg 环境）
$env:STAGECUE_SKIP_ASR = '1'
node tools/recording-smoke.mjs
Remove-Item Env:STAGECUE_SKIP_ASR
```

如果希望使用已经安装的 Chrome 或 Edge，可以通过 `STAGECUE_BROWSER` 指定其可执行文件路径。测试报告和生成素材默认保存在 `stagecue/tests/output/`。

`test:rehearsal` 通过真实页面验证有效字幕、语速渲染、多类型提示、结束复盘及 JSON 导出，也覆盖结果延迟时的提示和设备释放。用例在字幕、讲话活动或视觉模型边界提供可控输入，使用模拟设备，不访问私人摄像头/麦克风或在线语音服务。该回归也包含在完整的 `test:browser` 中；它验证程序行为，不用于衡量识别准确率。

自动化测试主要检查数据处理、任务生命周期、资源访问和音画同步。识别准确率、反馈是否有帮助，以及音质、姿态和口型是否自然，还需要结合真实演讲素材与用户试用评价。

## 后续方向

- 提高姿态、歪头和面部提示的稳定性，提供更直观的检测结果与反馈依据。
- 结合演讲内容和用户目标，探索语义重音、表达意图、手势和视觉注意力分析。
- 完善练习复盘与个性化建议，通过用户研究评估误报、打扰程度和建议接受度。
- 继续评估云端短句修复的音色一致性、句间衔接和口型自然度。
