import { clamp } from '../shared/math.mjs';
import { sourceUiText } from '../shared/i18n.mjs';
import { paceExplanation } from './tracking.mjs';
import { drawDetections } from './detection-view.mjs';
import {
  faceBounds,
  smoothFaceBounds,
  projectFaceBounds,
  placeFaceCues,
  placeCaption,
} from './cue-position.mjs';
export const $ = (id) => document.getElementById(id);
export const format = (t) =>
  `${String(Math.floor(Math.max(0, t) / 60)).padStart(2, '0')}:${String(Math.floor(Math.max(0, t) % 60)).padStart(2, '0')}`;

export function createEmphasisView() {
  const source = $('emphasisSource'),
    card = $('emphasisCard'),
    home = card.parentElement;
  let shownText = null,
    shownResult = null,
    selected = null;
  const labels = { stress: '重读与弱读', intonation: '本句语调', rhythm: '本句节奏' };
  const node = (tag, text, className) => {
    const el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  function close(returnFocus = false) {
    const trigger = selected;
    selected?.setAttribute('aria-expanded', 'false');
    selected?.removeAttribute('aria-describedby');
    selected = null;
    card.hidden = true;
    card.classList.remove('inline');
    home.append(card);
    if (returnFocus) trigger?.focus({ preventScroll: true });
  }
  function position() {
    if (!selected || card.hidden) return;
    const bounds = source.getBoundingClientRect(),
      target = selected.getBoundingClientRect();
    // A tall inline card is part of the same scrollable text. Keep it readable
    // while its trigger scrolls away; removing it on every scroll would jump.
    if (card.classList.contains('inline')) {
      const content = card.getBoundingClientRect();
      if (content.bottom <= bounds.top || target.top >= bounds.bottom) close();
      return;
    }
    if (target.bottom <= bounds.top || target.top >= bounds.bottom) {
      close();
      return;
    }
    card.classList.remove('inline');
    card.style.width = Math.min(290, source.clientWidth - 16) + 'px';
    const height = card.offsetHeight;
    const above = target.top - bounds.top - 8,
      below = bounds.bottom - target.bottom - 8;
    if (height > Math.max(above, below)) {
      card.classList.add('inline');
      card.style.left = card.style.top = '';
      return;
    }
    card.style.left =
      clamp(target.left - bounds.left, 6, source.clientWidth - card.offsetWidth - 8) + 'px';
    card.style.top =
      (below >= height
        ? target.bottom - bounds.top + source.scrollTop + 6
        : target.top - bounds.top + source.scrollTop - height - 6) + 'px';
  }
  function choose(button, quote, advice) {
    close();
    selected = button;
    button.setAttribute('aria-expanded', 'true');
    button.setAttribute('aria-describedby', 'emphasisCard');
    $('emphasisQuote').textContent = quote;
    $('emphasisAdvice').replaceChildren(
      ...advice.map((suggestion) => {
        const group = node('span', '', 'emphasis-card-group');
        group.dataset.kind = suggestion.kind;
        group.append(
          node('strong', labels[suggestion.kind]),
          node('span', '理由：' + suggestion.reason),
          node('span', '可尝试：' + suggestion.delivery, 'emphasis-delivery'),
        );
        return group;
      }),
    );
    button.after(card);
    card.hidden = false;
    position();
  }
  $('closeEmphasis').onclick = () => close(true);
  source.addEventListener('scroll', position);
  home.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && selected) {
      event.preventDefault();
      close(true);
    }
  });
  document.addEventListener('click', (event) => {
    if (selected && !card.contains(event.target) && !selected.contains(event.target)) close();
  });
  new ResizeObserver(() => {
    card.classList.remove('inline');
    position();
  }).observe(source);
  function render(coach) {
    const suggestions = coach.result?.suggestions || [];
    const stressCount = suggestions.filter((s) => s.kind === 'stress').length;
    const sentenceCount = suggestions.length - stressCount;
    const messages = {
      'no-script': '可选讲稿；也可直接开始脱稿练习。',
      'local-demo': '演示稿已就绪，可开始字幕对照。',
      ready: '准备分析讲稿…',
      loading: '正在逐句生成表达建议，可直接开始练习。',
    };
    const message =
      coach.status === 'complete'
        ? (suggestions.length
            ? `${stressCount}处重弱读 · ${sentenceCount}条语调/节奏建议`
            : '未生成具体表达建议；你仍可自主选择读法。') +
          (coach.result.rejected
            ? ' ' + coach.result.rejected + '条引用或重复建议未通过校验。'
            : '')
        : messages[coach.status] || coach.message;
    if ($('emphasisStatus').textContent !== message) $('emphasisStatus').textContent = message;
    if (shownText === coach.text && shownResult === coach.result) return;
    const top = shownText === coach.text ? source.scrollTop : 0;
    close();
    shownText = coach.text;
    shownResult = coach.result;
    const content = document.createDocumentFragment();
    let cursor = 0;
    for (const sentence of coach.result?.sentences || []) {
      content.append(document.createTextNode(coach.text.slice(cursor, sentence.start)));
      const row = node('span', '', 'emphasis-sentence');
      row.dataset.sentenceId = sentence.id;
      const advice = suggestions.filter((s) => s.sentenceId === sentence.id);
      const sentenceAdvice = advice
        .filter((s) => s.kind !== 'stress')
        .sort((a, b) => (a.kind === 'intonation' ? -1 : b.kind === 'intonation' ? 1 : 0));
      let at = sentence.start;
      for (const suggestion of advice.filter((s) => s.kind === 'stress')) {
        row.append(document.createTextNode(coach.text.slice(at, suggestion.script.start)));
        const button = node('button', suggestion.script.text, 'emphasis-mark');
        button.type = 'button';
        button.dataset.focusId = suggestion.id;
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-controls', 'emphasisCard');
        button.setAttribute('aria-label', suggestion.script.text + '，查看重弱读与本句建议');
        button.onclick = () =>
          choose(button, suggestion.script.text, [suggestion, ...sentenceAdvice]);
        row.append(button);
        at = suggestion.script.end;
      }
      row.append(document.createTextNode(coach.text.slice(at, sentence.end)));
      if (sentenceAdvice.length) {
        // A CSS label keeps controls out of the original text and copied script.
        const button = node('button', '', 'emphasis-sentence-button');
        button.type = 'button';
        button.dataset.label = sentenceAdvice
          .map((s) => (s.kind === 'rhythm' ? '节奏' : '语调'))
          .join('·');
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-controls', 'emphasisCard');
        button.setAttribute(
          'aria-label',
          '查看本句' + button.dataset.label + '建议：' + sentence.text,
        );
        button.onclick = () => choose(button, sentence.text, sentenceAdvice);
        row.append(button);
      }
      content.append(row);
      cursor = sentence.end;
    }
    content.append(document.createTextNode(coach.text.slice(cursor)));
    if (!coach.text)
      content.append(node('p', '导入英文 TXT 或 DOCX，原稿会显示在这里。', 'small-muted'));
    source.replaceChildren(content);
    source.scrollTop = top;
  }
  return { render };
}

// Rehearsal-only presentation. It reads the current session and device state;
// acquisition, cancellation, cue scheduling and session transitions remain in app.mjs.
export function createRehearsalView({
  session,
  now,
  settings,
  camera,
  audio,
  recordSettings,
  onSettingsChange = () => {},
}) {
  let smoothedFace = null,
    faceAt = null,
    cueSide = null;

  const activeCues = () => (visualEnabled() ? session.policy.active || [] : []);

  function drawPose(points) {
    const s = settings(),
      debug = s.showDetection && camera.active;
    const poseFresh =
      camera.active &&
      (debug
        ? performance.now() - session.diagnostics.inputs.pose?.at < 1000
        : now() - session.poseAt < 1);
    const showBody = poseFresh && (debug || activeCues().some((cue) => cue.type === 'posture'));
    const faceFresh =
      debug &&
      session.faceState.status === 'active' &&
      performance.now() - session.faceState.at < 1000;
    drawDetections($('skeleton'), $('cameraVideo'), {
      posePoints: showBody ? points : null,
      poseConnections: session.diagnostics.inputs.pose?.poseConnections || [],
      facePoints: faceFresh ? session.faceState.points : null,
      faceConnections: session.faceState.faceConnections || [],
    });
  }

  function visualEnabled() {
    return session.phase === 'active' && !session.muted && now() >= session.policy.snoozedUntil;
  }

  function drawOverlays() {
    const cues = activeCues(),
      pace = cues.find((cue) => cue.type === 'pace'),
      freshFace =
        camera.active &&
        session.phase === 'active' &&
        session.faceState.status === 'active' &&
        performance.now() - session.faceState.at < 1000,
      currentFace = freshFace ? faceBounds(session.faceState.points) : null;
    if (!currentFace) {
      smoothedFace = null;
      faceAt = null;
      cueSide = null;
    } else if (faceAt !== session.faceState.at) {
      smoothedFace = smoothFaceBounds(smoothedFace, currentFace);
      faceAt = session.faceState.at;
    }
    $('paceCue').hidden = !pace;
    if (pace) $('paceCue').textContent = pace.id === 'fast' ? 'Slow down ↓' : 'Speed up ↑';
    $('smileCue').hidden = !currentFace || !cues.some((cue) => cue.type === 'smile');
    $('toneCue').hidden = !cues.some((cue) => cue.id === 'flat');
    $('faceCues').hidden = !pace && $('smileCue').hidden && $('toneCue').hidden;
    const cueDock = $('cueDock'),
      stack = $('faceCues');
    if (stack.parentElement === cueDock) $('headCue').parentElement.append(stack);
    cueDock.hidden = true;
    $('headCue').hidden = !session.headState || !cues.some((cue) => cue.type === 'head');
    // SVG does not reflect .hidden like an HTMLElement; update the attribute.
    $('idealPose').toggleAttribute(
      'hidden',
      !session.lastPoints || !cues.some((cue) => cue.type === 'posture'),
    );

    const stage = $('skeleton').closest('.stage'),
      rect = stage.getBoundingClientRect(),
      video = $('cameraVideo'),
      ratio = Math.min(
        rect.width / (video.videoWidth || 640),
        rect.height / (video.videoHeight || 480),
      );
    const w = (video.videoWidth || 640) * ratio,
      h = (video.videoHeight || 480) * ratio,
      ox = (rect.width - w) / 2,
      oy = (rect.height - h) / 2,
      face = projectFaceBounds(
        smoothedFace,
        video.videoWidth,
        video.videoHeight,
        rect.width,
        rect.height,
      ),
      // Smooth the anchor, but avoid the face's latest observed position too.
      observedFace = projectFaceBounds(
        currentFace,
        video.videoWidth,
        video.videoHeight,
        rect.width,
        rect.height,
      ),
      obstacles = observedFace ? [observedFace] : [];
    let top = stage.querySelector('.stage-top').getBoundingClientRect().bottom - rect.top + 12,
      bottom = stage.querySelector('.stage-bottom').getBoundingClientRect().top - rect.top - 12;
    const caption = $('liveCaption'),
      dock = $('captionDock');
    if (caption.hidden) {
      if (caption.parentElement !== stage) stage.insertBefore(caption, $('cameraEmpty'));
      dock.hidden = true;
      caption.style.top = '';
      caption.style.bottom = '';
      delete caption.dataset.placement;
    } else {
      const size = caption.getBoundingClientRect(),
        placement = placeCaption({
          bounds: { x: 12, y: top, width: rect.width - 24, height: Math.max(0, bottom - top) },
          width: size.width,
          height: size.height,
          faces: [face, observedFace],
        });
      caption.dataset.placement = placement.side;
      if (placement.side === 'dock') {
        dock.hidden = false;
        if (caption.parentElement !== dock) dock.append(caption);
        caption.style.top = '';
        caption.style.bottom = '';
      } else {
        if (caption.parentElement !== stage) stage.insertBefore(caption, $('cameraEmpty'));
        dock.hidden = true;
        caption.style.top = `${placement.y}px`;
        caption.style.bottom = 'auto';
        obstacles.push(placement);
        if (placement.side === 'top') top = placement.y + placement.height + 12;
        else bottom = placement.y - 12;
      }
      $('liveCaptionText').scrollTop = $('liveCaptionText').scrollHeight;
    }
    const bounds = { x: 12, y: top, width: rect.width - 24, height: Math.max(0, bottom - top) };
    const place = (el, x, y) => {
      const width = el.getBoundingClientRect().width,
        height = el.getBoundingClientRect().height;
      x = clamp(x, bounds.x, Math.max(bounds.x, bounds.x + bounds.width - width));
      y = clamp(y, bounds.y, Math.max(bounds.y, bounds.y + bounds.height - height));
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      return { x, y, width, height };
    };
    if (!$('headCue').hidden && session.headState) {
      const el = $('headCue'),
        size = el.getBoundingClientRect();
      obstacles.push(
        place(
          el,
          ox + (1 - session.headState.x) * w - size.width / 2,
          (face ? face.y : oy + session.headState.y * h) - size.height - 12,
        ),
      );
    }
    const shoulders = [session.lastPoints?.[11], session.lastPoints?.[12]];
    if (!$('idealPose').hasAttribute('hidden') && shoulders.every(Boolean)) {
      const x = (shoulders[0].x + shoulders[1].x) / 2,
        y = (shoulders[0].y + shoulders[1].y) / 2;
      const el = $('idealPose'),
        bodyTop = Math.max(face ? face.y + face.height + 8 : bounds.y, oy + y * h - 45),
        bodyHeight = Math.min(170, bounds.height, Math.max(60, bottom - bodyTop));
      el.style.height = `${bodyHeight}px`;
      el.style.width = `${(bodyHeight * 110) / 170}px`;
      obstacles.push(place(el, ox + (1 - x) * w - el.getBoundingClientRect().width / 2, bodyTop));
    }
    if (!$('faceCues').hidden) {
      const el = $('faceCues'),
        size = el.getBoundingClientRect(),
        position = placeFaceCues({
          face,
          bounds,
          width: size.width,
          height: size.height,
          previousSide: cueSide,
          obstacles,
          allowDock: !$('toneCue').hidden,
        });
      if (position.side === 'dock') {
        cueDock.hidden = false;
        cueDock.append(el);
        el.style.left = el.style.top = '';
      } else {
        el.style.left = `${position.x}px`;
        el.style.top = `${position.y}px`;
      }
      el.dataset.placement = position.side;
      cueSide = position.side;
    }
  }

  function renderPhase() {
    const running = ['starting', 'active'].includes(session.phase),
      busy = ['starting', 'active', 'finishing'].includes(session.phase);
    $('start').hidden = busy;
    $('rehearsalDemo').hidden = busy;
    $('stop').hidden = !busy;
    $('stop').disabled = session.phase === 'finishing';
    $('stop').textContent =
      session.phase === 'starting'
        ? '取消启动'
        : session.phase === 'finishing'
          ? '正在完成识别…'
          : '■ 结束练习';
    $('sessionSettings').disabled = busy;
    $('scriptControls').disabled = busy;
    $('scriptLocked').hidden = !busy;
    $('snooze').disabled = !running;
    $('recalibrate').disabled = !camera.active;
    $('sessionState').textContent = {
      idle: '准备开始',
      starting: '正在连接设备',
      active: '练习进行中',
      finishing: '设备已关闭 · 整理中',
      finished: '这一轮已完成',
    }[session.phase];
    $('stateDot').style.background = running ? '#639148' : '#9aaa9f';
    $('liveDot').style.background = camera.active || audio.active ? '#c5df93' : '#9aaa9f';
    $('stageLabel').textContent = running
      ? session.sampleReplay
        ? '演示样片播放中'
        : '正在练习 · 本机处理'
      : session.phase === 'finished'
        ? '本轮练习已结束'
        : '练习空间';
    $('start').innerHTML =
      session.phase === 'finished'
        ? '<span aria-hidden="true">↻</span> 开始新一轮'
        : '<span aria-hidden="true">▶</span> 开始练习';
  }

  function renderReview() {
    $('asrBadge').textContent = '识别结束';
    $('emptyTitle').textContent = '这一轮，辛苦了。';
    $('emptyText').textContent = '摄像头与麦克风已关闭。回看下面的记录，再选一个小目标练习。';
    $('cameraEmpty').hidden = false;
    $('captureLabel').textContent = '设备已释放';
    $('review').hidden = false;
    const summary = session.pace.summary();
    const stat = $('reviewStats');
    stat.replaceChildren();
    for (const [value, label] of [
      [format(session.endTime), '练习时长'],
      [summary.reliable ? summary.rate : '—', '整轮平均词/分 · 含停顿'],
      [session.cues.length, '收到的提醒'],
    ]) {
      const box = document.createElement('div'),
        strong = document.createElement('strong'),
        span = document.createElement('span');
      strong.textContent = value;
      span.textContent = label;
      box.append(strong, span);
      stat.append(box);
    }
    $('reviewNote').textContent =
      (summary.reliable
        ? `按麦克风音频的 ${summary.duration.toFixed(1)} 秒、${summary.units} 个计数词计算，包含停顿。`
        : `整轮语速暂不可用：${paceExplanation(summary)}。`) +
      '语速受转写错误影响；没有提醒不等于表现正常。记录不包含录音录像。';
    const samples = session.metricHistory;
    const values = samples.filter(
      (m) => Number.isFinite(m.trendRate) && Number.isFinite(m.trendWindowEnd),
    );
    $('reviewTrend').hidden = !values.length;
    if (values.length) {
      const ceiling =
        Math.ceil(Math.max(settings().maxRate, ...values.map((m) => m.trendRate)) / 50) * 50 || 50;
      let penDown = false;
      const path = samples
        .map((m) => {
          if (!Number.isFinite(m.trendRate) || !Number.isFinite(m.trendWindowEnd)) {
            penDown = false;
            return '';
          }
          const x = 8 + (m.trendWindowEnd / Math.max(1, session.endTime)) * 584;
          const y = 112 - (m.trendRate / ceiling) * 100;
          const command = `${penDown ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
          penDown = true;
          return command;
        })
        .join(' ');
      $('reviewTrendLine').setAttribute('d', path);
      $('reviewTrendLabel').textContent =
        `30秒趋势 · 含停顿 · 纵轴 0–${ceiling} 词/分，横轴为音频时间 00:00–${format(session.endTime)}；各点位于统计区间末端，空白处无可靠数据。`;
    }
  }

  function appendCue(cue) {
    $('cueCount').textContent = `${session.cues.length} 条提醒`;
    $('historyEmpty').hidden = true;
    const item = document.createElement('li'),
      time = document.createElement('time'),
      content = document.createElement('div'),
      title = document.createElement('strong'),
      evidence = document.createElement('p'),
      feedback = document.createElement('div');
    time.textContent = format(cue.time);
    content.className = 'history-content';
    title.textContent = cue.title;
    evidence.textContent = cue.evidence;
    feedback.className = 'feedback';
    for (const [value, label] of [
      ['helpful', '有帮助'],
      ['incorrect', '检测有误'],
      ['intentional', '这是有意的'],
    ]) {
      const button = document.createElement('button');
      button.textContent = label;
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => {
        cue.feedback = cue.feedback === value ? null : value;
        cue.feedbackAt = now();
        for (const b of feedback.children) {
          const selected = b === button && cue.feedback === value;
          b.classList.toggle('selected', selected);
          b.setAttribute('aria-pressed', String(selected));
        }
      });
      feedback.append(button);
    }
    const disable = document.createElement('button');
    disable.textContent = '本轮不再提醒这类';
    disable.addEventListener('click', () => {
      const id = {
        pace: 'goalPace',
        posture: 'goalPose',
        timer: 'goalTime',
        voice: 'goalVoice',
        head: 'goalHead',
        smile: 'goalSmile',
      }[cue.type];
      $(id).checked = false;
      recordSettings();
      onSettingsChange();
      disable.textContent = '已关闭此类提醒';
      disable.disabled = true;
    });
    feedback.append(disable);
    content.append(title, evidence, feedback);
    item.append(time, content);
    $('history').prepend(item);
  }

  function renderFaceStatus(s) {
    $('faceStatus').textContent =
      !s.smile && !s.showDetection && !s.pace
        ? '表情提醒未开启'
        : session.faceState.status === 'loading'
          ? '加载本地表情模型…'
          : session.faceState.status === 'error'
            ? '表情模型不可用，可关闭后重试'
            : session.faceState.status === 'missing'
              ? '脸部不清晰 · 语速提示使用固定位置'
              : session.faceState.status === 'active'
                ? s.smile
                  ? session.expressionState.reason || '正在观察画面中的表情变化'
                  : s.showDetection
                    ? '显示检测结果 · 表情提醒未开启'
                    : '仅用于提示定位 · 表情提醒未开启'
                : session.phase === 'active' && s.smile && !camera.active
                  ? '摄像头未开启，暂无法判断表情变化'
                  : '开始练习后启用';
  }

  function renderMetrics(t, s, p, validPose) {
    const live = ['starting', 'active'].includes(session.phase);
    $('elapsed').textContent = format(session.phase === 'finishing' ? session.endTime : t);
    $('remaining').textContent = format(s.duration * 60 - t);
    $('durationTag').textContent = `${s.duration} 分钟`;
    $('timeFill').style.width = `${clamp((t / (s.duration * 60)) * 100, 0, 100)}%`;
    $('timeDetail').textContent =
      t >= s.duration * 60
        ? `已超过计划 ${format(t - s.duration * 60)}`
        : t > 0
          ? '留一些时间，给结尾和停顿'
          : '按自己的节奏开始';
    $('rateUnit').textContent = '词 / 分钟';
    $('settingUnit').textContent = s.unit;
    const scale = 300;
    $('targetZone').style.left = `${clamp((s.minRate / scale) * 100, 0, 98)}%`;
    $('targetZone').style.width =
      `${clamp(((s.maxRate - s.minRate) / scale) * 100, 1, 100 - (s.minRate / scale) * 100)}%`;
    $('rate').textContent = p.reliable ? p.rate : '—';
    $('rateMarker').hidden = !p.reliable;
    $('rateMarker').style.left = `${clamp(((p.rate || 0) / scale) * 100, 0, 99)}%`;
    $('rateDetail').textContent = p.reliable
      ? `${live ? '已确认' : '本轮最后已确认'} ${Math.round(p.duration)} 秒 · 含停顿 · 数据落后 ${p.age.toFixed(1)} 秒${p.canCue ? '' : ` · ${paceExplanation(p)}`}`
      : paceExplanation(p);
    $('rateTrend').textContent = p.trendReliable
      ? `已确认 ${Math.round(p.trendDuration)} 秒趋势：${p.trendRate} 词/分（含停顿）· 落后 ${p.trendAge.toFixed(1)} 秒`
      : `30秒趋势：${paceExplanation({ reason: p.trendReason })}`;
    $('cameraEmpty').hidden = camera.active;
    $('recalibrate').disabled = !camera.active;
    if (!camera.active) {
      if (session.phase === 'active' && audio.active) {
        $('emptyTitle').textContent = '仅音频练习';
        $('emptyText').textContent = '摄像头未连接；有效的语速建议会显示在此区域。';
      }
      $('poseValue').textContent = '未检测';
      $('poseDetail').textContent =
        session.phase === 'finished' ? '设备已关闭' : '开始后自然站立或坐好 3 秒';
      $('calibrationFill').style.width = '0%';
    } else if (!validPose?.valid) {
      $('poseValue').textContent = '等待入镜';
      $('poseDetail').textContent = '请让双肩清晰可见 · 暂停姿态提醒';
      $('calibrationFill').style.width = '0%';
    } else if (!validPose.calibrated) {
      $('poseValue').textContent = '校准中';
      $('poseDetail').textContent = '保持自然姿态约 3 秒';
      $('calibrationFill').style.width = `${validPose.progress * 100}%`;
    } else {
      $('poseValue').textContent =
        validPose.span < 4 ? '观察中' : validPose.sway ? '有些晃动' : '相对稳定';
      $('poseDetail').textContent =
        validPose.span < 4
          ? '正在积累动作轨迹'
          : `横向幅度约 ${Math.round(validPose.range * 100)}% 肩宽 · ${validPose.upperOnly ? '上半身' : '肩髋入镜'}`;
      $('calibrationFill').style.width = '100%';
    }
    $('framing').textContent = camera.active
      ? validPose?.calibrated
        ? '姿态基线已校准 · 镜像预览'
        : '保持肩部清晰入镜 · 自动校准'
      : '保持肩部入镜 · 光线充足';
    $('captureLabel').textContent = audio.active
      ? session.sampleReplay
        ? '样片音频'
        : session.voiceActive
          ? '正在听你说话'
          : '麦克风已连接'
      : camera.active
        ? '摄像头已连接'
        : session.phase === 'finished'
          ? '设备已释放'
          : '设备尚未开启';
  }

  function renderCueCard(t, live) {
    const snoozed = t < session.policy.snoozedUntil;
    const fresh =
      live &&
      !session.muted &&
      !snoozed &&
      session.currentCue &&
      (session.policy.active || []).some((cue) => cue.id === session.currentCue.id);
    const voice = live && activeCues().find((cue) => cue.type === 'voice');
    $('voiceCue').hidden = !voice || (fresh && session.currentCue.id === voice.id);
    if (!$('voiceCue').hidden) {
      $('voiceCueTitle').textContent = voice.title;
      $('voiceCueEvidence').textContent = voice.evidence;
    }
    $('cueCard').classList.toggle('has-cue', !!fresh);
    const cue = session.currentCue;
    const title = session.muted
      ? '提醒已暂停'
      : snoozed
        ? `${Math.ceil(session.policy.snoozedUntil - t)} 秒后恢复提醒`
        : fresh
          ? cue.type === 'pace'
            ? cue.id === 'fast'
              ? 'Slow down ↓'
              : 'Speed up ↑'
            : cue.title
          : session.phase === 'finished'
            ? '练习结束'
            : live
              ? '暂无提醒'
              : '等待开始';
    if (sourceUiText($('cueTitle')) !== title) $('cueTitle').textContent = title;
    $('cueCategory').textContent = fresh
      ? {
          pace: '语速节奏',
          posture: '身体稳定',
          timer: '时间提醒',
          voice: '语调与流畅度',
          head: '头部姿态',
          smile: '表情变化',
        }[session.currentCue.type]
      : '实时提醒';
    $('cueEvidence').textContent = fresh
      ? session.currentCue.evidence
      : session.muted
        ? '摄像头和麦克风仍按当前设置工作，结束后可以查看记录。'
        : snoozed
          ? '检测继续进行，暂时不出现建议。'
          : '有可靠、持续的信号时，才会出现一条简短建议。';
  }
  const captionResize = new ResizeObserver(drawOverlays);
  captionResize.observe($('cameraVideo').closest('.stage'));
  captionResize.observe($('liveCaptionText'));

  return {
    drawPose,
    drawOverlays,
    renderPhase,
    renderReview,
    appendCue,
    renderFaceStatus,
    renderMetrics,
    renderCueCard,
  };
}
