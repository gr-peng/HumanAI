// Current visual advice and history events are separate: a continuing condition
// stays visible, while the repeat interval only limits new history/announcements.
export class CuePolicy {
  constructor() {
    this.snoozedUntil = 0;
    this.episodes = new Map();
    this.lastNotified = new Map();
    this.lastVoiceAt = -Infinity;
    this.paceDirection = null;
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
    let direction = null;
    if (settings.pace && pace?.reliable && Number.isFinite(pace.rate)) {
      direction =
        pace.rate > settings.maxRate ? 'fast' : pace.rate < settings.minRate ? 'slow' : null;
      // Silence cannot start a new judgement. Only keep a direction established
      // while speaking, briefly, so taking a breath does not cancel the advice.
      if (!voiceActive && (direction !== this.paceDirection || now - this.lastVoiceAt > 3))
        direction = null;
    }
    this.paceDirection = direction;
    if (direction) {
      const fast = direction === 'fast';
      candidates.push({
        id: direction,
        type: 'pace',
        priority: fast ? 3 : 2,
        title: fast ? 'Slow down ↓ · 稍慢一点' : 'Speed up ↑ · 稍快一点',
        evidence: `近 ${Math.round(pace.duration)} 秒约 ${pace.rate} ${settings.unit}，${fast ? '高于目标上限' : '低于目标下限'} ${fast ? settings.maxRate : settings.minRate}。`,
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
    if (settings.smile && face?.status === 'active' && face.remind)
      candidates.push({
        id: 'smile',
        type: 'smile',
        priority: 1,
        title: '🙂 试着微笑',
        evidence: '嘴角微笑系数连续约 2 秒较低；仅按你开启的亲和表达目标提醒，不判断情绪。',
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
        this.episodes.set(c.id, { since: now, shownAt: null, reported: false });
      const episode = this.episodes.get(c.id),
        ageSeconds = now - episode.since,
        ready = ['timer', 'head', 'smile'].includes(c.type) || ageSeconds >= 2;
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
        reason: {
          muted: '用户已暂停提醒',
          snoozed: '用户已延后提醒',
          waiting: '候选需持续至少 2 秒',
          displayed: '条件仍有效，持续显示；重复记录受提醒间隔限制',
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
    return events;
  }
}
