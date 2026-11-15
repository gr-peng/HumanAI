// Optional browser-managed online recognition. Never enabled without explicit UI opt-in.
export class BrowserSpeech {
  constructor({
    onPartial,
    onResult,
    onStatus,
    now,
    Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition,
  }) {
    Object.assign(this, {
      onPartial,
      onResult,
      onStatus,
      now,
      Recognition,
      active: false,
      generation: 0,
    });
  }
  start(language) {
    if (!this.Recognition) throw new Error('当前浏览器不支持流式语音，请选择本地增量字幕。');
    this.cancel();
    this.active = true;
    this.restarts = 0;
    this.language = language;
    this.cursor = this.now();
    this.open(this.generation);
  }
  open(generation) {
    if (!this.active || generation !== this.generation) return;
    const r = (this.recognition = new this.Recognition());
    r.lang = this.language === 'chinese' ? 'zh-CN' : 'en-US';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    let committed = 0;
    r.onstart = () => {
      if (generation === this.generation) this.onStatus('active', '浏览器流式字幕 · 在线语音服务');
    };
    r.onresult = (event) => {
      if (generation !== this.generation) return;
      const final = [],
        partial = [];
      for (let i = committed; i < event.results.length; i++) {
        const result = event.results[i],
          text = result[0]?.transcript || '';
        if (result.isFinal) {
          final.push(text);
          committed = i + 1;
        } else partial.push(text);
      }
      const end = this.now();
      this.restarts = 0;
      if (final.length) {
        this.onResult({
          start: this.cursor,
          end: Math.max(this.cursor + 0.001, end),
          text: final.join(' '),
          valid: true,
          timingSource: 'browser-result-arrival',
          inferenceMs: null,
        });
        this.cursor = Math.max(this.cursor + 0.001, end);
      }
      if (partial.length)
        this.onPartial({
          start: this.cursor,
          end: Math.max(this.cursor + 0.001, end),
          text: partial.join(' '),
          valid: true,
        });
    };
    r.onerror = (event) => {
      if (
        generation !== this.generation ||
        event.error === 'no-speech' ||
        event.error === 'aborted'
      )
        return;
      this.cancel();
      this.onStatus(
        'error',
        `浏览器语音服务不可用（${event.error}）。可结束本轮，切回本地增量字幕。`,
      );
    };
    r.onend = () => {
      if (generation !== this.generation) return;
      this.finishResolve?.();
      if (this.active) {
        if (++this.restarts > 3) {
          this.active = false;
          this.onStatus('error', '浏览器语音服务多次断开，可切回本地增量字幕。');
          return;
        }
        this.restartTimer = setTimeout(() => this.open(generation), 300);
      }
    };
    r.start();
  }
  async finish() {
    this.active = false;
    clearTimeout(this.restartTimer);
    if (this.recognition)
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1200);
        this.finishResolve = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          this.recognition.stop();
        } catch {
          this.finishResolve();
        }
      });
    this.cancel();
  }
  cancel() {
    this.active = false;
    this.generation++;
    clearTimeout(this.restartTimer);
    if (this.recognition) {
      this.recognition.onresult = null;
      this.recognition.onend = null;
      this.recognition.onerror = null;
      this.recognition.onstart = null;
      try {
        this.recognition.abort();
      } catch {}
    }
    this.recognition = null;
    this.finishResolve?.();
    this.finishResolve = null;
    this.onPartial(null);
  }
}
