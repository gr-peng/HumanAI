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
  let cursor = 0;
  for (const issue of [...issues].sort((a, b) => a.start - b.start)) {
    if (issue.start < cursor) continue;
    element.append(document.createTextNode(text.slice(cursor, issue.start)));
    const mark = document.createElement('button');
    mark.type = 'button';
    mark.className = `speech-mark${issue.feedback ? ' dismissed' : ''}`;
    mark.textContent = text.slice(issue.start, issue.end);
    mark.title = issue.message;
    mark.setAttribute('aria-label', `${mark.textContent}：${issue.message}`);
    mark.onclick = () => onSelect(issue, mark);
    element.append(mark);
    cursor = issue.end;
  }
  element.append(document.createTextNode(text.slice(cursor)));
}
