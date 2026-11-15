import { speechIssues } from '../shared/text.mjs';
export function parseInstructions(input, current = { targetRate: 140 }) {
  const changes = {},
    applied = [],
    pending = [];
  for (const clause of String(input)
    .split(/[。；;\n，,]+|但是|但(?=要)|\b(?:but|and)\b/i)
    .map((s) => s.trim())
    .filter(Boolean)) {
    let matched = false;
    const set = (key, value, label) => {
      changes[key] = value;
      applied.push(label);
      matched = true;
    };
    const target = clause.match(/(?:语速|speed|pace)[^\d]{0,8}(\d{2,3})/i);
    if (
      /(?:增加|延长|加长).{0,6}停顿|停顿.{0,6}(?:长一点|更长)|longer pauses|more pauses|背景|手势|口型/i.test(
        clause,
      )
    ) {
      pending.push(clause);
      continue;
    }
    const wordEdit =
      /[「“"].+[」”"]|(?:错词|口误|换词|替换|改成|改为|word|rewrite|replace|lip.?sync|口型|重配音|生成.*手势)/i.test(
        clause,
      ) && !target;
    if (wordEdit) {
      pending.push(clause);
      continue;
    }
    if (
      /语速|speed|pace/i.test(clause) &&
      /不要|不改|保留|保持|关闭|disable|keep|do not|don't/i.test(clause)
    ) {
      set('pace', false, '保留原语速');
    } else if (target) {
      const n = Number(target[1]);
      if (n >= 50 && n <= 400) {
        set('targetRate', n, `目标语速设为 ${n}`);
        changes.pace = true;
      } else {
        pending.push(clause);
        continue;
      }
    } else if (/慢一点|放慢|slow(?:er| down)?/i.test(clause)) {
      set('targetRate', Math.max(50, Math.round(current.targetRate * 0.9)), '目标语速降低 10%');
      changes.pace = true;
    } else if (/快一点|加快|speed up|faster/i.test(clause)) {
      set('targetRate', Math.min(400, Math.round(current.targetRate * 1.1)), '目标语速提高 10%');
      changes.pace = true;
    }
    for (const [pattern, key, label] of [
      [/停顿|pauses?/i, 'pauses', '收紧长停顿'],
      [/音量|volume/i, 'level', '平衡音量'],
      [/降噪|噪声|噪音|noise/i, 'denoise', '轻度降噪'],
      [/姿态|动作|晃动|posture|motion/i, 'motion', '轻度姿态平滑'],
      [/语调|intonation|pitch/i, 'tone', '实验性语调轮廓'],
    ]) {
      if (pattern.test(clause))
        set(
          key,
          !/不要|关闭|不改|保留|保持|disable|keep|without|do not|don't/i.test(clause),
          label +
            (/不要|关闭|不改|保留|保持|disable|keep|without|do not|don't/i.test(clause)
              ? '：关闭'
              : '：开启'),
        );
    }
    if (!matched) pending.push(clause);
  }
  return { input, changes, applied, pending };
}

export function timedIssues(words, language = 'english') {
  let text = '';
  const ranges = [];
  for (const word of words) {
    if (text && language !== 'chinese') text += ' ';
    const start = text.length;
    text += word.text.trim();
    ranges.push({ ...word, charStart: start, charEnd: text.length });
  }
  return speechIssues(text, language).map((issue, i) => {
    const touched = ranges.filter((w) => w.charEnd > issue.start && w.charStart < issue.end);
    const start = touched[0]?.timestamp?.[0],
      end = touched.at(-1)?.timestamp?.[1];
    const exact =
      touched[0]?.charStart === issue.start &&
      /^[\p{P}\s]*$/u.test(text.slice(issue.end, touched.at(-1)?.charEnd));
    return {
      ...issue,
      id: `candidate-${i}`,
      sourceStart: start,
      sourceEnd: end,
      cuttable:
        exact &&
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        end - start >= 0.08 &&
        end - start < 4 &&
        ['repeat', 'filler'].includes(issue.type),
    };
  });
}
