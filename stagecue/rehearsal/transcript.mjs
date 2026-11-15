// Rehearsal transcript DOM rendering.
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
