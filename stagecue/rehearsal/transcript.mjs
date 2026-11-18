// Rehearsal transcript DOM rendering.
// The casing model predicts lower/upper/title case. Preserve known internal
// capitals from the existing script without changing ASR words or offsets.
export function captionCaseHints(script = '') {
  const hints = new Map(
    ['StageCue', 'HumanAI', 'OpenAI', 'ChatGPT'].map((word) => [word.toLowerCase(), word]),
  );
  for (const word of script.match(/[A-Za-z][A-Za-z0-9]*(?:['’][A-Za-z]+)?/g) || []) {
    const name = word.replace(/['’]s$/i, '');
    if (/[a-z]/.test(name) && /[A-Z]/.test(name.slice(1))) hints.set(name.toLowerCase(), name);
  }
  return hints;
}

export function captionDisplayText(segment, hints) {
  // Other engines already provide their own capitalization.
  if (segment.displayText === undefined) return segment.text;
  return segment.displayText.replace(/[A-Za-z][A-Za-z0-9]*(?:['’][A-Za-z]+)?/g, (word) => {
    const key = word.toLowerCase();
    if (/^i(?:['’](?:m|d|ll|ve))?$/.test(key)) return 'I' + word.slice(1).toLowerCase();
    if (hints.has(key)) return hints.get(key);
    const possessive = key.match(/['’]s$/);
    return possessive && hints.has(key.slice(0, -2))
      ? hints.get(key.slice(0, -2)) + word.slice(-2).toLowerCase()
      : word;
  });
}

export function renderMarkedText(element, text, issues, onSelect = () => {}) {
  element.replaceChildren();
  const priority = (issue) => (issue.feedback === 'confirmed-slip' ? 0 : issue.feedback ? 2 : 1);
  const visible = [];
  for (const issue of [...issues].sort((a, b) => priority(a) - priority(b) || a.start - b.start)) {
    // One character span cannot host two buttons. Keep every candidate in the
    // review, but let explicit confirmation remain visible over weaker marks.
    if (
      issue.start === issue.end ||
      visible.some((other) => issue.start < other.end && issue.end > other.start)
    )
      continue;
    visible.push(issue);
  }
  let cursor = 0;
  for (const issue of visible.sort((a, b) => a.start - b.start)) {
    // Omitted script words belong in the comparison, never in actual ASR text.
    if (issue.start < cursor || issue.start === issue.end) continue;
    element.append(document.createTextNode(text.slice(cursor, issue.start)));
    const mark = document.createElement('button');
    mark.type = 'button';
    const confirmed = issue.feedback === 'confirmed-slip';
    mark.className = `speech-mark ${issue.type === 'script' ? 'script-difference' : 'fluency-candidate'}${issue.severity === 'note' ? ' script-note' : ''}${issue.provisional ? ' live-candidate' : ''}${confirmed ? ' confirmed' : issue.feedback ? ' dismissed' : ''}`;
    mark.textContent = text.slice(issue.start, issue.end);
    const label = confirmed
      ? '用户确认口误'
      : issue.feedback === 'asr-error'
        ? '用户标记识别错误'
        : issue.feedback
          ? '用户标记有意表达'
          : issue.provisional
            ? '实时待核对 · 可修订'
            : '待核对';
    mark.title = `${label}：${issue.message}`;
    mark.setAttribute('aria-label', `${mark.textContent}：${mark.title}`);
    mark.onclick = () => onSelect(issue, mark);
    element.append(mark);
    cursor = issue.end;
  }
  element.append(document.createTextNode(text.slice(cursor)));
}

export function alignmentLabel(snapshot) {
  if (!snapshot || snapshot.status === 'disabled') return '未使用讲稿';
  const state = snapshot.state === 'final' ? '整句已定稿' : '转写仍可修订';
  return `${state} · ${{ aligned: '已定位讲稿', ambiguous: '讲稿位置有歧义，暂不判断差异', unlocated: '暂未定位讲稿，暂不判断差异' }[snapshot.status]}`;
}

export function scriptAudioLabel(audio) {
  if (!audio || (!Number.isFinite(audio.start) && !Number.isFinite(audio.end)))
    return '缺少可用音频时间';
  if (!Number.isFinite(audio.start))
    return `${audio.granularity === 'word-end' ? '词尾' : '终点'} ${audio.end.toFixed(2)} 秒 · 起点未知`;
  if (audio.granularity === 'word-start') return `词起点 ${audio.start.toFixed(2)} 秒 · 词尾未知`;
  if (Number.isFinite(audio.end))
    return `${audio.granularity === 'segment' ? '片段' : audio.granularity === 'word-records' ? '多词记录' : '词'} ${audio.start.toFixed(2)}–${audio.end.toFixed(2)} 秒`;
  return `起点 ${audio.start.toFixed(2)} 秒 · 终点未知`;
}

export function renderScriptReview(element, guide, issues, onSelect) {
  element.replaceChildren();
  const description = guide.describe();
  const source = document.createElement('details'),
    sourceTitle = document.createElement('summary'),
    sourceText = document.createElement('pre');
  sourceTitle.textContent = `本轮讲稿 · ${description.mode === 'verbatim' ? '逐字练稿' : '允许改述'}`;
  sourceText.textContent = description.text.slice(description.scope.start, description.scope.end);
  sourceText.className = 'script-source';
  source.append(sourceTitle, sourceText);
  element.append(source);
  const snapshots = guide.snapshots().filter((snapshot) => snapshot.transcriptText.trim());
  if (!snapshots.length) {
    const empty = document.createElement('p');
    empty.textContent = '没有可核对的识别片段；不能据此判断讲稿完成情况。';
    element.append(empty);
  }
  for (const snapshot of snapshots) {
    const detail = document.createElement('details'),
      title = document.createElement('summary'),
      actual = document.createElement('p'),
      location = document.createElement('p');
    detail.className = 'script-comparison';
    title.textContent = `${alignmentLabel(snapshot)} · ${scriptAudioLabel(snapshot.segmentAudio)}`;
    actual.textContent = `实际转写：${snapshot.transcriptText}`;
    const ranges = snapshot.scriptRanges || (snapshot.scriptRange ? [snapshot.scriptRange] : []);
    location.textContent = ranges.length
      ? `讲稿原文（按讲话顺序）：${ranges.map((range) => `「${description.text.slice(range.start, range.end)}」`).join(' → ')}`
      : '尚无唯一可信的原文位置，不进行强行对应。';
    detail.append(title, actual, location);
    const found = issues.filter(
      (issue) => issue.resultId === snapshot.resultId && issue.revision === snapshot.revision,
    );
    for (const issue of found) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'script-review-issue text-button';
      const feedback =
        { intentional: '有意表达', 'asr-error': '识别错误', 'confirmed-slip': '已确认口误' }[
          issue.feedback
        ] || '待核对';
      button.textContent = `${feedback} · ${issue.message}`;
      button.onclick = () => onSelect(issue);
      detail.append(button);
    }
    if (snapshot.mappings.length) {
      const mappingDetail = document.createElement('details'),
        mappingTitle = document.createElement('summary'),
        list = document.createElement('ul');
      mappingTitle.textContent = '查看文字与可用时间的对应';
      for (const mapping of snapshot.mappings) {
        const row = document.createElement('li');
        row.textContent = `${mapping.correspondence === 'difference-span' ? '不确定差异范围 · ' : ''}原文「${mapping.script?.text ?? '未对应'}」 → 转写「${mapping.transcript?.text ?? '没有对应文字'}」 · ${scriptAudioLabel(mapping.audio)}`;
        list.append(row);
      }
      mappingDetail.append(mappingTitle, list);
      detail.append(mappingDetail);
    }
    element.append(detail);
  }
}
