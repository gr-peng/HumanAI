// Text observations only; no DOM, live session, or recording job dependencies.
export function countUnits(text, language = 'english') {
  const normalized = String(text).normalize('NFKC');
  return language === 'chinese'
    ? (normalized.match(/\p{Script=Han}/gu) || []).length
    : (normalized.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || []).length;
}

export function tokens(text, language = 'english') {
  const pattern =
    language === 'chinese'
      ? /\p{Script=Han}|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu
      : /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
  return [...String(text).matchAll(pattern)].map((m) => ({
    text: m[0],
    key: m[0].normalize('NFKC').toLowerCase(),
    start: m.index,
    end: m.index + m[0].length,
  }));
}

export function speechIssues(text, language = 'english') {
  const ts = tokens(text, language),
    issues = [];
  const add = (type, start, end, message, extra = {}) => {
    if (issues.some((i) => start < i.end && end > i.start)) return;
    issues.push({ type, start, end, message, quote: text.slice(start, end), ...extra });
  };
  for (let n = 5; n >= 1; n--)
    for (let i = 0; i + 2 * n <= ts.length; i++) {
      if (ts.slice(i, i + n).every((t, j) => t.key === ts[i + n + j].key)) {
        // A full stop often separates intentional repetition into independent sentences.
        const between = text.slice(ts[i + n - 1].end, ts[i + n].start);
        if (/[.!?。！？]/u.test(between)) continue;
        if (language === 'chinese' && n === 1) continue;
        add('repeat', ts[i].start, ts[i + n - 1].end, '疑似重复；可能是有意强调，请核对', {
          tokenStart: i,
          tokenEnd: i + n - 1,
        });
      }
    }
  for (let i = 0; i + 4 < ts.length; i++)
    for (let gap = 1; gap <= 2; gap++) {
      const j = i + 2 + gap;
      if (
        ts[i].key === ts[j]?.key &&
        ts[i + 1].key === ts[j + 1]?.key &&
        !/[.!?。！？]/u.test(text.slice(ts[i + 1].end, ts[j].start))
      )
        add('restart', ts[i].start, ts[j - 1].end, '疑似重复开头后重说；也可能是修辞，请回听核对');
    }
  const fillers = language === 'chinese' ? /呃+|嗯+|额…/gu : /\b(?:uh+|um+|erm|er)\b/giu;
  for (const m of text.matchAll(fillers))
    add('filler', m.index, m.index + m[0].length, '疑似犹豫词；可保留自然停顿');
  const correction =
    language === 'chinese'
      ? /我是说|不对[，,]?|更正一下/gu
      : /\b(?:I mean|sorry,? I meant|rather, I)\b/giu;
  for (const m of text.matchAll(correction))
    add('restart', m.index, m.index + m[0].length, '疑似自我纠正；请回听前后文');
  const partial = /\b([a-z]{1,5})[-—]\s+([a-z]+)\b/giu;
  for (const m of text.matchAll(partial))
    if (m[2].toLowerCase().startsWith(m[1].toLowerCase()))
      add('restart', m.index, m.index + m[1].length + 1, '疑似说到一半后重说；请回听确认');
  return issues.sort((a, b) => a.start - b.start);
}
