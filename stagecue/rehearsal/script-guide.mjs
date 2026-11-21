import { tokens } from '../shared/text.mjs';

const smallNumbers = new Map(
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'
    .split(' ')
    .map((word, index) => [word, index]),
);
const tens = new Map(
  'twenty thirty forty fifty sixty seventy eighty ninety'
    .split(' ')
    .map((word, i) => [word, 20 + i * 10]),
);
const comparisonText = (text) => text.normalize('NFKC').toLowerCase().replaceAll('’', "'");

// Normalization is private to script comparison. It never rewrites the ASR text
// or the pace counter. Offsets always refer to the original UTF-16 string.
export function scriptTokens(text, language = 'english') {
  if (language === 'chinese') return tokens(text, language);
  const pattern =
    /(?:[a-z]\.){2,}[a-z]?\.?|\d+(?:,\d{3})*(?:\.\d+)?|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/giu;
  const raw = [...text.matchAll(pattern)].map((match) => ({
    text: match[0],
    key: comparisonText(match[0]).replace(/\./g, /^[a-z.]+$/i.test(match[0]) ? '' : '.'),
    start: match.index,
    end: match.index + match[0].length,
  }));
  const normalized = [];
  for (let i = 0; i < raw.length; i++) {
    const token = { ...raw[i] };
    if (smallNumbers.has(token.key)) token.key = String(smallNumbers.get(token.key));
    else if (tens.has(token.key)) {
      let value = tens.get(token.key);
      const next = raw[i + 1];
      // Only unambiguous 0–99 spellings are folded; dates, ordinals, decimals
      // spoken as words, units and arbitrary number phrases remain differences.
      if (
        next &&
        smallNumbers.get(next.key) > 0 &&
        smallNumbers.get(next.key) < 10 &&
        /^[\s-]+$/.test(text.slice(token.end, next.start))
      ) {
        value += smallNumbers.get(next.key);
        token.end = next.end;
        token.text = text.slice(token.start, token.end);
        i++;
      }
      token.key = String(value);
    } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(token.key))
      token.key = token.key.replaceAll(',', '');
    normalized.push(token);
  }
  return normalized;
}

function localAlignment(said, reference, cursor, hasCursor) {
  if (said.length < 3 || reference.length < 3)
    return { status: 'unlocated', path: [], matchRatio: 0 };
  const width = reference.length + 1;
  let previous = new Int32Array(width),
    current = new Int32Array(width);
  const directions = new Uint8Array((said.length + 1) * width);
  for (let i = 1; i <= said.length; i++) {
    current[0] = -2 * i;
    directions[i * width] = 2;
    for (let j = 1; j < width; j++) {
      const diagonal = previous[j - 1] + (said[i - 1].key === reference[j - 1].key ? 3 : -2);
      const insertion = previous[j] - 2,
        omission = current[j - 1] - 2;
      const score = Math.max(diagonal, insertion, omission);
      current[j] = score;
      directions[i * width + j] = score === diagonal ? 1 : score === insertion ? 2 : 3;
    }
    [previous, current] = [current, previous];
  }
  let bestScore = -Infinity;
  for (let j = 1; j < width; j++) bestScore = Math.max(bestScore, previous[j]);
  const candidates = [];
  const trace = (end, keepPath = false) => {
    const path = keepPath ? [] : null;
    let i = said.length,
      j = end,
      matches = 0;
    while (i > 0) {
      const direction = directions[i * width + j];
      if (direction === 1) {
        const match = said[i - 1].key === reference[j - 1].key;
        i--;
        j--;
        path?.push({ operation: match ? 'match' : 'substitution', said: i, ref: j });
        if (match) matches++;
      } else if (direction === 2 || j === 0) {
        i--;
        path?.push({ operation: 'insertion', said: i, ref: null });
      } else {
        j--;
        path?.push({ operation: 'omission', said: null, ref: j });
      }
    }
    path?.reverse();
    const matchRatio = matches / Math.max(said.length, end - j);
    return { path, start: j, end, score: previous[end], matches, matchRatio };
  };
  for (let end = 1; end < width; end++) {
    if (previous[end] < bestScore - 1) continue;
    const candidate = trace(end);
    if (candidate.matches < 3 || candidate.matchRatio < 0.65) continue;
    // Keep scores/positions, not thousands of duplicate paths in repetitive
    // scripts. With no established position, two distant ties are sufficient.
    if (
      !hasCursor &&
      candidates.length &&
      Math.abs(candidate.start - candidates[0].start) > Math.max(2, said.length / 2)
    )
      return { status: 'ambiguous', path: [], matchRatio: candidate.matchRatio };
    candidates.push(candidate);
  }
  if (!candidates.length) return { status: 'unlocated', path: [], matchRatio: 0 };
  candidates.sort(
    (a, b) => b.score - a.score || Math.abs(a.start - cursor) - Math.abs(b.start - cursor),
  );
  let best = candidates[0];
  const distinct = candidates.filter(
    (candidate) => Math.abs(candidate.start - best.start) > Math.max(2, said.length / 2),
  );
  if (distinct.length) {
    const near = [best, ...distinct].filter(
      (candidate) => Math.abs(candidate.start - cursor) <= Math.max(6, said.length / 2),
    );
    if (!hasCursor || near.length !== 1)
      return { status: 'ambiguous', path: [], matchRatio: best.matchRatio };
    best = near[0];
  }
  return { ...best, path: trace(best.end, true).path, status: 'aligned' };
}

function alignSpeech(said, reference, cursor, hasCursor) {
  const whole = localAlignment(said, reference, cursor, hasCursor);
  if (whole.status !== 'unlocated' || said.length < 6) return whole;
  // A long ASR result may contain a restart or a jump without an endpoint.
  // Split only at discontinuous, unique three-word anchors, then require each
  // part to stand on its own. Never interpret the skipped source as said words.
  const anchors = new Map();
  const key = (list, index) =>
    list
      .slice(index, index + 3)
      .map((token) => token.key)
      .join('\0');
  for (let i = 0; i + 2 < reference.length; i++) {
    const value = key(reference, i);
    anchors.set(value, anchors.has(value) ? null : i);
  }
  const cuts = [0];
  let previous = null;
  for (let i = 0; i + 2 < said.length; i++) {
    const position = anchors.get(key(said, i));
    if (position === undefined || position === null) continue;
    if (
      previous &&
      (position < previous.position ||
        Math.abs(position - previous.position - (i - previous.index)) > 6)
    ) {
      if (i - cuts.at(-1) < 3) return whole;
      cuts.push(i);
      if (cuts.length > 3) return whole;
    }
    previous = { position, index: i };
  }
  if (cuts.length === 1) return whole;
  cuts.push(said.length);
  const path = [],
    ranges = [];
  let matches = 0,
    compared = 0;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const part = said.slice(cuts[i], cuts[i + 1]);
    const alignment = localAlignment(part, reference, cursor, hasCursor);
    if (alignment.status !== 'aligned') return whole;
    path.push(
      ...alignment.path.map((item) => ({
        ...item,
        said: item.said === null ? null : item.said + cuts[i],
        part: i,
      })),
    );
    ranges.push({ start: alignment.start, end: alignment.end });
    matches += alignment.matches;
    compared += Math.max(part.length, alignment.end - alignment.start);
    cursor = alignment.end;
    hasCursor = true;
  }
  return { status: 'aligned', path, ranges, matches, matchRatio: matches / compared };
}

function wordSpans(event) {
  if (event.timingSource === 'browser-result-arrival') return [];
  if (!Array.isArray(event.words) || !event.words.length) return [];
  // ASCII case folding preserves offsets (some Unicode lowercase forms grow).
  const fold = (value) =>
    value.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).replaceAll('’', "'");
  const text = fold(event.text);
  const spans = [];
  let cursor = 0;
  for (const word of event.words) {
    const value = fold(word.text.trim());
    const start = text.indexOf(value, cursor);
    // Do not attach timestamps by guessing through a different transcript.
    if (!value || start < 0 || /[\p{L}\p{N}]/u.test(event.text.slice(cursor, start))) return [];
    const end = start + value.length;
    if (fold(event.text.slice(start, end)) !== value) return [];
    const lexical = [...value.matchAll(/[\p{L}\p{N}]/gu)];
    if (lexical.length)
      spans.push({
        ...word,
        offsetStart: start + lexical[0].index,
        offsetEnd: start + lexical.at(-1).index + lexical.at(-1)[0].length,
      });
    cursor = end;
  }
  return /[\p{L}\p{N}]/u.test(event.text.slice(cursor)) ? [] : spans;
}

const finiteTime = (time) => (Number.isFinite(time) && time >= 0 ? time : null);
function audioFor(token, words) {
  const selected = token
    ? words.filter((word) => word.offsetStart >= token.start && word.offsetEnd <= token.end)
    : [];
  // A normalized token can cover multiple actual words (e.g. twenty five).
  // Keep each provided word record; never interpolate a missing endpoint.
  const timings = selected.map((word) => ({
    text: word.text,
    start: finiteTime(word.start),
    end: finiteTime(word.end),
    source: word.timingSource || 'unspecified',
  }));
  const complete =
    selected.length &&
    !/[\p{L}\p{N}]/u.test(token.text.slice(0, selected[0].offsetStart - token.start)) &&
    !/[\p{L}\p{N}]/u.test(token.text.slice(selected.at(-1).offsetEnd - token.start));
  const start = complete ? timings[0].start : null;
  const end = complete ? timings.at(-1).end : null;
  const granularity = !complete
    ? 'unknown'
    : timings.length > 1
      ? 'word-records'
      : start !== null && end !== null
        ? 'word-interval'
        : start !== null
          ? 'word-start'
          : end !== null
            ? 'word-end'
            : 'unknown';
  return {
    audio: {
      start,
      end,
      source: complete ? [...new Set(timings.map((word) => word.source))].join('+') : 'unavailable',
      granularity,
      missing: start === null || end === null,
    },
    timings,
  };
}

function segmentAudio(event) {
  const unavailable = event.timingSource === 'browser-result-arrival';
  const start = unavailable ? null : finiteTime(event.start),
    end = unavailable ? null : finiteTime(event.end);
  return {
    start,
    end,
    source: unavailable ? 'unavailable' : event.timingSource || 'asr-segment',
    granularity: 'segment',
    missing: start === null || end === null,
    ...(unavailable ? { unavailableReason: 'browser-result-arrival' } : {}),
  };
}

const span = (token) => (token ? { start: token.start, end: token.end, text: token.text } : null);

function stablePrefixLength(event) {
  const prefix = event.stableText;
  if (typeof prefix !== 'string' || !prefix || prefix.length > event.text.length) return 0;
  const fold = (value) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  if (fold(event.text.slice(0, prefix.length)) !== fold(prefix)) return 0;
  // A prefix ending inside a word is not independent lexical evidence.
  const word = /[\p{L}\p{N}'’]/u;
  if (word.test(event.text[prefix.length - 1]) && word.test(event.text[prefix.length] || ''))
    return 0;
  return prefix.length;
}

function earlySubstitution(text, evidenceEnd, language, script, cursor, hasCursor) {
  // Only the already stable word can be marked. A following matching word
  // can confirm its location before the recognizer finalizes the utterance.
  const spoken = scriptTokens(text, language);
  const target = spoken.findLastIndex((word) => word.end <= evidenceEnd);
  if (target < 2 || !spoken[target + 1] || spoken[target + 1].start < evidenceEnd) return null;
  const nearby = spoken.slice(0, target + 2);
  const alignment = localAlignment(nearby, script, cursor, hasCursor);
  if (alignment.status !== 'aligned' || alignment.matches < 3 || alignment.matchRatio < 0.75)
    return null;
  const [left, before, difference, after] = alignment.path.slice(-4);
  if (
    left?.operation !== 'match' ||
    before?.operation !== 'match' ||
    difference?.operation !== 'substitution' ||
    difference.said !== target ||
    after?.operation !== 'match'
  )
    return null;
  return { actual: nearby[target], expected: script[difference.ref] };
}

export class ScriptGuide {
  constructor(script = '', language = 'english') {
    this.text = script;
    this.language = language;
    this.script = scriptTokens(script, language);
    this.events = new Map();
    this.results = new Map();
    this.cursors = new Map();
    this.cursor = 0;
    this.hasCursor = false;
  }
  describe() {
    return {
      text: this.text,
      scope: { start: 0, end: this.text.length },
      tokens: this.script.map((token) => ({ ...token })),
    };
  }
  analyze(event, cursor = this.cursor, hasCursor = this.hasCursor) {
    const provisional = event.state !== 'final';
    const evidenceEnd = provisional ? stablePrefixLength(event) : event.text.length;
    const evidenceState = provisional ? (evidenceEnd ? 'stable' : 'partial') : 'final';
    const said = scriptTokens(event.text.slice(0, evidenceEnd), this.language);
    const alignment = this.script.length
      ? alignSpeech(said, this.script, cursor, hasCursor)
      : { status: 'disabled', path: [], matchRatio: 0 };
    const words = wordSpans(event);
    const path =
      alignment.status === 'aligned'
        ? alignment.path
        : said.map((_, index) => ({ operation: 'unlocated', said: index, ref: null }));
    const rawMappings = path.map((item) => ({
      operation: item.operation,
      script: span(item.ref === null ? null : this.script[item.ref]),
      transcript: span(item.said === null ? null : said[item.said]),
      ...audioFor(item.said === null ? null : said[item.said], words),
      provisional,
      evidenceState,
      alignmentPart: item.part ?? 0,
    }));
    // The changing tail remains actual ASR text with its available timings, but
    // cannot establish a script position or make a stable candidate look wrong.
    for (const token of scriptTokens(event.text.slice(evidenceEnd), this.language)) {
      const actual = { ...token, start: token.start + evidenceEnd, end: token.end + evidenceEnd };
      rawMappings.push({
        operation: 'unlocated',
        script: null,
        transcript: span(actual),
        ...audioFor(actual, words),
        provisional: true,
        evidenceState: 'partial',
        alignmentPart: null,
      });
    }
    const mappings = [];
    for (let i = 0; i < rawMappings.length; i++) {
      const first = rawMappings[i];
      if (first.operation === 'match' || first.operation === 'unlocated') {
        mappings.push({
          ...first,
          correspondence: first.operation === 'match' ? 'exact-word' : 'unlocated',
        });
        continue;
      }
      const group = [first];
      while (
        rawMappings[i + 1] &&
        rawMappings[i + 1].operation !== 'match' &&
        rawMappings[i + 1].operation !== 'unlocated' &&
        rawMappings[i + 1].alignmentPart === first.alignmentPart
      )
        group.push(rawMappings[++i]);
      const original = group.filter((item) => item.script),
        actual = group.filter((item) => item.transcript);
      const script = original.length
        ? { start: original[0].script.start, end: original.at(-1).script.end }
        : null;
      const transcript = actual.length
        ? { start: actual[0].transcript.start, end: actual.at(-1).transcript.end }
        : null;
      if (script) script.text = this.text.slice(script.start, script.end);
      if (transcript) transcript.text = event.text.slice(transcript.start, transcript.end);
      mappings.push({
        operation: group.every((item) => item.operation === first.operation)
          ? first.operation
          : 'difference',
        correspondence: 'difference-span',
        script,
        transcript,
        ...audioFor(transcript, words),
        provisional,
        evidenceState,
        alignmentPart: first.alignmentPart,
      });
    }
    const issues = [];
    const addIssue = ({ kind, start, end, scriptStart, scriptEnd }) => {
      const quote = event.text.slice(start, end);
      const expected = scriptStart === null ? '' : this.text.slice(scriptStart, scriptEnd);
      const detail =
        kind === 'difference'
          ? `此处文字对应不确定：讲稿为「${expected}」，实际转写为「${quote}」`
          : kind === 'omission'
            ? `此处讲稿含「${expected}」，转写中未出现`
            : kind === 'insertion'
              ? `转写中多出「${quote}」`
              : `与讲稿不同：讲稿为「${expected}」`;
      issues.push({
        type: 'script',
        kind,
        severity: 'note',
        start,
        end,
        quote,
        expected,
        scriptStart,
        scriptEnd,
        message: `${detail}。可能是改述或识别误差；不代表口误或发音错误`,
        resultId: event.resultId,
        revision: event.revision,
        provisional,
        evidenceState,
      });
    };
    const resumeAt = hasCursor ? this.script[cursor]?.start : undefined;
    if (alignment.status === 'aligned') {
      for (let i = 0; i < mappings.length; i++) {
        const first = mappings[i];
        if (first.operation === 'match' || first.operation === 'unlocated') continue;
        // Alignment may pair a stray leading ASR word with the last word of
        // the previous phrase. That script word was already covered.
        const next = mappings[i + 1];
        if (
          i === 0 &&
          resumeAt !== undefined &&
          first.operation === 'substitution' &&
          first.script.end <= resumeAt &&
          next?.operation === 'match' &&
          next.script.start === resumeAt
        )
          continue;
        // Pending phrase endings (including an unfinished number or a word not
        // spoken yet) are not omissions. Require stable context on both sides.
        if (
          provisional &&
          (mappings[i - 1]?.operation !== 'match' ||
            mappings[i - 1]?.alignmentPart !== first.alignmentPart ||
            mappings[i + 1]?.operation !== 'match' ||
            mappings[i + 1]?.alignmentPart !== first.alignmentPart)
        )
          continue;
        const group = [first];
        while (
          mappings[i + 1]?.operation === first.operation &&
          mappings[i + 1].alignmentPart === first.alignmentPart
        )
          group.push(mappings[++i]);
        const actual = group.filter((item) => item.transcript),
          expected = group.filter((item) => item.script);
        const scriptStart = expected[0]?.script.start ?? null,
          scriptEnd = expected.at(-1)?.script.end ?? null;
        const start =
          actual[0]?.transcript.start ??
          mappings.slice(i + 1).find((item) => item.transcript)?.transcript.start ??
          event.text.length;
        const end = actual.at(-1)?.transcript.end ?? start;
        addIssue({ kind: first.operation, start, end, scriptStart, scriptEnd });
      }
    }
    if (
      provisional &&
      evidenceEnd &&
      evidenceEnd < event.text.length &&
      this.script.length &&
      alignment.path.at(-1)?.operation !== 'match'
    ) {
      const candidate = earlySubstitution(
        event.text,
        evidenceEnd,
        this.language,
        this.script,
        cursor,
        hasCursor,
      );
      if (candidate) {
        const { actual, expected } = candidate;
        addIssue({
          kind: 'substitution',
          start: actual.start,
          end: actual.end,
          scriptStart: expected.start,
          scriptEnd: expected.end,
        });
      }
    }
    const scriptRanges =
      alignment.status === 'aligned'
        ? (alignment.ranges || [{ start: alignment.start, end: alignment.end }]).map((range) => ({
            start: this.script[range.start].start,
            end: this.script[range.end - 1].end,
          }))
        : [];
    // Ranges follow actual speaking order and may repeat or jump backwards.
    // scriptRange is only their bounding extent, not evidence for the gap.
    const scriptRange = scriptRanges.length
      ? {
          start: Math.min(...scriptRanges.map((range) => range.start)),
          end: Math.max(...scriptRanges.map((range) => range.end)),
        }
      : null;
    return {
      resultId: event.resultId,
      revision: event.revision,
      state: event.state,
      evidenceEnd,
      evidenceState,
      status: alignment.status,
      transcriptText: event.text,
      scriptRange,
      scriptRanges,
      matchRatio: alignment.matchRatio,
      matchedTokens: alignment.matches ?? 0,
      transcriptTokens: scriptTokens(event.text, this.language).length,
      segmentAudio: segmentAudio(event),
      issues,
      mappings,
    };
  }
  rebuild(fromId) {
    let cursor = 0,
      hasCursor = false,
      changed = false;
    for (const [id, event] of this.events) {
      if (id === fromId) changed = true;
      if (!changed) ({ cursor, hasCursor } = this.cursors.get(id));
      else {
        const result = this.analyze(event, cursor, hasCursor);
        this.results.set(id, result);
        if (event.state === 'final' && result.status === 'aligned') {
          cursor =
            this.script.findIndex((token) => token.end === result.scriptRanges.at(-1).end) + 1;
          hasCursor = true;
        }
        this.cursors.set(id, { cursor, hasCursor });
      }
    }
    this.cursor = cursor;
    this.hasCursor = hasCursor;
  }
  update(event) {
    const old = this.events.get(event.resultId);
    if (
      old &&
      (event.revision <= old.revision || (old.state === 'final' && event.state !== 'final'))
    )
      return this.results.get(event.resultId);
    this.events.set(event.resultId, event);
    this.rebuild(event.resultId);
    return this.results.get(event.resultId);
  }
  retract(resultId) {
    this.events.delete(resultId);
    this.results.delete(resultId);
    this.cursors.delete(resultId);
    this.rebuild(this.events.keys().next().value);
  }
  snapshots() {
    return [...this.results.values()];
  }
  preview(text) {
    return this.analyze({ text, state: 'final' }).issues;
  }
  compare(text) {
    const result = this.analyze({ text, state: 'final' });
    if (result.status === 'aligned') {
      this.cursor =
        this.script.findIndex((token) => token.end === result.scriptRanges.at(-1).end) + 1;
      this.hasCursor = true;
    }
    return result.issues;
  }
}
