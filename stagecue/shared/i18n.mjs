import { english, chinese } from './ui-copy.mjs';

const storageKey = 'stagecue.language';
const languageSelect = document.getElementById('siteLanguage');
const han = /\p{Script=Han}/u;
const compact = (value) => value.trim().replace(/\s+/g, ' ');
const placeholder = /\{(\d+)\}/g;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const attributes = ['aria-label', 'title', 'placeholder', 'alt'];
const textState = new WeakMap();
const attributeState = new WeakMap();

// Match complete UI messages before translating fragments. Captures preserve
// filenames, recognized words, numbers, and other values supplied at runtime.
const templates = Object.entries(english)
  .filter(([source]) => /\{\d+\}/.test(source))
  .sort(([a], [b]) => b.length - a.length)
  .map(([source, target]) => {
    const pieces = source.split(placeholder);
    const prefix = pieces[0];
    const pattern = pieces.map((part, index) => (index % 2 ? '(.*?)' : escape(part))).join('');
    return { prefix, pattern: new RegExp('^' + pattern + '$', 'u'), target };
  });

function loadLanguage() {
  const override = new URLSearchParams(location.search).get('lang');
  if (override === 'zh' || override === 'en') return override;
  try {
    return localStorage.getItem(storageKey) === 'zh' ? 'zh' : 'en';
  } catch {
    return 'en';
  }
}
let language = loadLanguage();

function inEnglish(text) {
  if (Object.hasOwn(english, text)) return english[text];
  if (!han.test(text)) return text;
  for (const { prefix, target, pattern } of templates) {
    if (!text.startsWith(prefix)) continue;
    const match = pattern.exec(text);
    if (match) {
      return target.replace(placeholder, (_, index) => {
        const value = match[Number(index) + 1] || '';
        return Object.hasOwn(english, value) ? english[value] : value;
      });
    }
  }
  const sentences = text.split(/(?<=[。！？])\s*(?=\S)/u);
  if (sentences.length > 1) return sentences.map(inEnglish).join(' ');
  const labels = text.split(' · ');
  if (labels.length > 1) return labels.map(inEnglish).join(' · ');
  return text
    .replace(/[\p{Script=Han}、，。！？；：（）「」]+/gu, (part) => {
      if (Object.hasOwn(english, part)) return english[part];
      const key = part.replace(/[、，。！？；：（）「」]/gu, '');
      return Object.hasOwn(english, key) ? english[key] : part;
    })
    .replace(/(\d)(?=[A-Za-z])/g, '$1 ');
}

export function translateUi(value) {
  if (!value?.trim()) return value;
  const text = compact(value);
  const translation = language === 'en' ? inEnglish(text) : chinese[text];
  if (!translation || text === translation) return value;
  return value.match(/^\s*/)[0] + translation + value.match(/\s*$/)[0];
}

export function sourceUiText(element) {
  const node = element.firstChild;
  const stored = textState.get(node);
  return stored && node === element.lastChild && stored.rendered === node.nodeValue
    ? stored.original
    : element.textContent;
}

function excluded(element) {
  if (
    !element ||
    element.closest('script, style, [translate="no"], .transcript-line p, #liveCaptionText')
  )
    return true;
  return !!(
    element.closest('#emphasisSource') && document.getElementById('removeScript')?.hidden === false
  );
}

function updateText(node) {
  if (excluded(node.parentElement) || node.parentElement.closest('textarea')) return;
  const current = node.nodeValue;
  const previous = textState.get(node);
  const original = previous?.rendered === current ? previous.original : current;
  const rendered = translateUi(original);
  if (rendered !== current) node.nodeValue = rendered;
  if (rendered !== original || previous) textState.set(node, { original, rendered });
}

function updateAttributes(element) {
  if (excluded(element)) return;
  const records = attributeState.get(element) || new Map();
  for (const attr of attributes) {
    const current = element.getAttribute(attr);
    if (current === null) {
      records.delete(attr);
      continue;
    }
    const previous = records.get(attr);
    const original = previous?.rendered === current ? previous.original : current;
    const rendered = translateUi(original);
    if (rendered !== current) element.setAttribute(attr, rendered);
    if (rendered !== original || previous) records.set(attr, { original, rendered });
  }
  if (records.size) attributeState.set(element, records);
}

function updateTree(root) {
  if (root.nodeType === Node.TEXT_NODE) {
    updateText(root);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE || excluded(root)) return;
  updateAttributes(root);
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      return node.nodeType === Node.ELEMENT_NODE && excluded(node)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT;
    },
  });
  while (nodes.nextNode()) {
    const node = nodes.currentNode;
    if (node.nodeType === Node.TEXT_NODE) updateText(node);
    else updateAttributes(node);
  }
}

if (languageSelect) {
  function renderLanguage() {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
    languageSelect.value = language;
    languageSelect.setAttribute('aria-label', language === 'zh' ? '网站语言' : 'Website language');
    updateTree(document.documentElement);
  }
  languageSelect.addEventListener('change', () => {
    language = languageSelect.value === 'zh' ? 'zh' : 'en';
    try {
      localStorage.setItem(storageKey, language);
    } catch {
      // The switch also works when storage is unavailable.
    }
    const url = new URL(location.href);
    if (url.searchParams.has('lang')) {
      url.searchParams.set('lang', language);
      history.replaceState(null, '', url);
    }
    renderLanguage();
  });
  addEventListener('storage', (event) => {
    if (event.key !== storageKey || event.newValue === language) return;
    language = event.newValue === 'zh' ? 'zh' : 'en';
    renderLanguage();
  });
  renderLanguage();
  const observer = new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === 'characterData') updateText(change.target);
      else if (change.type === 'attributes') updateAttributes(change.target);
      else for (const node of change.addedNodes) updateTree(node);
    }
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: attributes,
  });
}
