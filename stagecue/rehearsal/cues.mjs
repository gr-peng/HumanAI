// Current visual advice and history events are separate: a continuing condition
// stays visible, while the repeat interval only limits new history/announcements.
export class CuePolicy {
  constructor() {
    this.snoozedUntil = 0;
    this.episodes = new Map();
    this.lastNotified = new Map();
    this.lastVoiceAt = -Infinity;
    this.paceDirection = null;
    this.paceTargets = '';
    this.sentTime = false;
    this.timerUntil = -Infinity;
    this.active = [];
    this.decisions = [];
  }
  snooze(now, seconds = 30) {
    this.snoozedUntil = now + seconds;
  }
  update({
    now,
    pace,
    pose,
    face,
    voiceActive = false,
    settings,
    enabled = true,
    extraCandidates = [],
  }) {
    const candidates = extraCandidates.filter((c) => settings[c.type]);
    if (voiceActive) this.lastVoiceAt = now;
    const targets = `${settings.minRate}:${settings.maxRate}`;
    if (targets !== this.paceTargets) this.paceDirection = null;
    this.paceTargets = targets;
    let direction = null;
    const recent = pace?.fast;
    const hadFast = this.episodes.has('fast');
    const waitingForWords = recent?.evidenceState === 'waiting-new-words';
    const slowContradicted =
      recent?.reliable &&
      (recent.rate >= settings.minRate + 5 || recent.tailRate >= settings.minRate + 5);
    let confirmation = null;
    let fastNotContinued = false;
    if (settings.pace) {
      const fastShown = this.paceDirection === 'fast' && this.episodes.get('fast')?.shownAt != null;
      const fastLimit = settings.maxRate + (fastShown ? -5 : 5);
      if (
        recent?.reliable &&
        recent.canCue &&
        (!waitingForWords || hadFast) &&
        Number.isFinite(recent.rate) &&
        Number.isFinite(recent.tailRate) &&
        recent.rate > fastLimit &&
        recent.tailRate > fastLimit
      )
        direction = 'fast';
      else if (
        !slowContradicted &&
        pace?.reliable &&
        pace.canCue !== false &&
        Number.isFinite(pace.rate) &&
        pace.rate < settings.minRate + (this.paceDirection === 'slow' ? 5 : -5)
      )
        direction = 'slow';
      // Silence cannot start a new judgement. Only keep a direction established
      // while speaking, briefly, so taking a breath does not cancel the advice.
      if (!voiceActive && (direction !== this.paceDirection || now - this.lastVoiceAt > 3))
        direction = null;
      const pending = this.episodes.get(direction);
      if (pending && pending.shownAt === null && (direction !== 'fast' || !waitingForWords)) {
        // Additional callbacks may still describe the old phrase. Confirm
        // with the newly covered audio interval itself, using the same half-open
        // onset count as the displayed metrics. Revisions before this anchor,
        // multi-word entries and words sharing the right onset cannot inflate it.
        const onsets = (recent?.onsets || []).filter(
          (point) => point.start >= pending.evidenceEnd - 1e-7,
        );
        const start = onsets[0]?.start;
        const duration = recent?.end - start;
        const minimumSeconds = direction === 'fast' ? 0.75 : 2;
        if (duration >= minimumSeconds - 1e-7 && recent.wordCount > pending.evidenceWordCount) {
          const units = onsets
            .filter((point) => point.start < recent.end - 1e-7)
            .reduce((sum, point) => sum + point.units, 0);
          confirmation = { start, end: recent.end, duration, units, rate: (units * 60) / duration };
          if (direction === 'fast' && confirmation.rate <= settings.maxRate + 5) {
            direction = null;
            fastNotContinued = true;
          }
        }
      }
    }
    this.paceDirection = direction;
    if (direction) {
      const fast = direction === 'fast';
      const metric = fast ? recent : pace;
      const interval =
        Number.isFinite(metric.windowStart) && Number.isFinite(metric.end)
          ? `${metric.windowStart.toFixed(1)}–${metric.end.toFixed(1)} 秒片段`
          : '已确认片段';
      candidates.push({
        id: direction,
        type: 'pace',
        priority: fast ? 3 : 2,
        title: fast ? 'Slow down ↓ · 稍慢一点' : 'Speed up ↑ · 稍快一点',
        evidenceStart: metric.windowStart,
        evidenceEnd: metric.end,
        evidenceAge: metric.age,
        evidenceWordCount: recent?.wordCount,
        evidenceState: fast ? recent.evidenceState : 'fresh',
        confirmation,
        evidence: `${interval}，${metric.duration.toFixed(1)} 秒约 ${metric.rate} ${settings.unit}（含停顿，数据距当前 ${(metric.age ?? 0).toFixed(1)} 秒）。${fast ? `${waitingForWords ? '等待下一批稳定词，已有片段仍支持偏快' : '近期与末段节奏均偏快'}，参考上限 ${settings.maxRate}；首次还需新增词区间继续偏快，恢复正常或证据过期后撤下` : `参考下限 ${settings.minRate}；首次还需至少 2 秒新增稳定词区间继续偏慢，近期节奏恢复或整体回到 ${settings.minRate + 5} 以上撤下`}。`,
      });
    }
    if (settings.posture && pose?.valid && pose.calibrated) {
      if (pose.sway)
        candidates.push({
          id: 'sway',
          type: 'posture',
          priority: 2,
          title: '试着让身体稳定一些',
          evidence: `近 ${Math.round(pose.span)} 秒检测到反复横向移动，幅度约为肩宽的 ${Math.round(pose.range * 100)}%。有意移动可忽略。`,
        });
      else if (pose.lean > 12)
        candidates.push({
          id: 'lean',
          type: 'posture',
          priority: 2,
          title: '试着回到自然站姿',
          evidence: `躯干相对基线偏离约 ${Math.round(pose.lean)}°。有意倾身可忽略。`,
        });
    }
    if (settings.smile && face?.status === 'active' && face.expression?.remind)
      candidates.push({
        id: 'smile',
        type: 'smile',
        priority: 1,
        title: '试着让表情更生动一点 💡',
        ruleVersion: 'expression-variation-visual-v3',
        evidence: `近期约 ${Math.round(face.expression.lowVariationMs / 1000)} 秒有效观察中，可比较的表情变化较少；仅描述当前片段，不判断情绪或整场表现。`,
      });
    if (
      settings.timer &&
      now >= settings.duration * 60 - 30 &&
      (!this.sentTime || now < this.timerUntil)
    )
      candidates.push({
        id: 'time',
        type: 'timer',
        priority: 4,
        title:
          now >= settings.duration * 60 ? '已到计划时间，可以收束了' : '还剩约 30 秒，准备收束',
        evidence: `本轮计划 ${settings.duration} 分钟。`,
      });

    // One suggestion per type; different types never queue behind each other.
    const byType = new Map();
    for (const candidate of candidates.sort((a, b) => b.priority - a.priority))
      if (!byType.has(candidate.type)) byType.set(candidate.type, candidate);
    const selected = [...byType.values()];
    const ids = new Set(selected.map((c) => c.id));
    for (const id of this.episodes.keys()) if (!ids.has(id)) this.episodes.delete(id);
    this.active = [];
    this.decisions = [];
    const events = [];
    for (const c of selected) {
      if (!this.episodes.has(c.id))
        this.episodes.set(c.id, {
          since: now,
          shownAt: null,
          reported: false,
          evidenceEnd: c.id === 'slow' ? recent?.end : c.evidenceEnd,
          evidenceWordCount: c.evidenceWordCount,
        });
      const episode = this.episodes.get(c.id),
        ageSeconds = now - episode.since,
        ready =
          c.id === 'fast'
            ? ageSeconds >= 0.75 &&
              (episode.shownAt !== null ||
                (voiceActive &&
                  recent.canStart &&
                  c.evidenceWordCount > episode.evidenceWordCount &&
                  confirmation !== null &&
                  confirmation.rate > settings.maxRate + 5))
            : c.confirmed === true ||
              c.id === 'flat' ||
              ['timer', 'head', 'smile'].includes(c.type) ||
              (ageSeconds >= 2 &&
                (c.type !== 'pace' ||
                  episode.shownAt !== null ||
                  (voiceActive &&
                    pace.canStart &&
                    recent?.wordCount > episode.evidenceWordCount &&
                    confirmation !== null &&
                    confirmation.rate < settings.minRate - 5)));
      const status = !enabled
        ? 'muted'
        : now < this.snoozedUntil
          ? 'snoozed'
          : !ready
            ? 'waiting'
            : 'displayed';
      this.decisions.push({
        id: c.id,
        type: c.type,
        ageSeconds,
        status,
        evidence: c.evidence,
        evidenceState: c.evidenceState,
        confirmation: c.confirmation,
        reason: {
          muted: '用户已暂停提醒',
          snoozed: '用户已延后提醒',
          waiting:
            c.id === 'fast'
              ? waitingForWords
                ? '等待下一批稳定词，候选保留；尚不能首次显示'
                : '近期偏快需持续 0.75 秒，新增稳定词区间也需继续偏快'
              : c.id === 'slow' && ageSeconds >= 2
                ? '等待至少 2 秒的新增稳定词区间继续偏慢，静音不首次显示'
                : '候选需持续至少 2 秒',
          displayed:
            c.id === 'fast' && waitingForWords
              ? '等待下一批稳定词，已有偏快证据尚未过期'
              : '条件仍有效，持续显示；重复记录受提醒间隔限制',
        }[status],
      });
      if (status !== 'displayed') continue;
      episode.shownAt ??= now;
      const cue = { ...c, time: episode.shownAt, feedback: null };
      this.active.push(cue);
      if (!episode.reported) {
        episode.reported = true;
        if (now - (this.lastNotified.get(c.id) ?? -Infinity) >= settings.cooldown) {
          events.push({ ...cue, time: now });
          this.lastNotified.set(c.id, now);
        }
      }
      if (c.type === 'timer' && !this.sentTime) {
        this.sentTime = true;
        this.timerUntil = now + 8;
      }
    }
    // Keep recovery and expiry visible to diagnostics even after their candidate
    // has been removed. Waiting is not recovery, and cannot create an episode.
    if (settings.pace && slowContradicted && pace?.canCue && pace.rate < settings.minRate - 5) {
      const reason = `已确认区间约 ${pace.rate} ${settings.unit}，但近期约 ${recent.rate}、末段约 ${recent.tailRate}；较新节奏不支持偏慢，暂不建议加快。`;
      this.decisions.push({
        id: 'slow',
        type: 'pace',
        status: 'unmet',
        evidenceState: 'direction-conflict',
        ageSeconds: 0,
        reason,
        evidence: reason,
      });
    }
    if (settings.pace && recent && !selected.some((candidate) => candidate.id === 'fast')) {
      let evidenceState, status, reason;
      if (fastNotContinued) {
        evidenceState = 'not-continued';
        status = 'unmet';
        reason = `新增 ${confirmation.duration.toFixed(1)} 秒稳定词区间约 ${Math.round(confirmation.rate)} ${settings.unit}，未继续偏快；旧候选已取消。`;
      } else if (recent.evidenceState === 'expired') {
        evidenceState = 'expired';
        status = 'unavailable';
        reason = '偏快证据已过期，候选已清除；等待新的稳定词';
      } else if (
        recent.reliable &&
        Number.isFinite(recent.rate) &&
        Number.isFinite(recent.tailRate)
      ) {
        const belowEntry =
          recent.rate <= settings.maxRate + 5 || recent.tailRate <= settings.maxRate + 5;
        evidenceState = belowEntry ? 'recovered' : 'waiting-new-words';
        status = belowEntry ? 'unmet' : 'waiting';
        reason = belowEntry
          ? '近期稳定词未达偏快条件，旧候选已取消'
          : '等待新的稳定词，尚未建立偏快候选';
      } else if (hadFast) {
        evidenceState = 'unavailable';
        status = 'unavailable';
        reason = '偏快数据不足或输入中断，候选已清除';
      }
      if (evidenceState)
        this.decisions.push({
          id: 'fast',
          type: 'pace',
          status,
          evidenceState,
          ageSeconds: 0,
          reason,
          evidence: reason,
          confirmation: fastNotContinued ? confirmation : null,
        });
    }
    return events;
  }
}
