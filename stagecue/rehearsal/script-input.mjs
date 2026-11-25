// Optional rehearsal script preparation. Import never changes a running session.
export function createScriptInput({ onChange }) {
  const el = (id) => document.getElementById(id),
    fileInput = el('scriptFile'),
    status = el('scriptImportStatus');
  let pending = null,
    current = { text: '', name: '' };
  function cancelImport() {
    if (pending) status.textContent = '读取已取消，原讲稿已保留。';
    pending?.abort();
    pending = null;
  }
  function adopt(text, name, analyze = true) {
    current = { text, name };
    el('scriptName').textContent = name || '未导入讲稿';
    el('removeScript').hidden = !text;
    void onChange({ ...current, analyze });
  }
  fileInput.onchange = async () => {
    cancelImport();
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file || el('scriptControls').disabled) return;
    const format = file.name.split('.').at(-1).toLowerCase();
    if (!['txt', 'docx'].includes(format)) {
      status.textContent = '暂只支持 TXT 和 DOCX，不支持 PDF/OCR。请改选文件。';
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      status.textContent = '文件超过 2 MB，请缩小文件后重新导入。';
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
      if (pending !== controller) return;
      if (!response.ok) throw new Error(result.error || '读取失败，请改选文件。');
      adopt(result.text, file.name);
      status.textContent = (result.warnings || []).join(' ');
    } catch (error) {
      if (pending === controller && !controller.signal.aborted)
        status.textContent = `${error.message} 原讲稿已保留。`;
    } finally {
      if (pending === controller) pending = null;
    }
  };
  el('removeScript').onclick = () => {
    if (el('scriptControls').disabled) return;
    cancelImport();
    status.textContent = '';
    adopt('', '');
  };
  return {
    cancelImport,
    useDemo(text, name) {
      if (el('scriptControls').disabled) return;
      cancelImport();
      status.textContent = '';
      adopt(text, name, false);
    },
    get text() {
      return current.text;
    },
    get name() {
      return current.name;
    },
  };
}
