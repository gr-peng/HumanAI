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

实时页面的检测卡片只展示名称、当前状态和必要的一句原因。`detection-view.mjs` 从快照生成简短文案，输入缺失、过期或失败优先于“未触发提醒”；不显示原始测量、阈值、计数、队列或耗时。完整快照和错误仍供诊断导出，关键点开关及检测/提醒策略不变。

“导出诊断记录”使用独立的 `stagecue-diagnostics-v1`，包含 `startedAt`、`durationSeconds`、`settings`、`timebase`、`history`、`failures`、`droppedSamples` 和 `limitations`。`failures` 保存最近 100 条 `{time, kind, message}`，在错误发生时立即记录，避免启动失败或自动结束的设备清理抹去故障原因。导出不含音视频、关键点坐标或字幕正文。练习报告使用下述 `stagecue-session-v4`，与诊断导出独立。重新开始一轮会清空诊断、视觉缓存和声音活动状态；暂停或延后提醒不会暂停观测。

## 实时当前提示与提醒历史

`rehearsal/cues.mjs` 的私有策略入口为 `CuePolicy.update(input)`：返回本次新增的历史事件数组，`policy.active` 保存当前有效提示，`policy.decisions` 供诊断解释。应用、自检和规则基线工具使用同一入口。每个 `type` 至多一条，不同类型可并存；`pace` 的 fast/slow、`posture` 的 sway/lean 互斥。为保持既有开关与反馈接口，表情变化提醒继续使用 `smile` 类型，新事件带 `ruleVersion: 'expression-variation-visual-v3'`。它描述练习中可靠画面内近期表情变化较少，不是微笑要求或情绪分类；旧事件保留原文与原含义。

普通候选稳定约 2 秒即可显示，不等待讲话停顿；head/smile 已在各自分析中完成持续性判断，不再追加等待。偏快候选独立使用近期稳定词的局部语速，超过目标上限5词/分且末尾节奏仍偏快时进入，候选持续约0.75秒、有效稳定词数增加、稳定证据末端向前推进至少0.75秒，且当前原始RMS仍在发声时才首次显示；新稳定证据恢复到上限减5词/分或证据硬过期时退出。批次之间等待新词保留现有候选累计时间，已显示提醒也随有效旧证据保持，不因每次回调重置，不新增展示时长保底。偏慢候选使用8秒统计，低于目标下限5词/分且持续2秒、当前原始RMS仍在发声时才首次显示，恢复到下限加5词/分时退出；改变目标范围后按新阈值判断。语速方向只能在正在讲话时建立，静音不建立新候选，失效或过期即撤下。长停顿（至少3秒）后的偏快提醒只使用恢复后的新稳定词；偏慢仍等8秒窗口移出该停顿且累计至少3秒RMS活动，避免旧静音稀释成偏慢。RMS门控不是精确VAD。

表情分析只读取新的可靠Face观测，分别保留未开启、证据不足、可信变化和持续低变化状态。练习进行中且表情开关开启时，讲话、停顿、静音、轻声、声音依据不足或麦克风关闭均不影响表情累计、维持或撤下；无声本身不是低变化证据。浏览器重绘不累计新证据，低变化累计只取最近6秒的实际可比较区间。首次轻提示需至少3秒有效低变化证据、比较片段至少4秒；可靠画面后的约4–6秒首显是验证目标，不是准确率保证。持续显示另需至少1.5秒近期有效证据，最近低变化观测未超过1.8秒，不因首次门槛的小幅波动闪断；没有固定展示时长保底。

短眨眼和仍可靠的小点头冻结累计并短暂保留已支持提示，较长视觉空窗或失效则清空；讲话停顿不构成视觉空窗，期间仍比较真实表情并可触发、维持或撤下。短眨眼前后的可靠开眼帧可继续组成三帧中值，只有平滑准备的密度检查扣除已观察到的短眨眼时间；实际证据仍使用原始时间，闭眼期间不累计。缺失系数不填零。眉部独立比较，嘴角只在相近张嘴/噘嘴状态比较；嘴角不可比较不阻断眉部，也不视为嘴角稳定。撤下需同通道同方向变化至少三个新聚合观测、跨越至少0.6秒，或最近3秒同头位样本的稳健幅度已包含两侧各至少三次、跨越至少1.8秒的往返变化；单个峰值不作为恢复。眉部/嘴角幅度门槛仍分别为0.10/0.14，不由微笑均值触发。

此前仅供表情使用的短窗声音回调与PCM缓冲已移除。声音变化由下述独立的连续声学模块负责，不参与表情门控；语速和ASR继续按各自规则工作。

表情朝向检查不要求脸居中；鼻尖沿眼线的投影仍在两外眼角之间时允许清晰稳定侧偏，该比例不是角度。仍可用的头位改变只重建同朝向比较参考，不将跨头位系数位移当作表情变化。明显侧向、倾斜或俯仰受限时立即停止提醒，不计空窗，朝向受限不足1.8秒可保留近期累计，持续受限则清空；缺脸、系数缺失、帧过期及不足的视觉数据仍受保护。所有累计受上述6秒窗口约束，不能跨多次转头无限拼接旧证据。

实时摄像头先取得视频，再异步加载Pose。`PoseInput.active`表示视频流可用，不代表Pose模型已就绪；Pose加载/推理失败只清除姿态观测与模型，保留Face和预览可用的视频。摄像头拒绝、断开、取消或停止仍释放相应资源；Face失败独立处理。身体/头部卡片读取Pose观测，不能以摄像头已连接显示正常。

语速决策另含evidenceState，区分fresh、waiting-new-words、recovered、expired、unavailable；recovered只表示新证据未达偏快条件，不表示整体表现正常。常规status继续使用waiting/displayed/muted/snoozed/unmet/unavailable。诊断保存证据状态；终态解释不覆盖其他仍有效的慢速候选。

画面、详情卡与诊断读取当前提示，暂停、延后和关闭目标统一生效。持续问题只产生一次历史事件；页面内部 `settings.cooldown` 固定为3秒，无调节控件，只限制同一建议的新历史记录，不定时重记持续问题，不隐藏有效的持续提示，也不阻塞其他类型。进入、持续、撤下、暂停、延后与反馈规则不受该间隔影响。计时提示每轮一次，显示 8 秒。练习报告的 `cues` 仍是去重后的已展示提醒记录，时间仍为会话秒数，不是当前提示清单或逐帧展示次数；当前状态沿用独立诊断导出。暂停提示不关闭关键点检测，语速的脸旁定位也不要求开启表情提醒。

## 实时英文流式识别

实时页面固定使用本机英文流式字幕，`captionProvider='streaming'`、`language='english'`；不提供语言或字幕引擎选择，也不接入浏览器在线识别或本地Whisper备用。`AudioInput` 以 `transcribe:false` 采集音频并保留声学分析，PCM由 `LocalSpeech` 接入本机服务。服务加载、就绪和错误状态仍显示，失败不切换引擎。录后语言范围及共享 worker 的多语言请求不变。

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
  start, end, audioEnd, text, displayText, stableText, stableWordCount, words,
  inferenceMs, timingSource
}
```

- `resultId` 在同一语段内保持不变，`revision` 递增；消费者替换旧快照，不追加每次修订。拒绝旧会话、重复或更低版本、已结束语段的迟到更新。
- `text/stableText/words` 保留识别原文。新增可选 `displayText` 仅改变ASCII字母大小写，与text等长且逐字符忽略大小写相同；不插标点、不增删词、不改变UTF-16偏移。旧结果缺此字段时显示text。Zipformer用同一sherpa运行时的英语大小写模型预测，正常更新只重算有界尾部窗口；大小写不是识别准确性的保证。页面保留I和已知项目名，并可采用现有讲稿中的内部混合大小写拼写，导出保留原text及最终显示的displayText。
- 稳定显示以前缀的原始字符长度切分displayText。视频内层最多两行并贴尾，resize同样更新；下方记录和导出不裁剪全文。字幕复用已有面部坐标投影，在底部/顶部避让，极端近景无空位时移到画面下方；未知或过期面部位置不视为已验证无碰撞。这些显示策略不触发ASR结束或额外提交语速片段。
- 若大小写推理失败或改变了原文字母，本轮停止该显示处理并保留原文，事件附带`displayWarning`，页面明确提示。原始识别流继续，不把纯显示故障记作音频丢失；新一轮重新建立显示状态。真正的音频/识别错误仍按原失败流程处理。
- `start/end/audioEnd` 均为会话秒数；`audioEnd` 是已收到的真实音频末尾。Zipformer endpoint 使用已消费的模型边界，保留尚未解码的音频，不把 HTTP 到达时刻当作词时间。
- Zipformer 依靠自然停顿结束语段，不在连续讲话第 20 秒强制重置；无条件上限与页面的 30 分钟整轮上限一致，避免把单词的子词切到两个语段。连续无足够停顿时，稳定字幕和语速仍逐步更新。
- `partial` 用于尽早显示；`stable` 表示应用在连续输出中发现相同单词前缀（暂留最后一个词以容纳后续子词）；`final` 表示当前语段收束。稳定前缀仍可能修订，既不是置信度也不是永久不可修改的正确答案。
- `stableWordCount` 为 `words` 中稳定前缀的长度：partial为0、stable大于0、final为全部词数。`stableText` 必须与此前缀按空格连接的文字一致（忽略大小写）。每个结果修订整体替换旧稳定词贡献，包括回撤；final替换同一条，不额外累加。已知词时间必须有限、有序且在 `[start,audioEnd]` 内；合法null时间不影响字幕显示，但相关语速窗口暂停判断。
- `words` 是合并后的英文词。Zipformer 仅提供 token 起点估计，词记录为 `{text, start, end: null, timingSource: 'zipformer-token-start'}`；无可用起点时 `start` 也是 null。small.en 对照使用 `whisper-word-estimate` 起止时间。两者均非人工声学真值。
- 浏览器适配器的 `valid: true` 仅表示处理成功。字幕内容仍须用户核对。最终字幕归档与稳定词统计独立；字幕显示更新不改变原始单词或时间。

## 实时英文语速

`LocalSpeech.onProgress({audioOrigin,capturedEnd,processedEnd})` 使用会话秒数，分别给出麦克风起点、已采集音频末尾和服务已确认处理的音频末尾。feed及成功的audio/finish响应更新进度，即使没有新字幕也继续推进；取消代次拒绝旧进度。`processedEnd` 不承诺最后一个单词已稳定，不能当作精确词尾。`AudioInput.onLevel` 另带 `start/end/speechDetected`，为当前RMS块的采样时间和能量门控。

`PaceTracker.update(event, receivedAt)` 保存各resultId的最新稳定前缀，receivedAt是浏览器回调到达时的会话秒数，不是词音频时间；`progress` 推进时间；`activity` 控制停顿与恢复；`invalidate` 记录音频缺口并撤销受影响未final结果的计数。`add(segment)` 只做最终字幕归档，不再驱动语速。

当前窗口为8秒、趋势为30秒，按稳定词起点落在 `[windowStart,end)` 计数。边界比较使用1e-7秒的浮点容差（远小于16kHz的一个采样间隔），保持左闭右开，不补造词时间。窗末使用计词能够支持的音频边界：有可靠首个未稳定词起点时止于该起点（不计该词），否则止于最后稳定词起点（该锚点词不计入）；final可覆盖其真实音频结束位置。边界不超过已处理位置。起始不足全窗时从麦克风起点计算，分母包含区间内的静音和停顿，不是发声时长；尚待确认的尾部不作为零词区间。`age` 是当前/采集时间与统计窗末之差，`lag` 是音频处理积压，两者分开记录；页面明确显示结果落后时间，不能将旧区间当成此刻语速。

8秒和30秒数值至少需要5秒和3个稳定计数词；音频缺口、相关词时间未知、处理落后超过1.5秒时不判断，持续讲话但稳定词时间落后超过2.5秒，或超过2.5秒没有真实新增稳定词到达时也暂停；单纯修订词时间不能刷新当前/趋势统计的有效性。已知前后词时间可限定null词可能影响的范围，但不会为该词填造时间。`snapshot.fast` 在最近最多4秒稳定词的不同起点中，选择满足至少6个起点且跨度至少2秒的最短后缀，按首尾起点间的半开区间计词，末尾锚点不计入分子；`tailRate` 检查最后3个间隔，抑制已经恢复正常后的旧快均值。该局部判断独立于8秒统计的可靠性与恢复门槛。音频证据年龄age不超过1.5秒为fresh；1.5–3秒为waiting-new-words，仅保留已有偏快候选或显示，不新建候选或首次显示。两种状态均要求距最近新增稳定词到达的updateAge不超过1.5秒；音频年龄超过3秒或updateAge超过1.5秒为expired，缺口、无可靠时间或错误为unavailable，均清除旧候选。8秒/30秒统计保留自身质量门槛，不能用该批间保留规则伪造当前数值。`wordCount` 是恢复讲话后有效稳定词的总数，用于确认新增词；只有稳定词数超过该结果此前最大前缀且稳定末端推进时，才刷新新增词到达时间；重复回调、时间修订、回撤后恢复同一前缀及音频ACK都不能刷新。`canStart` 要求fresh证据与当前原始RMS发声状态，阻止应用层短时保持的voiceActive在实际静音时启动偏快提醒；已显示提醒的短停顿保持规则不变。它也是包含区间内停顿的估计，不是精确发声速度；稳定与数据完整均不代表ASR识别正确。

计词由实时私有 `countPaceWords` 定义：撇号词一个，整体缩写如AIAA/U.S.一个，带千分位和小数的数字一个，连字符分词，重复和um/uh保留。数字只按识别写法计数，不猜读法；子词token数量不直接计入。共享 `countUnits` 和录后计数/调速不变。缺少可靠逐词音频时间时保留字幕，但不提供该实时语速与整轮平均。

`snapshot.fast.onsets` 保存同一局部窗口已经聚合相同起点的 `{start,units}`，不包含词文本。偏快首次显示保留0.75秒墙钟、新增稳定词与音频推进要求，并直接检查从候选原证据末端起、新增词所覆盖的半开区间；若原锚点已移出局部窗口，使用窗口内首个后续起点。该区间至少0.75秒、按同一计词公式仍高于进入阈值才确认，右锚点的全部单位不计入。新片段不再偏快则取消待确认候选，不用可修订的累计词数相减推算语速。诊断和首次提醒可保存 `confirmation={start,end,duration,units,rate}`；`not-continued` 表示新片段不支持延续。

偏慢首次显示除原有2秒墙钟、当前RMS讲话和8秒窗口条件外，还需新增稳定词。以候选初始最后稳定词起点为锚点，按上述半开区间方法直接检查至少2秒的新增音频，语速仍低于目标下限-5才确认，并同样保存 `confirmation`；不是把候选建立的墙钟时间当音频起点，以免重复承担识别延迟。可靠近期语速或末段语速达到目标下限+5时，取消待确认或已显示的偏慢提示，诊断以 `direction-conflict` 解释旧窗口与较新节奏不一致；不把冲突解释为整体表现正常。不要求偏慢时必须有6个近期起点，避免较慢讲话因局部窗口不足永久失去提醒。已显示慢提醒仍保留原有短停顿规则。上述规则不改变当前、趋势或近期语速数值及识别模型。

`snapshot` 区分 `reliable`（是否有足够计时/计数依据）、`canCue`（是否允许提醒）、`reason`，并返回同口径趋势。静音不建立新提示；数据可用不表示ASR正确。`summary` 从麦克风起点到最后已采集音频计算含停顿平均，缺口或未处理尾音不能被删去后标为完整平均。

## 实时讲稿导入、对齐与修订

讲稿处理仅由 `rehearsal` 持有，不改变共享计词、识别器原文或录后接口。`POST /api/rehearsal/script/import?format=txt|docx` 接收最多2 MB原始文件字节，要求请求Origin与本机服务一致，返回 `{text,format,warnings}`。TXT必须为UTF-8；DOCX由已有Python标准库提取正文和表格，保留插入修订、排除删除修订，不解析图片/OCR、页眉页脚和批注。提取结果最多15000个UTF-16 code units；失败返回明确错误且前端保留旧讲稿。文件不落盘；取消请求或关闭服务会停止提取子进程。

本轮 `script` 保存开始时采用的 `{text,name,scope,tokens}`，统一比较完整讲稿，无编辑、模式或选段逻辑。name仅供本机显示/导出，不发送给LLM。scope={start:0,end:text.length}；不导出mode。原文位置以提取后的UTF-16正文为准，不是DOCX XML字节偏移。大小写、标点、直/弯撇号、带点缩写及明确的0–99英文数词可规范化，其他读法和语义等价不推断。每轮重建词位置；对齐结果不进入语速计词。导入成功显示文件名、提取警告和只读原稿；失败保留旧稿。练中禁止更换/移除，浏览仍可用。结束后换稿不改变上一轮的ScriptGuide、反馈或报告。

`scriptAlignments` 保存每个识别结果的最新 `{resultId,revision,state,status,transcriptText,scriptRange,matchRatio,matchedTokens,transcriptTokens,segmentAudio,issues,mappings}`。`status` 为 `aligned / ambiguous / unlocated / disabled`；`matchRatio` 是规范化词面的匹配比例，不是识别置信度或演讲准确率。`transcriptText` 始终为实际ASR原文，显示大小写独立。高版本修订替换旧映射及差异并重新计算受影响的位置；低/重复版本忽略，取消的临时结果撤销。当前本地ASR入口仍按原合同拒绝final之后的消息。

`mappings[]` 包含 `operation`（match/substitution/insertion/omission，未定位时unlocated）、`script / transcript` 两侧的 `{start,end,text}` 或 null、`audio`、原始可用 `timings[]` 和 `provisional`。文本位置全部是各自原文的UTF-16偏移，音频时间全部是会话秒数。插入无讲稿跨度，遗漏无实际转写跨度且没有音频时间；歧义/未定位不会强行写入讲稿位置。每个词的时间只取识别器提供值；`audio` 的 `source/granularity/missing` 区分词起点、词区间、多词记录和缺失。`end:null` 保持未知，不能以相邻词、字符长度或回调时间补齐。`segmentAudio` 单列可用片段时间，不能当成每个词的精确时间；`browser-result-arrival` 只表示浏览器结果到达，因此对应音频时间保留null。

`scriptRanges` 是按实际讲话顺序排列的原文范围，可以重复或向后跳；`scriptRange` 仅是这些范围的包围区间，不能把中间跳过的原文当成实际讲话。全段无法定位时，最多尝试两处具有唯一三词锚点的断点，每一部分仍需足够词面匹配，否则保留未定位；`alignmentPart` 区分各部分。

相邻连续差异保存为短语范围；混合插入/删除/替换的 `operation` 为 `difference`，避免把多个等价编辑路径中的某一条冒充确定的逐词对应。`correspondence` 的 `exact-word` 只表示规范化词面一致，`difference-span` 表示不确定的差异范围，`unlocated` 表示无法定位，不表示语义正确性。多词范围保留每条真实时间记录；只有词尾时使用 `word-end` 并保持起点null。后续声音核对不能把差异短语内的任意词配对当成精确依据。

非final快照的 `evidenceEnd` 为有效稳定前缀的原始UTF-16长度，`evidenceState` 为stable或partial；只用完整稳定词对齐，变化中的尾部保留实际文字及可用时间，但以unlocated/partial标明，不能参与候选依据。final使用完整文字，evidenceState为final。映射保留provisional，新增同名evidenceState区分稳定前缀和尾部。稳定讲稿差异需在同一对齐段内有前后稳定匹配词；前缀结尾不当作漏读，只有final推进已完成的讲稿位置。非final的算法issues也标为provisional/stable；修订或回撤替换旧候选和映射，缺少有效稳定前缀时不生成实时标记。

页面 `session.liveIssues` 保存当前稳定前缀的重复／犹豫与讲稿差异候选，每次修订替换，取消/错误/新一轮清除，final只写一份顶层issues。liveIssues不作为最终反馈记录导出；其中observedAt是候选首次被页面观察的会话时刻，仅供原有25秒流畅度候选窗口使用，不是音频时间，追加新词不反复刷新它。同一候选定稿后在顶层issues保留该可选observedAt，避免final把旧问题重新变新；缺少该字段的既有最终候选沿用片段endTime。文字修订撤销候选后，活动流畅度提示随下一次渲染更新；曾显示的提醒足迹仍记录当时的提示。临时候选详情同步更新或关闭，不接受练中反馈。

稳定及final讲稿差异统一保存 `severity: 'note'`，延续原默认行为的待核对、不确定含义；所有未反馈的待核对候选在视频及下方记录均使用红字、红色背景。红色不代表口误；用户确认的口误用实线和较高字重区分，有意表达/识别错误反馈取消红色。普通稳定前缀下划线仅表示识别状态，不能当作候选标记。重复、犹豫候选与讲稿差异仍分类保存，讲稿差异不会单独触发重复/流畅度提醒。遗漏文字只在核对列表出现，不插入字幕。练后 `issues[].feedback` 可为 `intentional / asr-error / confirmed-slip / null`，`resultId/revision` 将反馈限定在具体修订的具体候选；顶层 `issues` 保存用户反馈，对齐快照内的 `issues` 仅保存算法差异。反馈不修改ASR、计词或后续提示策略。关闭语调与流畅度会立即清除实时候选；暂停/延后提醒仍只作用于提示，不清除字幕观测。提醒足迹原有开关和反馈独立保持不变。空final仍可导出，但不覆盖页面最后一个有文字的对齐状态。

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
- `transcribe:false` 时的旧片段声学结果：`acousticOnly: true`，不重复提交字幕；当前页面仍使用此采集方式，但声音建议改为消费 `onSamples`，不再等待这些约8秒/停顿片段。
- `PaceTracker.add` 只接受有效时间范围且不与已有片段重叠的最终片段，并增加 `units`。临时字幕不进入这个数组。
- 保留的独立模块 [browser-speech.mjs](../stagecue/rehearsal/browser-speech.mjs) 已不接入实时页面；其在线最终结果使用 `timingSource: 'browser-result-arrival'` 和 `inferenceMs: null`，不能当作声学词对齐。

实时模块持有 `generation`，开始/取消后拒绝旧代次结果；`requestId` 用于对应单次 worker 消息。最终片段优先于可替换临时快照。结束练习先释放设备，再有限等待最终结果；取消会终止 worker、清理队列并清除临时字幕。重构共享 worker 时不得把这些会话策略移入共享层。

### 连续声音变化与启动隔离

`AcousticCoach.feed(samples, {sampleRate,startSample,audioOrigin})` 接收原始单声道采样块，按采样时钟分析；不接收字幕、讲稿、Face或LLM结果。内部8kHz、60ms帧/40ms步长，约120ms更新短窗判断；页面沿用250ms渲染。仅保留最多120秒标量特征与一个短PCM帧，设备释放/新轮清零；不自动保存音频。时间中断重新积累，不跨缺口合成声学依据。

`snapshot(now, enabled)` 输出 `status/reason/remind/ruleVersion`、真实 `start/end/age`、`pitchRange`（半音）、`levelRange`（响度包络dB）、`rhythmCv/rhythmRatio`（可靠包络峰间隔的变异系数及P90/P10）、`voicedSeconds/analyzedSeconds/coverage/clipped` 和30秒 `trend`。窗口取最近最多6秒非静音采样，最多回看10秒实际时间；保留原时间轴，包络和节奏不跨真实停顿拼接。`coverage = voicedSeconds / analyzedSeconds`：分子是可用音高时长，分母只排除确认静音，仍包含清辅音、弱声、音高失败、未知和噪声；空分母为null。它不是识别准确率，节奏指标不是词/分或人工音节边界。状态包含 `collecting/low-variation/varied/pause/soft/unavailable/stale/off`；`varied` 只表示本片段不满足联合低变化条件，不表示演讲质量正常或优秀。

`speechSeconds` 是当前观察段最近10秒中的可确认讲话活动，包含可靠上下文支持的短清辅音；`continuousSeconds` 为兼容保留的同值字段，不再表示不间断墙钟跨度。讲话累计达到约5.5秒、联合证据合格后，再用新增讲话完成约0.6秒 `confirmationSeconds`，页面目标为5–8秒讲话（另报真实停顿和墙钟延迟）。至少2.4秒有效音高及45%非静音覆盖、质量和语音调制保护仍须满足；没有20秒观察窗或10秒合格人声前置门槛。音高/响度初始范围阈值为3.5半音/6dB，至少8次可靠窗口观察后基线只允许有界放宽至4半音/6.5dB，不能把平读学成正常。缺失节奏不直接否决；至少6个可靠间隔、CV≥0.65且P90/P10≥2.5才作为强节奏反证。

`quietSeconds` 只计确认安静，不把音高缺失当静音。短换气冻结确认、不强制闪断；约0.8–2秒句间停顿撤提示并清空短确认，保留仍新鲜的讲话及证据；恢复后必须有新的可靠讲话，不能直接重显。超过2秒重新积累，边界允许一个40ms计量步长误差；噪声、弱信号、采集缺口或质量失效不借用此保留规则。输入超过0.65秒未更新即过期，轮询不能积累证据。新增音高起伏、已确认峰值/间隔按真实源区间去重，`changeSeconds` 为近1.4秒中相应支持区间的并集时长；约0.6秒持续支持才撤下。孤立短重音不清空讲话累计，不能由同一旧峰反复执行撤下。

进入与撤下使用不同条件：最近音高范围超过2.8半音且仍有新局部起伏，或响度包络超过4.9dB且仍有新峰间变化时，暂停首次/恢复确认。撤下候选要求最近范围超过4.3半音/7.4dB并有新增变化；提示期间也核对相对当次提示基线的持续偏移（音高超过进入阈值加1半音，包络峰偏移超过6.4dB，可靠节奏间隔比至少1.8）。响度峰回到此前典型水平附近时，不继续继承旧重音的对比时长；新的峰间变化还须偏离典型峰至少2.5dB。变化支持仍须满足上述去重时长，不由一个峰立即撤下；扩大首次幅度范围时，最近变化的4.3半音/7.4dB反应门槛保持固定。`blockedReasons/resetReason/resetCount` 说明主要阻断或清空原因，`silenceSeconds` 说明统计窗口排除的静音时长。阈值为课程原型经验规则，仍需真人复测。

会话 `acousticState` 为左侧依据、`flat`声音候选、诊断及每秒 `metrics[].acoustics` 的共同来源。候选已经完成声学持续判断，CuePolicy不再额外等待2秒；仍遵守原voice开关、类型互斥、暂停、延后及历史间隔，反馈不训练模型。视频文案为“试着让声音更有起伏 🎶”；复用脸旁气泡安放和人脸/字幕/其他提示避让，加入声音气泡后无足够空位时整组紧邻视频显示，保留所有提示。Face可以仅为位置提供边界，不改变表情分析规则。

麦克风采集和本机字幕准备并行，任何一个设备就绪即可开始练习，ASR错误不关闭有效收音。ASR准备期间不缓存待转写PCM。晚就绪时第一块 `startSample` 作为本次识别的零点，服务 `audioOrigin` 加上真实采样偏移；未覆盖开头作为明确无效缺口。PaceTracker仍保留最初麦克风起点及采集进度，不缩短全轮分母、不补造词时间。结束/取消会中止仍在准备的识别，旧响应不能重启下一轮。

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

实时派生的 `poseFeatures`/`PoseTracker` 数据是实时私有接口。`range` 按肩宽归一化，倾角为度；`upperOnly` 表示髋部不足。Face回调保留 `smile` 原始均值及有限的 `blendshapes`、`geometry`，`at` 是推理开始时的 `performance.now()` 毫秒；输入层不再输出低微笑提醒。`geometry.orientationLimited`标记仅因朝向受限的无效观测，缺省为false；诊断保留yaw/pitch比例及roll角度供排查，不视为模型置信度。`ExpressionCoach.update(face, {at, enabled})` 使用同一单调毫秒时间基准，返回 `status/reason/remind/lowVariationMs/measurements`，不接收音频或讲话状态。`enabled`由练习进行中和表情开关共同决定，声音关闭不改变该值。会话在 `expressionState` 保存分析结果，调度通过 `face.expression`读取。它们不是情绪标签或录后姿态格式。原始关键点和系数轨迹不加入会话报告，诊断只保存有限标量与状态。

共享模型工厂只负责资源加载与实例创建。实例归调用者所有，由各自会话关闭；实时和录后传入的阈值、抽样频率、运行模式仍由各业务模块决定。

## 实时复盘 JSON：`stagecue-session-v4`

由 [rehearsal/session.mjs](../stagecue/rehearsal/session.mjs) 的 `sessionReport` 生成：

| 字段                                       | 内容                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------- |
| `schema`                                   | 固定为 `stagecue-session-v4`；v3窗末为处理进度，v4窗末为计词支持边界，不能混用；旧v2仍是片段比例语速 |
| `startedAt`、`durationSeconds`、`language` | 会话起始 ISO 时间、时长秒数、统计语言                                         |
| `settings`                                 | 带 `time` 的设置变更历史                                                      |
| `segments`                                 | 最终字幕片段，含实时计词规则的 `units`；不包含临时快照，不作为窗口分摊依据 |
| `captions`                                 | 本机流式路径各resultId的最新完整快照，含稳定词数与时间来源；失败后可能保留非final快照，仅留作核对，失效语段不计入语速。其他路径为空数组 |
| `cues`                                     | 已展示的提醒及 `time`、`feedback` 等现有字段                                  |
| `issues`                                   | 文本候选、文字偏移、片段级 `time/endTime`、用户反馈；片段时间不是精确词时间戳 |
| `script / scriptAlignments`                | 本轮讲稿、范围及最新修订的原文—实际转写—可用音频时间映射；详见实时讲稿合同 |
| `metrics`                                  | 约每秒记录 `time/rate/rateCoverage/rateReason/rateWindowStart/rateWindowEnd/rateAge/processingLag/canCue/canStart`、`trendRate/trendCoverage/trendReason/trendWindowStart/trendWindowEnd/trendAge`、`fast` 和 `pose`；不可用rate/trendRate为null，趋势图在此断开 |
| `pace`                                     | `unit/measure/counting/currentWindowSeconds/trendWindowSeconds/windowEnd/fastWindowSeconds/summary`；`windowEnd=count-supported-audio-boundary`，注明英文书写词规则、含停顿口径及整轮可用性 |
| `limitations`                              | 当前四条能力限制说明                                                          |

`metrics[].fast` 保存局部判断的 `rate/tailRate/units/wordCount/onsets/duration/windowStart/end/age/updateAge/lag/coverage/evidenceState/reliable/reason/canCue/canStart`，不可用rate为null；`canCue` 对当前窗口表示慢速提醒许可，局部偏快许可为 `fast.canCue`；`canStart/fast.canStart` 分别记录两类提醒首次显示需要的原始RMS讲话门控，已显示后的短停顿保持独立。`metrics[].pose` 当前仅为 `{range, sway, upperOnly}` 或 `null`。报告没有原始音视频、面部网格、长期用户档案或 LLM 总结。用户对候选/提醒的反馈只被记录，不在后台训练模型。

metrics保存当时实际可见估计，不用后来的final回写旧曲线；复盘趋势横轴使用trendWindowEnd对应的音频时间，不用回调/展示时刻代替证据时间；summary使用结束时最新有效稳定/最终词。`rateCoverage/trendCoverage` 是音频处理及缺口覆盖率，不是语音占比或识别正确率。报告升级只涉及实时业务，录后schema不变。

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

## 实时讲稿表达建议

- `GET /api/rehearsal/emphasis/status` 返回 `configured/model/promptVersion`，不返回密钥。`POST /api/rehearsal/emphasis` 仅接受 `{scriptVersion,text}`（正整数版本、不超过15000个UTF-16字符），校验本机 Origin；不接受实际转写或检测数据。官方 `deepseek-flash` 只收到讲稿及必要提示，输入为 `{paragraphs:[{paragraphId,sentences:[{sentenceId,text}]}]}`，不发送文件名、会话标识或本地偏移。只由后端读取 `DEEPSEEK_API_KEY`，测试导入 `createServer` 不自动加载开发者 `.env`。60秒超时，无工具调用、自动重试或自动续写；服务关闭／请求断开取消。
- 每个非空原文行作为段落。段内使用英文 `Intl.Segmenter` 切分句段，合并常见称谓及姓名首字母误切；不改写原稿，UTF-16位置不归一化。句段是定位单位，不能保证等同于语言学完整句（引语、缩写、舞台备注可能影响边界）。`sentences[]` 为 `{id,paragraphId,start,end,text}`，所有位置在本地从原稿计算。
- 上游按顺序返回 `{sentences:[{sentenceId,suggestions:[{kind,quote,context,reason,delivery}]}]}`。每个句段ID必须恰好出现一次，包括空建议句段；截断、缺失、重复、未知或乱序ID、非法JSON整批失败（`code: incomplete`）。输出预算为 `min(24576,max(2048,ceil((1024+6*字词数+96*句段数)/512)*512))`，响应大小上限1 MiB；数量不以固定建议配额限制。`complete`表示全部句段结构已返回，不表示每句有建议或内容质量合格。
- 结果为 `{scriptVersion,model,promptVersion,complete,paragraphs,sentences,suggestions,rejected,usage}`。扁平 `suggestions[]` 为 `id/scriptVersion/paragraphId/sentenceId/kind/script:{start,end,text}/reason/delivery`，`kind`取代旧`methods`，为 `stress / intonation / rhythm`。重弱读的quote/context必须精确引用所属句段，context在该句唯一且quote在context内唯一；同句词级引用不可重叠。句级语调/节奏的quote/context必须为空，以句段ID定位到整句，每类每句至多一条；同句词级与句级范围允许包含。非法类型、引用、重复或空理由/建议拒收并累计`rejected`；理由和建议各不超过300字符。拒收数量向用户显示，无建议不代表无需调整。
- 提示版本 `script-emphasis-v4` 按“任务／覆盖／可选维度／选择／输出”组织：逐句考虑重弱读、语调、节奏，让大多数有信息或交流作用的句子获得局部建议；允许空建议，不强迫三类齐全。stress点明词语及局部作用，不给音标/词内音节；intonation避免机械升降；rhythm优先考虑让步、转折、长句、步骤列举的意群与句内快慢，不能只用词级重读替代。理由须具体，读法可执行且不拆开紧密短语。原稿内指令引文和舞台备注作为数据。这是生成指导，引用/完整性校验不保证建议的教学质量或覆盖质量。
- 讲稿与LLM状态由页面持有：导入有效文本立即请求，不依赖会话、麦克风或语调开关；相同当前稿的进行中请求复用。重新导入已完成同稿也先读取status，上一份有效缓存须与全文、model、promptVersion一致才复用，否则重新生成；开始/结束排练不请求，旧轮报告不改写。换稿、移除、离页取消并用版本和请求身份拒绝迟到结果。导入自身另有请求身份；失败或取消不覆盖旧稿，也不让旧错误覆盖新状态。
- 预览严格使用原文UTF-16位置：词级琥珀高亮，句尾轻量语调/节奏按钮，不创建独立建议列表，不以整句黄色标记句级建议。选词卡片显示该词及同句语调/节奏；句尾入口只显示句级建议，按类型分组共用一张可关闭的非模态卡片。按钮标签用CSS呈现并提供aria-label，不插入原稿文本；卡片关闭时原稿文字保持一致。不自动滚动/抢焦点，不与ASR联动。卡片在原稿滚动区内，悬浮卡片在锚点离开可见区时收起；长理由在极小空间中就地展开，共用同一滚动区，滚动阅读时保留仍可见的卡片。
- 不再提供重点实际声音核对：无checks、summaries、alignmentEpoch、附近证据或临时声学特征副本。ScriptGuide修订/时间映射及整体AcousticCoach独立保留。
- `stagecue-session-v4` 的可选 `emphasis` 为 `{scope:"script-only",scriptVersion,status,message,model,promptVersion,complete,rejected,sentences,suggestions,limitations}`，没有讲稿时也可为null。本次仅演进排练的可选emphasis负载，顶层schema不变；通过promptVersion区分旧结果，旧本地导出文件不迁移。每轮开始保存该稿的建议快照；请求在停止后仍可完成，仅同版本的该轮快照更新。换稿后的结果不得回填上一轮。缺少声音检查字段表示未提供该分析，不代表表现正常。
- `voiceAnalysis` 继续标明整体声音变化规则与120秒特征保留窗口。诊断导出保留原有检测/故障记录，删除重点声音核对的专属汇总。完整建议保留在本轮报告，不受卡片关闭或视口影响；不含音视频或密钥。录后实例、接口及多语言路径不变。

## 修改合同的协作规则

1. 两条业务线的内部状态可独立演进，但不能静默改变共享 worker 消息、时间基准、点数组含义或已有 schema 字段。
2. 改共享工具后同时运行两边相关测试；改路径时还要检查页面加载、worker 内部 import、WASM/模型 URL、Node 静态白名单、Python 子进程及安装入口。
3. 浏览器 URL 统一维护于 `shared/runtime/assets.mjs`，Node 文件路径维护于 `server/paths.mjs`，Python 处理器根目录维护于 `recording/processors/paths.py`。这些位置基于代码文件，不依赖启动 shell 的 cwd。
4. 旧页面 URL、API、根启动脚本和测试命令的兼容层只转发；新增业务代码写在 canonical 模块中，不再向兼容文件追加功能。
5. 新增可选字段应明确缺省语义；删除/重命名字段或更改单位时，必须同时修改生产者、所有消费者、测试及本文。不能只改 UI 或只改 Python。
