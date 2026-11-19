const $ = (id) => document.getElementById(id);
export function setupCloud({ api, getJob, isBusy, lock }) {
  let configuration = null,
    current = null,
    selectedJob = null,
    dirty = false;
  const processing = (state) => ['synthesizing', 'lipsyncing', 'assembling'].includes(state);
  const message = (text) => {
    $('cloudStatus').textContent = text;
  };
  const fields = ['cloudStart', 'cloudEnd', 'cloudText', 'cloudPrevious', 'cloudNext'];
  const edit = () => ({
    start: Number($('cloudStart').value),
    end: Number($('cloudEnd').value),
    text: $('cloudText').value.trim(),
    previousText: $('cloudPrevious').value,
    nextText: $('cloudNext').value,
    uploadAuthorized: $('cloudConsent').checked,
    ownVoiceConfirmed: $('cloudOwnVoice').checked,
  });
  function updateEstimate() {
    const e = edit(),
      r = configuration?.rates;
    $('cloudEstimate').textContent = r
      ? `本次配音预留约 ¥${((((e.text.length + e.previousText.length + e.nextText.length) * r.ttsPer1k) / 1000) * 1.25).toFixed(2)}；后续口型预留约 ¥${(Math.max(0, e.end - e.start + 0.08) * r.syncPerSecond * 1.25).toFixed(2)}（按所填价格加 25% 余量）。`
      : '配置账户单价后显示费用估算。不会自动调用或重试付费服务。';
  }
  function availability() {
    const job = getJob(),
      busy = isBusy();
    $('cloudPreviewButton').disabled =
      busy ||
      !job?.analysis ||
      !configuration?.elevenConfigured ||
      !configuration?.voiceConfigured ||
      !configuration?.rates;
    $('cloudLipButton').disabled =
      busy ||
      dirty ||
      current?.state !== 'preview' ||
      !configuration?.syncConfigured ||
      !configuration?.rates;
    $('importTake').disabled = busy || !job?.analysis || !$('importTakeFile').files.length;
    for (const el of $('cloudPanel').querySelectorAll('input,textarea,select,button'))
      if (!['cloudPreviewButton', 'cloudLipButton', 'importTake'].includes(el.id))
        el.disabled = busy;
  }
  async function refresh() {
    configuration = await api('/api/repair/cloud/config');
    $('cloudConfigStatus').textContent =
      `ElevenLabs ${configuration.elevenConfigured ? '已配置' : '未配置'} · 本人音色 ${configuration.voiceConfigured ? '已配置' : '未配置'} · Sync ${configuration.syncConfigured ? '已配置' : '未配置'}。本轮预算 ¥50，订阅与请求已预留 ¥${configuration.reservedRmb.toFixed(2)}。`;
    $('cloudSubscription').value = configuration.subscriptionRmb;
    if (configuration.rates) {
      $('cloudTtsRate').value = configuration.rates.ttsPer1k;
      $('cloudSyncRate').value = configuration.rates.syncPerSecond;
    }
    updateEstimate();
    availability();
  }
  function render(state) {
    current = state;
    message(state.message || '选择一句台词，准备配音预览。');
    if (state.source !== 'import' && ['preview', 'lipsyncing', 'complete'].includes(state.state)) {
      $('cloudAudio').hidden = false;
      $('cloudAudio').src = `${state.files.preview}?v=${state.actionId}`;
    } else {
      $('cloudAudio').pause();
      $('cloudAudio').hidden = true;
    }
    if (state.state === 'complete') {
      $('cloudOutput').hidden = false;
      $('cloudVideo').src = `${state.files.video}?v=${state.actionId}`;
      $('cloudDownload').href = state.files.video;
      $('cloudDownload').textContent =
        state.source === 'import' ? '下载完整修复视频' : '下载换词与口型版本';
      $('cloudAudioDownload').href = state.files.audio;
      $('cloudReportDownload').href = state.files.report;
    }
    availability();
  }
  function invalidate() {
    dirty = true;
    $('cloudAudioApproved').checked = false;
    $('cloudAudio').pause();
    $('cloudAudio').hidden = true;
    $('cloudVideo').pause();
    $('cloudOutput').hidden = true;
    message('台词或选区已修改，请生成新的配音预览。');
    updateEstimate();
    availability();
  }
  const guard = (fn) => async () => {
    try {
      await fn();
    } catch (error) {
      message(error.message);
    } finally {
      availability();
    }
  };
  $('saveCloudKeysOnly').onclick = guard(async () => {
    const body = {
      credentialsOnly: true,
      elevenKey: $('elevenKey').value,
      syncKey: $('syncKey').value,
      voiceId: $('voiceId').value,
    };
    try {
      await api('/api/repair/cloud/credentials', 'POST', body);
      message('密钥已存入本机服务内存。生成保持关闭，待本人音色和费用配置完成。');
    } finally {
      $('elevenKey').value = '';
      $('syncKey').value = '';
      $('voiceId').value = '';
    }
    await refresh();
  });
  $('saveCloudConfig').onclick = guard(async () => {
    const body = {
      elevenKey: $('elevenKey').value,
      syncKey: $('syncKey').value,
      voiceId: $('voiceId').value,
      ttsPer1k: $('cloudTtsRate').value,
      syncPerSecond: $('cloudSyncRate').value,
      subscriptionRmb: $('cloudSubscription').value,
      pricesConfirmed: $('cloudPricesConfirmed').checked,
    };
    try {
      await api('/api/repair/cloud/credentials', 'POST', body);
      message('配置已保存在本机服务内存中。尚未上传内容或产生 API 调用。');
    } finally {
      $('elevenKey').value = '';
      $('syncKey').value = '';
      $('voiceId').value = '';
    }
    await refresh();
  });
  $('forgetCloudConfig').onclick = guard(async () => {
    await api('/api/repair/cloud/credentials', 'POST', { clear: true });
    await refresh();
    message('密钥和音色配置已从内存清除。预算预留记录保留。');
  });
  for (const id of fields) $(id).addEventListener('input', invalidate);
  $('cloudPickStart').onclick = () => {
    $('cloudStart').value = $('original').currentTime.toFixed(2);
    $('cloudStart').dispatchEvent(new Event('input'));
  };
  $('cloudPickEnd').onclick = () => {
    $('cloudEnd').value = $('original').currentTime.toFixed(2);
    $('cloudEnd').dispatchEvent(new Event('input'));
  };
  async function run(stage) {
    if (isBusy()) return;
    const job = getJob();
    if (!job?.analysis) throw new Error('请先录制或导入视频');
    if (stage === 'preview' && (!$('cloudConsent').checked || !$('cloudOwnVoice').checked))
      throw new Error('请确认使用本人的音色及文本上传。');
    if (
      stage === 'lipsync' &&
      (!$('cloudAudioApproved').checked || !$('cloudVideoConsent').checked)
    )
      throw new Error('请先试听配音，再确认视频片段上传。');
    lock(true);
    availability();
    try {
      if (stage === 'preview') {
        $('cloudOutput').hidden = true;
        $('cloudVideo').pause();
        $('cloudAudio').pause();
        $('cloudAudio').hidden = true;
      }
      const data =
        stage === 'preview'
          ? edit()
          : { actionId: current.actionId, audioApproved: true, uploadAuthorized: true };
      let state = await api(`/api/repair/jobs/${job.id}/cloud/${stage}`, 'POST', data);
      dirty = false;
      while (processing(state.state)) {
        message(state.message);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        state = await api(`/api/repair/jobs/${job.id}/cloud/status`);
      }
      render(state);
      await refresh();
    } finally {
      lock(false);
      availability();
    }
  }
  $('cloudPreviewButton').onclick = guard(() => run('preview'));
  $('cloudLipButton').onclick = guard(() => run('lipsync'));
  $('importTakeFile').onchange = availability;
  $('importTake').onclick = guard(async () => {
    const job = getJob();
    const file = $('importTakeFile').files[0];
    if (isBusy() || !job?.analysis || !file) return;
    if (file.size > 80 * 1024 * 1024) throw new Error('替换片段最大 80 MB');
    const { start, end } = edit();
    const query = new URLSearchParams({ start, end, base: $('importTakeBase').value });
    $('cloudStatus').textContent = '正在把修复片段交给本机…';
    lock(true);
    try {
      let state = await api(`/api/repair/jobs/${job.id}/cloud/import?${query}`, 'POST', file);
      $('cloudAudio').hidden = true;
      $('cloudOutput').hidden = true;
      while (processing(state.state)) {
        message(state.message);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        state = await api(`/api/repair/jobs/${job.id}/cloud/status`);
      }
      render(state);
      if (state.state === 'complete') $('cloudOutput').scrollIntoView({ block: 'nearest' });
    } finally {
      lock(false);
    }
  });
  $('cloudAudio').addEventListener('play', () => {
    $('original').pause();
    $('result').pause();
    $('cloudVideo').pause();
  });
  $('cloudVideo').addEventListener('play', () => {
    $('original').pause();
    $('result').pause();
    $('cloudAudio').pause();
  });
  return {
    refresh,
    async restore() {
      const job = getJob();
      if (!job?.analysis) return;
      let state = await api(`/api/repair/jobs/${job.id}/cloud/status`);
      if (state.state === 'idle') return;
      if (state.edit) {
        const e = state.edit;
        $('cloudStart').value = e.start;
        $('cloudEnd').value = e.end;
        $('cloudText').value = e.text;
        $('cloudPrevious').value = e.previousText;
        $('cloudNext').value = e.nextText;
      }
      if (processing(state.state)) {
        lock(true);
        try {
          while (processing(state.state)) {
            message(state.message);
            await new Promise((r) => setTimeout(r, 1000));
            state = await api(`/api/repair/jobs/${job.id}/cloud/status`);
          }
        } finally {
          lock(false);
        }
      }
      dirty = false;
      render(state);
      await refresh();
    },
    sync() {
      const id = getJob()?.id || null;
      if (id !== selectedJob) {
        selectedJob = id;
        current = null;
        dirty = false;
        $('cloudAudio').pause();
        $('cloudVideo').pause();
        $('cloudAudio').hidden = true;
        $('cloudOutput').hidden = true;
        $('cloudAudioApproved').checked = false;
        $('importTakeFile').value = '';
        $('cloudVideoConsent').checked = false;
        message('可手动选取 2–12 秒完整短句，或在分析结果中选择一句。');
      }
      availability();
    },
    select(span, text, previous = '', next = '') {
      $('cloudStart').value = span.start.toFixed(2);
      $('cloudEnd').value = span.end.toFixed(2);
      $('cloudText').value = text.slice(0, 350);
      $('cloudPrevious').value = previous.slice(-350);
      $('cloudNext').value = next.slice(0, 350);
      invalidate();
      $('cloudPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
  };
}
