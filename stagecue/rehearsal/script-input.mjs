// Optional rehearsal script preparation. Import never changes a running session.
export function createScriptInput() {
  const el = (id) => document.getElementById(id),
    input = el('referenceScript'),
    status = el('scriptImportStatus');
  let scope = null,
    pending = null;

  function resetScope() {
    scope = null;
    el('scriptScopeStatus').textContent = input.value.trim() ? '练习全文' : '留空可脱稿练习';
  }
  function cancelImport() {
    if (pending) status.textContent = '读取已取消，原讲稿已保留。';
    pending?.abort();
    pending = null;
  }
  input.addEventListener('input', () => {
    cancelImport();
    status.textContent = '';
    resetScope();
  });
  el('useFullScript').onclick = resetScope;
  el('useScriptSelection').onclick = () => {
    let start = input.selectionStart,
      end = input.selectionEnd;
    if (start === end) {
      el('scriptScopeStatus').textContent = '请先在讲稿框中选中文字，再选择练习范围。';
      return;
    }
    // Expand a selection ending inside a word, keeping offsets in the full text.
    const word = /[\p{L}\p{N}'’]/u;
    if (word.test(input.value[start] || ''))
      while (start > 0 && word.test(input.value[start - 1])) start--;
    if (word.test(input.value[end - 1] || ''))
      while (end < input.value.length && word.test(input.value[end])) end++;
    if (!input.value.slice(start, end).trim()) return;
    scope = { start, end };
    el('scriptScopeStatus').textContent = `仅练选中内容：${input.value.slice(start, end)}`;
  };
  el('scriptFile').onchange = async () => {
    cancelImport();
    const file = el('scriptFile').files[0];
    el('scriptFile').value = '';
    if (!file) return;
    const format = file.name.split('.').at(-1).toLowerCase();
    if (!['txt', 'docx'].includes(format)) {
      status.textContent = '暂只支持 TXT 和 DOCX，不支持 PDF/OCR。请改选文件或粘贴文字。';
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      status.textContent = '文件超过 2 MB，请缩小文件或粘贴本轮内容。';
      return;
    }
    const controller = new AbortController();
    pending = controller;
    status.textContent = '正在本机读取讲稿…';
    try {
      const response = await fetch(`/api/rehearsal/script/import?format=${format}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
        signal: controller.signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '读取失败，请改选文件或粘贴文字。');
      if (pending !== controller) return;
      input.value = result.text;
      resetScope();
      status.textContent = `已读取 ${file.name}，请检查并按需修改文字。${(result.warnings || []).join(' ')}`;
    } catch (error) {
      if (error.name !== 'AbortError') status.textContent = `${error.message} 原讲稿已保留。`;
    } finally {
      if (pending === controller) pending = null;
    }
  };
  resetScope();
  return {
    options: () => ({ mode: el('scriptMode').value, scope: scope && { ...scope } }),
    cancelImport,
    setText(text) {
      cancelImport();
      input.value = text;
      status.textContent = '';
      resetScope();
    },
  };
}
