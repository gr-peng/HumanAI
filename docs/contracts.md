# StageCue 跨模块数据合同

本文记录结构重构后**已经存在的接口和语义**，不是新接口设计。字段以代码为准；文中列出的可选字段不能当作每条消息必有的字段。修改共享模块时，两条业务线都需要检查。

## 模块与生命周期归属

| 所有者                                                   | 负责内容                                               | 不负责内容                           |
| -------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------ |
| `shared/runtime`                                         | 模型资源 URL、模型创建、识别 worker、音频采集 worklet  | 实时分段排队、录后批量任务、业务提醒 |
| `shared/text.mjs`、`shared/audio.mjs`、`shared/math.mjs` | 纯文本候选、音频基础计算、数学工具                     | DOM、会话、Node 任务、Python 处理器  |
| `rehearsal`                                              | 会话计时、实时增量/最终结果调度、设备释放、提醒和复盘  | 录制任务、录后剪辑、付费生成         |
| `recording/browser`                                      | 录制、完整素材分析、用户确认、批量 worker/模型生命周期 | 本地处理进程、服务器任务互斥         |
| `recording/server`                                       | 上传、任务缓存、全局互斥、处理进程、云端确认与预算     | 实时排练会话                         |
| `recording/processors`                                   | 音视频分析、源/输出时间映射、媒体处理和报告            | 浏览器显示、云端凭据或远程推理请求   |

共享 worker 是**相同代码的独立实例**。实时排练与录后分析各自创建和销毁 worker；不共享可变会话、推理队列或同一个模型实例。模型权重和推理库只有一份。

## 时间与位置单位

| 值                                                                                | 单位与基准                                                         |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 实时 `segment.start/end`、`cues[].time`、`metrics[].time`                         | 本轮会话的秒数；会话从第一个设备就绪时建立计时，麦克风可能稍后开始 |
| `startedAt`、`revision.createdAt`                                                 | ISO 日期时间字符串；用于记录，不代替音频/视频时间轴                |
| `performance.now()`、Face 状态的 `at`、MediaPipe `detectForVideo` 的时间参数      | 毫秒；浏览器单调时钟或调用方生成的单调帧时间，不是 Unix 时间       |
| `inferenceMs`                                                                     | 单次模型调用耗时，毫秒；不是从说话到字幕出现的端到端延迟           |
| worker `chunks[].timestamp`                                                       | 相对**本次传入音频开头**的秒数                                     |
| 录后 `spans[].start/end`、`words[].timestamp`、`poses[].time`、`cuts[].start/end` | 标准化 `original.mp4` 的源时间，秒                                 |
| `timeMap[].outputStart/outputEnd`                                                 | 修复结果的输出时间，秒                                             |
| `timeMap[].outputSamples`                                                         | 48,000 Hz 音频的采样点数量，不是毫秒或视频帧数                     |
| 文本候选 `start/end`、token `start/end`                                           | JavaScript 字符串索引，即 UTF-16 code unit 偏移；不是时间戳        |
| `durationDifferenceMs`、云端 `audioBoundaryFadeMs/videoBoundaryQuantizationMs`    | 毫秒，不能与上述秒字段直接相加                                     |

实时 Pose 的推理时间戳使用 `performance.now()`；录后 Pose 使用 `Math.round(t * 1000) + 1`。后者只用于满足模型视频接口的单调时间要求，保存的 `poses[].time` 仍是原片秒数 `t`。

## 实时诊断观测与独立导出

`rehearsal/sensors.mjs` 的 PoseInput、AudioInput，以及 `face-input.mjs` 的 FaceInput 接受可选 `onObservation` 回调。既有回调和共享 worker 消息协议不变。观测包含 `kind`（pose / face / audio / asr）、`status`、`at`、可选 `inferenceMs` 与 `measurements`；视觉观测还包含最新原始归一化关键点。关键点只在本轮内存中供显示使用，不写入诊断历史。

视觉 `at` 是推理开始时的浏览器单调毫秒，音频观测 `at` 是回调时刻；ASR 的 `measurements.resultAt` 是最近一次结果到达的单调毫秒。队列状态更新不能重置 ASR 结果年龄。在线字幕无法取得模型推理耗时，保留 null。模型可见度、微笑系数、处理成功及数据覆盖率均不能解释为识别准确率。

`diagnostics.mjs` 将观测、现有规则和实际显示状态组合为模块快照。历史每秒采样一次并追加状态变化，最多 3,600 条，超出部分记入 `droppedSamples`。`history[].time`、模块的 `inputTimeSeconds` 及 `measurements.resultTimeSeconds` 使用本轮会话秒数；`resultAgeMs` 和 `inferenceMs` 使用毫秒。视觉结果年龄超过一秒时清除诊断轮廓并标记过期。

“导出诊断记录”使用独立的 `stagecue-diagnostics-v1`，包含 `startedAt`、`durationSeconds`、`settings`、`timebase`、`history`、`failures`、`droppedSamples` 和 `limitations`。`failures` 保存最近 100 条 `{time, kind, message}`，在错误发生时立即记录，避免启动失败或自动结束的设备清理抹去故障原因。导出不含音视频、关键点坐标或字幕正文。原有 `stagecue-session-v2` 练习报告的字段保持不变。重新开始一轮会清空诊断、视觉缓存和声音活动状态；暂停或延后提醒不会暂停观测。

## 实时当前提示与提醒历史

`rehearsal/cues.mjs` 的私有策略入口为 `CuePolicy.update(input)`：返回本次新增的历史事件数组，`policy.active` 保存当前有效提示，`policy.decisions` 供诊断解释。应用、自检和规则基线工具使用同一入口。每个 `type` 至多一条，不同类型可并存；`pace` 的 fast/slow、`posture` 的 sway/lean 互斥。`smile` 是可选嘴角动作建议，不是情绪分类。

普通候选稳定约 2 秒即可显示，不等待讲话停顿；head/smile 已在各自分析中完成持续性判断，不再追加等待。语速方向只能在正在讲话时建立，短暂停顿最多保留该方向 3 秒，恢复目标范围、失效或过期即撤下。Face 的低微笑计时约 2 秒，缺少脸点或观测中断超过一秒后重新计时。

画面、详情卡与诊断读取当前提示，暂停、延后和关闭目标统一生效。持续问题只产生一次历史事件；重复间隔限制同一建议的新历史记录，不隐藏有效的持续提示，也不阻塞其他类型。计时提示每轮一次，显示 8 秒。`stagecue-session-v2` 的结构和秒数基准不变，`cues` 是去重后的已展示提醒记录，不是当前提示清单或逐帧展示次数；当前状态沿用独立诊断导出。暂停提示不关闭关键点检测，语速的脸旁定位也不要求开启微笑目标。

## 实时英文流式识别

实时页面默认使用本机英文流式字幕；语言固定为 `english`。录后语言范围及共享 worker 的多语言请求不变。浏览器本地 Whisper tiny 和明确同意后的在线识别是用户主动选择的备用；服务失败不自动切换引擎。

`rehearsal/server/speech.mjs` 持有独立常驻 Python 进程，模型加载和预热后才报告就绪；进程使用 `STAGECUE_PYTHON`，未设置时使用启动环境的 `python`。Python 服务及识别实现位于 `rehearsal/asr/`，模型位于 `models/rehearsal/`，不使用录后任务锁、配置或模型目录。公共服务关闭时回收子进程。

| 方法 | URL | 数据及语义 |
| --- | --- | --- |
| GET | `/api/rehearsal/speech/status` | `state: loading/ready/error`、`message`、`engine`、独立的 `token`；资源文件存在不等于模型已就绪 |
| POST | `/api/rehearsal/speech/start` | `{sessionId, audioOrigin}`；UUID 标识本轮，`audioOrigin` 为麦克风开始时的会话秒数 |
| POST | `/api/rehearsal/speech/audio` | `{sessionId, startSample, audio}`；`audio` 为 base64 的单声道 16 kHz Float32 little-endian PCM，`startSample` 是从本轮音频起点算起的整数采样位置 |
| POST | `/api/rehearsal/speech/finish` | `{sessionId}`；排空剩余模型上下文、返回最终结果并释放流 |
| POST | `/api/rehearsal/speech/cancel` | `{sessionId}`；立即隔离迟到结果，释放本轮流，不销毁常驻模型 |

修改请求校验同源 Origin 和 `x-stagecue-speech-token`。浏览器约每 0.2 秒顺序发送，单次接口最多接收一秒音频、JSON 上限 256 KiB；会话最多四个。服务限制未决请求和同会话并发。页面离开、闲置、取消、推理失败或采样缺口均结束对应流，不自动恢复。Python stdout 仅为逐行 JSON，日志使用 stderr。

音频连续重采样，静音也保留其采样位置，不压缩时间轴。浏览器积压超过三秒时停止该轮识别、显示失败并暂停字幕相关语速判断；已有最终片段可供复盘，缺失部分不作为有效静音。停止先释放设备，再最多等待二十秒整理结果。服务 finish 为模型上下文补充的静音不增加真实音频结束时间。

响应为 `{sessionId, events}`。每个事件是当前语段的完整快照：

```js
{
  sessionId, resultId, revision,
  state: 'partial' | 'stable' | 'final',
  start, end, audioEnd, text, displayText, stableText, words,
  inferenceMs, timingSource
}
```

- `resultId` 在同一语段内保持不变，`revision` 递增；消费者替换旧快照，不追加每次修订。拒绝旧会话、重复或更低版本、已结束语段的迟到更新。
- `text/stableText/words` 保留识别原文。新增可选 `displayText` 仅改变ASCII字母大小写，与text等长且逐字符忽略大小写相同；不插标点、不增删词、不改变UTF-16偏移。旧结果缺此字段时显示text。Zipformer用同一sherpa运行时的英语大小写模型预测，正常更新只重算有界尾部窗口；大小写不是识别准确性的保证。页面保留I和已知项目名，并可采用现有讲稿中的内部混合大小写拼写，导出保留原text及最终显示的displayText。
- 稳定显示以前缀的原始字符长度切分displayText。视频内层最多两行并贴尾，resize同样更新；下方记录和导出不裁剪全文。字幕复用已有面部坐标投影，在底部/顶部避让，极端近景无空位时移到画面下方；未知或过期面部位置不视为已验证无碰撞。这些显示策略不触发ASR结束或额外提交语速片段。
- 若大小写推理失败或改变了原文字母，本轮停止该显示处理并保留原文，事件附带`displayWarning`，页面明确提示。原始识别流继续，不把纯显示故障记作音频丢失；新一轮重新建立显示状态。真正的音频/识别错误仍按原失败流程处理。
- `start/end/audioEnd` 均为会话秒数；`audioEnd` 是已收到的真实音频末尾。Zipformer endpoint 使用已消费的模型边界，保留尚未解码的音频，不把 HTTP 到达时刻当作词时间。
- Zipformer 依靠自然停顿结束语段，不在连续讲话第 20 秒强制重置；无条件上限与页面的 30 分钟整轮上限一致，避免把单词的子词切到两个语段。连续无足够停顿时，稳定字幕继续更新，旧语速统计仍等待最终片段；此限制留给后续语速步骤处理。
- `partial` 用于尽早显示；`stable` 表示应用在连续输出中发现相同单词前缀（暂留最后一个词以容纳后续子词）；`final` 表示当前语段收束。稳定前缀仍可能修订，既不是置信度也不是永久不可修改的正确答案。
- `words` 是合并后的英文词。Zipformer 仅提供 token 起点估计，词记录为 `{text, start, end: null, timingSource: 'zipformer-token-start'}`；无可用起点时 `start` 也是 null。small.en 对照使用 `whisper-word-estimate` 起止时间。两者均非人工声学真值。
- 浏览器适配器的 `valid: true` 仅表示处理成功。字幕内容仍须用户核对。旧 `PaceTracker` 只接受一次提交的非重叠最终片段；稳定词驱动的语速重做属于后续步骤。

## 共享语音 worker

实现：[speech-worker.mjs](../stagecue/shared/runtime/speech-worker.mjs)。调用路径从 [assets.mjs](../stagecue/shared/runtime/assets.mjs) 读取。

### 请求和返回

| 方向            | 消息                                                    | 语义                                                                                                                                                  |
| --------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主线程 → worker | `{type: 'init', id}`                                    | 初始化当前 worker 内的模型；已加载时复用                                                                                                              |
| 主线程 → worker | `{type: 'transcribe', id, audio, language, timestamps}` | `audio` 是单声道 16 kHz `Float32Array` 的 `ArrayBuffer`；`language` 通常为 `english`/`chinese`，省略时使用 `english`；`timestamps` 为真时请求词时间戳 |
| worker → 主线程 | `{type: 'progress', id, progress, status}`              | 模型加载进度；进度字段来自推理库，不保证每次都有数值                                                                                                  |
| worker → 主线程 | `{type: 'ready', id}`                                   | 初始化完成                                                                                                                                            |
| worker → 主线程 | `{type: 'result', id, text, chunks, inferenceMs}`       | `text` 已去除首尾空白；`chunks` 缺失时转成空数组                                                                                                      |
| worker → 主线程 | `{type: 'error', id, error}`                            | 当前请求失败，`error` 为文字说明                                                                                                                      |

`id` 由调用者生成并由 worker 原样带回，调用者只接收匹配请求的响应。请求没有 `sampleRate` 字段；重采样是调用方的责任。使用 `postMessage(message, [message.audio])` 转移音频缓冲区所有权后，发送者不能继续使用已 detached 的缓冲区。worker 在识别结束的 `finally` 中清零自己的音频视图。

当前协议没有 `cancel`、`revisionId`、`sessionId` 或 `partial` 类型的 worker 消息，也没有逐 token 流。取消由持有 worker 的调用者通过 `terminate()` 和自己的代次检查完成。每个调用者按顺序提交识别请求，不能假定该 worker 或它的请求包装支持并发转写。

### 实时结果

[rehearsal/sensors.mjs](../stagecue/rehearsal/sensors.mjs) 把 worker 结果补充为：

```js
{
  start, end, text, valid: true,
  inferenceMs,
  acoustics
}
```

`acoustics` 在最终音频任务中来自 `voiceStats`，包含 `voicedFrames`、`rangeSemitones`、`levelDb`；临时任务通常没有这一项。`valid: true` 表示片段被正常处理，**不是内容正确率或识别置信度**。

临时/最终语义由 `onPartial(segment)` 和 `onResult(segment)` 两条回调区分。内部待处理快照具有 `partial: true`，但回调的 `segment` 并没有自动带回这个字段。不要根据返回对象是否有 `partial` 判断结果类型。`onPartial(null)` 表示清除临时字幕。

其他已存在的情况：

- 静音：`{start, end, text: '', valid: true, silence: true, inferenceMs: 0}`。
- 排队落后而跳过的片段：`valid: false`、空 `text` 和 `reason`；不能把它当成有效静音。
- 在线字幕模式下的本地声学结果：`acousticOnly: true`，只用于声学指标，不再重复提交字幕。
- `PaceTracker.add` 只接受有效时间范围且不与已有片段重叠的最终片段，并增加 `units`。临时字幕不进入这个数组。
- [browser-speech.mjs](../stagecue/rehearsal/browser-speech.mjs) 的在线最终结果使用 `timingSource: 'browser-result-arrival'` 和 `inferenceMs: null`。这条路径的时间边界来自浏览器结果到达时刻，不能当作声学词对齐。

实时模块持有 `generation`，开始/取消后拒绝旧代次结果；`requestId` 用于对应单次 worker 消息。最终片段优先于可替换临时快照。结束练习先释放设备，再有限等待最终结果；取消会终止 worker、清理队列并清除临时字幕。重构共享 worker 时不得把这些会话策略移入共享层。

### 词时间戳与录后分配

基础 worker 的词结果使用 `{text, timestamp: [start, end]}`。时间戳来自模型，可能缺失或不完整，消费者必须检查有限数值，不能从字符数量推算精确剪除范围。

当前录后路径把**整份** `analysis.wav` 传入 worker，所以返回的秒数已经对应 `original.mp4` 的源时间，无需再次累加分段起点。将来如果改为逐段传入，调用者必须先把局部时间加上该音频在原片中的偏移，再交给候选剪除、分段和修复流程。

可选增强识别的 `speechRecognition.words` 还含 `probability`、`avgLogprob`、`noSpeechProb`；`utterances` 含段落 `start/end/text` 和后两项；`speechRanges` 为 `[start, end]` 秒区间。这里的 `language` 是 `en`/`zh` 等语言代码，与 UI 的 `english`/`chinese` 不同。录后仅在语言匹配时复用增强结果，否则回到浏览器识别。

录后将词中点分配给 `analysis.spans`；没有合适区间时只允许现有的近邻容差。`timedIssues` 输出的 `sourceStart/sourceEnd` 是源秒数，`start/end` 仍是文字偏移。只有边界可用且候选满足原有条件，才会提供剪除操作。

## 姿态与面部数据

实时模块直接接收 MediaPipe `result.landmarks[0]`，即 33 个关键点对象，读取 `x`、`y`、`visibility` 等属性。`x/y` 是未镜像的视频图像归一化坐标，页面镜像和 Canvas 坐标换算属于视图层。不要在数据层重复镜像。

录后请求使用紧凑格式：

```js
{
  time: t,
  points: landmarks.map(p => [p.x, p.y, p.visibility ?? 0])
}
```

`points` 应是 33×3 数组，第三项是 **visibility，不是 z 坐标**。Python 对形状、数值、可见度和时间范围做现有验证；不得直接把 MediaPipe 对象数组或 world landmarks 填入此字段。

实时派生的 `poseFeatures`/`PoseTracker` 数据是实时私有接口。`range` 按肩宽归一化，倾角为度；`upperOnly` 表示髋部不足。Face 回调的 `smile` 是两个嘴角系数的均值，`remind` 是规则结果，`at` 是 `performance.now()` 毫秒；它们不是情绪标签或录后姿态格式。

共享模型工厂只负责资源加载与实例创建。实例归调用者所有，由各自会话关闭；实时和录后传入的阈值、抽样频率、运行模式仍由各业务模块决定。

## 实时复盘 JSON：`stagecue-session-v2`

由 [rehearsal/session.mjs](../stagecue/rehearsal/session.mjs) 的 `sessionReport` 生成：

| 字段                                       | 内容                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------- |
| `schema`                                   | 固定为 `stagecue-session-v2`                                                  |
| `startedAt`、`durationSeconds`、`language` | 会话起始 ISO 时间、时长秒数、统计语言                                         |
| `settings`                                 | 带 `time` 的设置变更历史                                                      |
| `segments`                                 | `PaceTracker` 接受的最终片段，含统计用 `units`；不包含临时快照                |
| `captions`                                 | 新增字段：本机流式路径各 resultId 的最新快照，含单词与时间来源；失败后可能保留非 final 快照。旧报告无此字段、其他路径为空数组；不代替 `segments` 计数 |
| `cues`                                     | 已展示的提醒及 `time`、`feedback` 等现有字段                                  |
| `issues`                                   | 文本候选、文字偏移、片段级 `time/endTime`、用户反馈；片段时间不是精确词时间戳 |
| `metrics`                                  | 约每秒一次的 `time/rate/rateCoverage/pose`；不可用指标保留为 `null`           |
| `limitations`                              | 当前四条能力限制说明                                                          |

`metrics[].pose` 当前仅为 `{range, sway, upperOnly}` 或 `null`。报告没有原始音视频、面部网格、长期用户档案或 LLM 总结。用户对候选/提醒的反馈只被记录，不在后台训练模型。

## 本地修复请求与分析

接口创建者为 [recording/contracts.mjs](../stagecue/recording/contracts.mjs) 的 `buildRepairRequest`。原有请求不变：

```js
{
  schema: 'stagecue-edit-v2',
  options,
  segments,
  poses,
  cuts,
  revision: {
    instructions,
    unhandled: pending,
    provider: 'local-dsp',
    createdAt: new Date().toISOString()
  }
}
```

- `options`：`language`、`targetRate`、`pace`、`pauses`、`level`、`denoise`、`tone`、`motion`。`targetRate` 按语言使用词/分或字/分，范围保持 50–400。
- `segments`：当前 UI 生成 `{id, text, include}`，`id` 对应 `analysis.spans[].id`，不是数组外的时间索引。后端还识别可选 `transcriptConfirmed`，但当前页面没有写入它的操作。
- `poses`：上一节定义的源时间姿态采样，最多 800 个；Node 同时限制 `segments` 最多 200 个。
- `cuts`：用户确认的 `{start, end, reason}` 源时间区间。Python 校验、合并重叠范围，并要求至少保留现有的最小时长。
- `revision`：记录已确认意见和未支持意见；`unhandled` 只记录，不代表已执行或已提交生成服务。

`analysis.json` 由 `prepare` 产生，不具有新增 schema 字段。主要内容为：

- `duration/width/height/fps`、`sourceAudioOffsetSeconds`、`audioSamples/audioSampleRate`、`channelSelection`。
- `spans`：`id/start/end/kind/pitch/pauseReliable/transcript/transcriptQuality`，`kind` 为 `speech` 或 `pause`。
- `silenceThreshold`、`speechRecognition`、`pauseMethod`、`pitchMethod`。增强识别不可用时 `speechRecognition` 为 `null`，能量停顿只是候选。

标准化 `original.mp4` 从视频起点计时，并保留源音频与视频的相对起始偏移；反相双声道的原有处理也保留。`analysis.wav` 是 16 kHz 单声道 PCM16，处理和输出 WAV 使用 48 kHz，视频使用 25 fps。正常预处理会限制输出宽度约为 960，不能把原始上传容器的绝对时间直接用作后续剪除时间。

## 本地报告与共用时间映射

[recording/processors/repair.py](../stagecue/recording/processors/repair.py) 写出 `schema: 'stagecue-repair-v2'` 的 `report.json`。主要字段包括时长、`timeMap`、`video`、姿态/语调实际应用情况、`options/cuts/revision`、降噪/音量记录、分析方式和限制说明。

`timeMap` 为按输出顺序排列的保留区间。每项保留源 span 字段，并增加 `text/measuredRate/tempo/paceEligible/paceSkippedReason/outputStart/outputEnd/outputSamples/tone`；发生剪除时还可能出现 `transcriptScope`。剪除后的文字仍可来自完整分析段，不能据此声称它是重新对齐后的成片字幕。

对某个输出时间 `t`，对应源时间按同一段线性映射计算：

```text
source = start + (t - outputStart) * (end - start) / (outputEnd - outputStart)
```

声音和视频必须使用同一映射。`tempo > 1` 表示缩短该段，`tempo < 1` 表示延长；输出区间连续，源区间可能因剪除而跳跃。`outputSamples` 按 48 kHz 整数采样量化，视频帧按 25 fps 量化，因此实际封装时长与计划时长不能假定完全相等。

`durationDifferenceMs` 是最终音视频流时长差；现有检查超过 80 ms 就停止交付。它不衡量自然口型。`generatedWords` 和 `generatedGestures` 在本地报告中均为 `false`；编辑转写文字只改分析，不会替换原录音中的词。

## 云端短句与确认边界

云端工作流使用原始标准化 `original.mp4`，不是本地修复的 `result.mp4`。`start/end` 是原片秒数，选段范围保持 2–12 秒，新台词长度保持 1–350 字符。

`POST .../cloud/preview` 的输入为 `start/end/text/previousText/nextText`，并要求 `ownVoiceConfirmed === true`、`uploadAuthorized === true`。确认后保存的 `edit` 只包含时间、文字和前后文。服务器返回的当前云端任务带有 `actionId`、`estimate`、`state` 等字段。

`POST .../cloud/lipsync` 必须对应当前 `actionId`，并带 `audioApproved === true` 和 `uploadAuthorized === true`。只有已处于 `preview` 状态的当前配音才可提交口型生成。修改文本或选区需要重新生成预览，不能复用旧的试听确认。

`cloud-report.json` 使用 `stagecue-cloud-repair-v1`，记录 `edit/models/fit`、输出时长、`durationDifferenceMs`、边界混合、预算预留和服务商任务 ID 等。`localRepairsIncluded: false`；`timeMap` 当前是全片恒等映射。报告明确 `voiceIdentityVerified: false`、`humanReviewRequired: true`。工作台模型为 `eleven_multilingual_v2` 与 `lipsync-2`。

`generationRequest` 生成的 `stagecue-generation-request-v1` 只是保存未支持要求的文件：`status: 'awaiting-provider'`、`uploadAuthorized: false`。其中 preserve/output 字段是请求意图，不是已实现或已验收的生成保证；它不会自动触发云端调用。

## Node API、互斥和清理

保留的主要接口：

| 方法     | URL                                                 | 内容                                                                            |
| -------- | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| GET      | `/api/repair/config`                                | `token/maxBytes/maxSeconds/retentionHours/localDefault/optionalCloud/providers` |
| POST     | `/api/repair/jobs`                                  | 原始视频字节流，成功为 202 和任务状态；不是 multipart 表单                      |
| GET      | `/api/repair/jobs/:id`                              | 轮询任务状态                                                                    |
| POST     | `/api/repair/jobs/:id/render`                       | `stagecue-edit-v2` 请求                                                         |
| POST     | `/api/repair/jobs/:id/cancel`、`.../delete`         | 取消本地处理或删除本机副本                                                      |
| GET/HEAD | `/api/repair/files/:id/:filename`                   | 仅允许明确列出的媒体/报告文件，支持原有 byte range                              |
| GET      | `/api/repair/cloud/config`                          | 已配置状态、单价、预算预留；不回传密钥                                          |
| POST     | `/api/repair/cloud/credentials`                     | 设置或清除当前进程中的云端凭据/单价                                             |
| GET      | `/api/repair/jobs/:id/cloud/status`                 | 当前云端任务状态                                                                |
| POST     | `/api/repair/jobs/:id/cloud/preview`、`.../lipsync` | 两个分别确认的云端步骤                                                          |

主任务状态响应为 `id/state/progress/message/analysis/report/files`；尚未赋值的字段可能被 JSON 省略。`files` 在没有 analysis 时为 `null`，有 analysis 时提供 `original/audio/result/resultAudio/report` URL；提供结果 URL 不表示结果文件已经生成。

以下行为由 [api.mjs](../stagecue/recording/server/api.mjs)、[jobs.mjs](../stagecue/recording/server/jobs.mjs) 和 [cloud.mjs](../stagecue/recording/server/cloud.mjs) 共同维护：

- 修改请求同时校验页面 Origin 和进程生成的 `x-stagecue-token`。GET/HEAD 不使用此修改令牌规则；外层 HTTP 服务仍限制本机访问。
- 上传上限为 200 MiB，JSON 为 2 MiB，同时最多保留 4 个任务。上传、准备、渲染和云端阶段共享单个 `active` 互斥状态；不要给两个处理器各建一把独立锁。
- 任务状态使用服务器内存 Map；前端 `sessionStorage` 只保存任务 ID/名字。重启服务器不会自动恢复旧 Map。
- Python stdout 是逐行 JSON `{progress, message}`；stderr 供错误处理。不要在 stdout 混入非协议日志。
- 本地取消写入任务目录的 `cancel` 文件；公共媒体工具在运行前及等待子进程时检查，并在异常时 kill、回收子进程。浏览器的 `epoch` 则拒绝过期回调，不能替代服务端取消。
- 浏览器录后取消会中止 fetch、终止 worker、关闭模型、停止录制轨道；服务器处理已启动时另请求取消。实时设备释放仍由实时模块负责。
- 本地任务保留原有 15 分钟超时；闲置约 2 小时清理，定期及请求时检查。只删除 `.local-media` 中合法任务目录，不修改用户原始文件。
- 云端 `synthesizing/lipsyncing` 已提交时拒绝直接取消/删除；关闭页面不代表外部请求或费用已撤销。没有自动重试付费生成。
- `source.bin`、`request.json`、配置、预算记录和进程内部状态不属于公开媒体下载白名单。私有服务器代码、Python 处理器和安装脚本也不能加入静态资源白名单。

## 修改合同的协作规则

1. 两条业务线的内部状态可独立演进，但不能静默改变共享 worker 消息、时间基准、点数组含义或已有 schema 字段。
2. 改共享工具后同时运行两边相关测试；改路径时还要检查页面加载、worker 内部 import、WASM/模型 URL、Node 静态白名单、Python 子进程及安装入口。
3. 浏览器 URL 统一维护于 `shared/runtime/assets.mjs`，Node 文件路径维护于 `server/paths.mjs`，Python 处理器根目录维护于 `recording/processors/paths.py`。这些位置基于代码文件，不依赖启动 shell 的 cwd。
4. 旧页面 URL、API、根启动脚本和测试命令的兼容层只转发；新增业务代码写在 canonical 模块中，不再向兼容文件追加功能。
5. 新增可选字段应明确缺省语义；删除/重命名字段或更改单位时，必须同时修改生产者、所有消费者、测试及本文。不能只改 UI 或只改 Python。
