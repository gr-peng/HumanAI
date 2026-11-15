// Rehearsal-only reminder policy. Existing thresholds and scheduling are preserved.
export class CuePolicy {
  constructor() {
    this.last = -Infinity;
    this.snoozedUntil = 0;
    this.firstSeen = new Map();
    this.sentTime = false;
  }
  snooze(now, seconds = 30) {
    this.snoozedUntil = now + seconds;
  }
  choose({ now, pace, pose, voiceActive, settings, enabled = true, extraCandidates = [] }) {
    const candidates = [...extraCandidates];
    if (settings.pace && pace?.reliable) {
      if (pace.rate > settings.maxRate)
        candidates.push({
          id: 'fast',
          type: 'pace',
          priority: 3,
          title: '稍慢一点，留出理解的空间',
          evidence: `近 ${Math.round(pace.duration)} 秒约 ${pace.rate} ${settings.unit}，高于目标上限 ${settings.maxRate}。`,
        });
      else if (pace.rate < settings.minRate && voiceActive)
        candidates.push({
          id: 'slow',
          type: 'pace',
          priority: 2,
          title: '可以稍微加快节奏',
          evidence: `近 ${Math.round(pace.duration)} 秒约 ${pace.rate} ${settings.unit}，低于目标下限 ${settings.minRate}。`,
        });
    }
    if (settings.posture && pose?.valid && pose.calibrated && pose.sway)
      candidates.push({
        id: 'sway',
        type: 'posture',
        priority: 2,
        title: '试着让身体稳定一些',
        evidence: `近 ${Math.round(pose.span)} 秒检测到反复横向移动，幅度约为肩宽的 ${Math.round(pose.range * 100)}%。有意移动可忽略。`,
      });
    if (settings.timer && !this.sentTime && now >= settings.duration * 60 - 30)
      candidates.push({
        id: 'time',
        type: 'timer',
        priority: 4,
        title:
          now >= settings.duration * 60 ? '已到计划时间，可以收束了' : '还剩约 30 秒，准备收束',
        evidence: `本轮计划 ${settings.duration} 分钟。`,
      });
    const ids = new Set(candidates.map((c) => c.id));
    for (const key of this.firstSeen.keys()) if (!ids.has(key)) this.firstSeen.delete(key);
    for (const c of candidates) if (!this.firstSeen.has(c.id)) this.firstSeen.set(c.id, now);
    if (!enabled || now < this.snoozedUntil || now - this.last < settings.cooldown) return null;
    const ready = candidates.filter(
      (c) =>
        c.type === 'timer' ||
        (now - this.firstSeen.get(c.id) >= 2 &&
          (!voiceActive || now - this.firstSeen.get(c.id) >= 10)),
    );
    const cue = ready.sort((a, b) => b.priority - a.priority)[0];
    if (!cue) return null;
    this.last = now;
    this.firstSeen.delete(cue.id);
    if (cue.type === 'timer') this.sentTime = true;
    return { ...cue, time: now, feedback: null };
  }
}
