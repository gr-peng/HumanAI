import { countUnits } from '../../shared/text.mjs';
import { sourceUiText } from '../../shared/i18n.mjs';
const $ = (id) => document.getElementById(id);
export const clock = (t) =>
  `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/** Rendering has no microphone, model, network, or cancellation lifecycle. */
export function createRecordingView({
  getState,
  addCut,
  removeCut,
  clearOutput,
  notice,
  selectCloud,
}) {
  function showReference(text) {
    $('demoReferenceText').textContent = text;
    $('demoReference').hidden = !text;
    $('demoReference').open = !!text;
  }

  function showSource(name, reference = '') {
    const { job } = getState();
    $('original').src = job.files.original;
    $('original').muted = false;
    $('original').controls = true;
    $('sourceEmpty').hidden = true;
    $('sourceName').textContent = `${name} · 本机副本闲置 2 小时后过期`;
    $('sourceDuration').textContent =
      `${clock(job.analysis.duration)} · ${job.analysis.width} × ${job.analysis.height}`;
    showReference(reference);
  }

  function showOutput() {
    const { job, report, acceptedInstructions } = getState();
    $('result').src = `${job.files.result}?v=${Date.now()}`;
    $('resultEmpty').hidden = true;
    $('resultDuration').textContent =
      `${clock(report.outputDuration)} · 音画时长差 ${report.durationDifferenceMs} ms`;
    $('repairOutput').hidden = false;
    $('progressWrap').hidden = true;
    const motionSummary =
      report.options?.motion === false
        ? '按你的设置保留原姿态。'
        : report.video?.warpedFrames > 0
          ? `已对 ${report.video.warpedFrames} 帧应用轻度姿态形变，请检查背景和面部。`
          : report.motionTracked || report.motionApplied
            ? '未发现达到调整阈值的动作，保留原姿态。'
            : '肩髋可靠姿态不足，跳过动作修复。';
    $('repairReport').textContent =
      `原片 ${report.originalDuration.toFixed(2)} 秒 → 修复版本 ${report.outputDuration.toFixed(2)} 秒。${motionSummary} ${report.toneAppliedSegments ? `${report.toneAppliedSegments} 段加入实验性语调轮廓。` : '保留原始语调。'}`;
    $('repairReport').textContent +=
      ` 同步剪除 ${report.cuts?.length || 0} 段，共 ${(report.removedSourceSeconds || 0).toFixed(2)} 秒。${report.revision?.unhandled?.length ? `另有 ${report.revision.unhandled.length} 条意见待处理，未应用到本版。` : ''}`;
    const paced = new Set(
      report.timeMap
        .filter((p) => p.kind === 'speech' && Math.abs(p.tempo - 1) > 0.001)
        .map((p) => p.id),
    ).size;
    $('repairReport').textContent +=
      ` ${paced} 段语速已调整。${report.audioLevel ? `恒定音量增益 ${report.audioLevel.gainDb.toFixed(1)} dB。` : ''}${report.analysisMethod?.recognizer ? `转写模型：${report.analysisMethod.recognizer}；识别文字仍需核对。` : ''}`;
    if (report.denoise)
      $('repairReport').textContent +=
        ` 已应用 ${report.denoise.model} 降噪；保留原时长，可能仍有背景人声。`;
    if (report.revision?.instructions === acceptedInstructions)
      for (const item of $('instructionPlan').querySelectorAll('li:not(.pending-edit)'))
        item.textContent = sourceUiText(item).replace(/^将应用：/, '本版已应用：');
    for (const [id, url] of [
      ['downloadVideo', job.files.result],
      ['downloadAudio', job.files.resultAudio],
      ['downloadReport', job.files.report],
    ])
      $(id).href = url;
  }

  function lock(value) {
    const { job, analysed, instructionDraft } = getState();
    $('sourceFile').disabled = value;
    $('record').disabled = value;
    $('sampleClip').disabled = value;
    $('recordingDemo').disabled = value;
    $('analyze').disabled = value || !job?.analysis;
    $('renderRepair').disabled = value || !analysed;
    $('repairLanguage').disabled = value;
    $('clearClip').disabled = value || !job;
    $('segments').setAttribute('aria-busy', String(value));
    for (const element of document.querySelectorAll(
      '#segments input, #segments textarea, #segments button, #repairTarget, #fixPace, #fixPauses, #fixLevel, #fixNoise, #fixTone, #fixMotion, #editInstructions, #repairIssues button, #cutList button, #cutStart, #cutEnd, #markCutStart, #markCutEnd',
    ))
      element.disabled = value;
    $('addCut').disabled = value || !analysed;
    $('planInstructions').disabled = value || !analysed;
    $('applyInstructions').disabled = value || !analysed || !instructionDraft?.applied.length;
  }

  function progress(value, text) {
    $('progressWrap').hidden = false;
    $('progressFill').style.width = `${Math.max(0, Math.min(100, value))}%`;
    $('progressText').textContent = text;
  }

  function clearOutput() {
    $('repairOutput').hidden = true;
    $('result').pause();
    $('result').removeAttribute('src');
    $('result').load();
    $('resultEmpty').hidden = false;
    $('resultDuration').textContent = '先分析，再生成';
  }

  function showCuts() {
    const { cuts } = getState();
    $('cutList').replaceChildren();
    for (const cut of cuts) {
      const li = document.createElement('li'),
        label = document.createElement('span'),
        undo = document.createElement('button');
      label.textContent = `${cut.start.toFixed(2)}–${cut.end.toFixed(2)} 秒 · ${cut.reason}`;
      undo.className = 'text-button';
      undo.textContent = '撤销剪除';
      undo.onclick = () => {
        removeCut(cut.id);
      };
      li.append(label, undo);
      $('cutList').append(li);
    }
  }

  function showIssues() {
    const { candidates, cuts } = getState();
    $('repairIssues').replaceChildren();
    if (!candidates.length) {
      const p = document.createElement('p');
      p.className = 'small-muted';
      p.textContent = '转写中没有检测到重复、犹豫或自我纠正候选。可能存在漏检，可在下方手动补充。';
      $('repairIssues').append(p);
      return;
    }
    for (const issue of candidates) {
      const card = document.createElement('article');
      card.className = `issue-item${cuts.some((c) => c.id === issue.id) ? ' selected' : ''}${issue.dismissed ? ' dismissed' : ''}`;
      const title = document.createElement('strong');
      title.textContent = `「${issue.quote}」 · ${issue.message}`;
      const note = document.createElement('p');
      note.textContent = issue.cuttable
        ? `${issue.sourceStart.toFixed(2)}–${issue.sourceEnd.toFixed(2)} 秒；词级边界仍需试听核对。`
        : '此候选不适合直接自动剪除，可回听后手动填写范围。';
      const buttons = document.createElement('div');
      buttons.className = 'feedback';
      if (Number.isFinite(issue.sourceStart)) {
        const listen = document.createElement('button');
        listen.textContent = '回听上下文';
        listen.onclick = () => {
          $('result').pause();
          $('original').currentTime = Math.max(0, issue.sourceStart - 1);
          $('original')
            .play()
            .catch(() => {});
        };
        buttons.append(listen);
      }
      if (issue.cuttable && !cuts.some((c) => c.id === issue.id) && !issue.dismissed) {
        const cut = document.createElement('button');
        cut.textContent = '确认剪除音画';
        cut.onclick = () => {
          try {
            addCut(issue.sourceStart, issue.sourceEnd, `用户确认：${issue.quote}`, issue.id);
          } catch (error) {
            notice(error.message);
          }
        };
        buttons.append(cut);
      }
      const ignore = document.createElement('button');
      ignore.textContent = issue.dismissed ? '重新核对' : '这是有意表达';
      ignore.disabled = cuts.some((c) => c.id === issue.id);
      ignore.onclick = () => {
        issue.dismissed = !issue.dismissed;
        showIssues();
      };
      buttons.append(ignore);
      card.append(title, note, buttons);
      $('repairIssues').append(card);
    }
  }

  function showSegments() {
    const { job, texts } = getState();
    $('segments').replaceChildren();
    $('analysisEmpty').hidden = true;
    for (const span of job.analysis.spans) {
      const card = document.createElement('article');
      card.className = `segment ${span.kind === 'pause' ? 'pause' : ''}`;
      const top = document.createElement('div');
      top.className = 'segment-top';
      const title = document.createElement('strong');
      title.textContent =
        span.kind === 'pause'
          ? `${span.pauseReliable ? '停顿' : '低音量候选（不自动压缩）'} · ${(span.end - span.start).toFixed(1)} 秒`
          : `片段 ${span.id + 1}`;
      const locate = document.createElement('button');
      locate.textContent = `${clock(span.start)} → ${clock(span.end)}`;
      locate.onclick = () => {
        $('result').pause();
        $('original').currentTime = span.start;
        $('original')
          .play()
          .catch(() => {});
      };
      top.append(title, locate);
      card.append(top);
      if (span.kind === 'speech') {
        const item = texts.find((x) => x.id === span.id),
          field = document.createElement('textarea');
        field.value = item.text;
        field.maxLength = 2500;
        field.setAttribute('aria-label', `片段 ${span.id + 1} 的识别文字`);
        const meta = document.createElement('p');
        meta.className = 'segment-meta';
        const update = () => {
          item.text = field.value;
          const units = countUnits(item.text, $('repairLanguage').value);
          const rate = Math.round((units * 60) / (span.end - span.start));
          const reliable =
            span.transcriptQuality?.reliable &&
            item.text.trim() === span.transcript?.trim() &&
            units >= 5 &&
            rate >= 60 &&
            rate <= 280;
          const unit = sourceUiText($('repairUnit'));
          const pace = units ? `转写估计 ${rate} ${unit}` : '转写不足，无法估计语速';
          const confidence = reliable
            ? '可信度检查通过；自动调速最多 ±8%'
            : '文字未核实或转写不足，保持原速';
          const pitch = span.pitch?.rangeSemitones;
          meta.textContent = `${pace} · ${confidence} · ${pitch == null ? '音高数据不足' : `音高变化范围约 ${pitch} 半音`}`;
        };
        field.oninput = () => {
          update();
          clearOutput();
        };
        update();
        const label = document.createElement('label'),
          checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = true;
        checkbox.onchange = () => {
          item.include = checkbox.checked;
          clearOutput();
        };
        label.append(checkbox, document.createTextNode('允许自动调整这一段的语速与语调'));
        card.append(field, meta, label);
        const replace = document.createElement('button');
        replace.className = 'text-button';
        replace.textContent = '用这句准备换词配音';
        replace.onclick = () => {
          const { texts } = getState();
          const index = texts.indexOf(item);
          selectCloud(span, item.text, texts[index - 1]?.text || '', texts[index + 1]?.text || '');
        };
        card.append(replace);
      }
      $('segments').append(card);
    }
  }

  return {
    showSource,
    showReference,
    showOutput,
    lock,
    progress,
    clearOutput,
    showCuts,
    showIssues,
    showSegments,
  };
}
