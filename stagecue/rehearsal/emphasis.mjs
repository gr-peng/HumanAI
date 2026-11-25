// Page-owned script suggestions. Capture, ASR and rehearsal rounds never gate requests.
export class EmphasisCoach {
  constructor() {
    this.version = 0;
    this.cache = null;
    this.reset('');
  }
  reset(text, { analyze = true } = {}) {
    // A repeated import checks model/prompt version before reusing a completed
    // result. In-flight preparation is still shared; rehearsal never calls reset.
    if (analyze && text === this.text && this.status === 'loading') return;
    this.cancel();
    this.text = text;
    this.version++;
    this.status = text.trim() ? (analyze ? 'ready' : 'local-demo') : 'no-script';
    this.message = '';
    this.result = null;
  }
  cancel() {
    this.pending?.abort();
    this.pending = null;
    if (this.status === 'loading') {
      this.status = 'cancelled';
      this.message = '讲稿分析已取消，未取得完整建议。';
    }
  }
  async request(fetchImpl = fetch) {
    if (this.status !== 'ready') return;
    if (this.text.length > 15000) {
      this.status = 'input';
      this.message = '讲稿超过 15000 字符，未发送，也未截取；本机功能继续运行。';
      return;
    }
    const controller = new AbortController(),
      version = this.version;
    this.pending = controller;
    this.status = 'loading';
    try {
      const status = await fetchImpl('/api/rehearsal/emphasis/status', {
        signal: controller.signal,
      });
      if (!status.ok) throw new Error('无法检查讲稿分析服务，本机功能继续运行。');
      const service = await status.json();
      if (this.pending !== controller || this.version !== version) return;
      if (
        this.cache?.text === this.text &&
        this.cache.result.model === service.model &&
        this.cache.result.promptVersion === service.promptVersion
      ) {
        this.result = {
          ...this.cache.result,
          scriptVersion: this.version,
          suggestions: this.cache.result.suggestions.map((s) => ({
            ...s,
            scriptVersion: this.version,
          })),
        };
        this.status = 'complete';
        return;
      }
      if (!service.configured) {
        if (this.pending !== controller) return;
        this.status = 'unconfigured';
        this.message = '未配置 DeepSeek 密钥；声音分析和字幕仍可使用。';
        return;
      }
      const response = await fetchImpl('/api/rehearsal/emphasis', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scriptVersion: version, text: this.text }),
      });
      const result = await response.json();
      if (this.pending !== controller || this.version !== version) return;
      if (!response.ok) {
        this.status = result.code || 'unavailable';
        this.message = result.error || '未取得完整表达建议。';
        return;
      }
      if (
        !result.complete ||
        result.scriptVersion !== version ||
        !Array.isArray(result.sentences) ||
        !Array.isArray(result.suggestions)
      )
        throw new Error('未取得完整表达建议。');
      this.result = result;
      this.status = 'complete';
      this.cache = { text: this.text, result };
    } catch (error) {
      if (this.pending === controller && !controller.signal.aborted) {
        this.status = 'unavailable';
        this.message = '讲稿分析连接失败，未取得完整建议；本机功能继续运行。';
      }
    } finally {
      if (this.pending === controller) this.pending = null;
    }
  }
  report() {
    return {
      scope: 'script-only',
      scriptVersion: this.version,
      status: this.status,
      message: this.message,
      model: this.result?.model || 'deepseek-flash',
      promptVersion: this.result?.promptVersion || null,
      complete: !!this.result?.complete,
      rejected: this.result?.rejected || 0,
      sentences: this.result?.sentences || [],
      suggestions: this.result?.suggestions || [],
      limitations: [
        'Optional script suggestions, not performance scores or actual-sound judgments',
      ],
    };
  }
}
