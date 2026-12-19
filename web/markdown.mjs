// Safe Markdown → HTML for planner replies and plans. No dependencies: the same
// file runs in Node (tests, server) and in the browser (served as a module).
// Every piece of source text is HTML-escaped before any markup is added.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = s => s.replace(/[&<>"']/g, c => ESC[c]);

// Placeholder marker; stripped from the input so it can't be forged.
const MARK = '\u0000';
// Accept legacy links and exact project/topic addresses after HTML escaping.
const UPLOAD = 'uploads\\/[0-9a-f-]{36}\\.(?:jpg|png|webp|gif)(?:\\?projectId=(?:general|[0-9a-f-]{36})&amp;chatId=[0-9a-f-]{36})?';

function inline(raw) {
  const held = [];
  const hold = html => `${MARK}${held.push(html) - 1}${MARK}`;
  const release = str => str.replace(new RegExp(`${MARK}(\\d+)${MARK}`, 'g'), (_, i) => held[i]);
  let s = escapeHtml(raw.replaceAll(MARK, ''));
  s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${c}</code>`));
  // Images only from the pult's own uploads (exact path, no external requests);
  // the caption is plain text: held markup is released and its tags dropped.
  s = s.replace(new RegExp(`!\\[([^\\[\\]\\n]*)\\]\\((${UPLOAD})\\)`, 'g'),
    (_, t, url) => hold(`<a href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="${release(t).replace(/<[^>]*>/g, '')}" loading="lazy"></a>`));
  // Only http(s) and uploads links; the text part excludes '[' so scanning stays linear.
  s = s.replace(new RegExp(`\\[([^\\[\\]\\n]*)\\]\\((https?:\\/\\/[^\\s()]+|${UPLOAD})\\)`, 'g'),
    (_, t, url) => hold(`<a href="${url}" target="_blank" rel="noopener">${release(t)}</a>`));
  // Bare http(s) URLs: the text is already escaped, so a URL ends at an escaped quote or bracket;
  // closing punctuation after it stays outside the link.
  s = s.replace(/https?:\/\/(?:(?!&quot;|&lt;|&gt;|&#39;)[^\s\u0000])+/g, m => {
    const url = m.replace(/(?:[.,;:!?)\]*]|&amp;)+$/, '');
    if (!/^https?:\/\/[^/]/.test(url)) return m;
    return hold(`<a href="${url}" target="_blank" rel="noopener">${url}</a>`) + m.slice(url.length);
  });
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  return release(s);
}

function listItem(text) {
  const m = /^\[([ xX])\]\s+(.*)$/.exec(text);
  if (!m) return `<li>${inline(text)}</li>`;
  return m[1] === ' '
    ? `<li class="task"><input type="checkbox" disabled> ${inline(m[2])}</li>`
    : `<li class="task done"><input type="checkbox" checked disabled> ${inline(m[2])}</li>`;
}

// The planner ends a reply with `<!-- suggest: … -->` — the user's likely answer.
// Only the last non-empty line counts; the suggestion is plain text (≤ 200 chars).
// Service lines anywhere else (or invalid ones) are still removed from the body.
export function splitSuggestion(text) {
  const src = String(text ?? '');
  const m = /(?:^|\n)[ \t]*<!--\s*suggest:(.*?)-->\s*$/.exec(src);
  const suggestion = (m && m[1].trim()) || null;
  const body = src
    .replace(/^[ \t]*<!--\s*suggest:[^\n]*?-->[ \t]*(?:\n|$)/gm, '')
    .replace(/[ \t]*<!--\s*suggest:[^\n]*?-->/g, '')
    .trimEnd();
  return { body, suggestion: suggestion && suggestion.length <= 200 ? suggestion : null };
}

export function renderMarkdown(src) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null; // { tag: 'ul'|'ol', items: [] }

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.join('')}</${list.tag}>`);
    list = null;
  };
  const flush = () => { flushPara(); flushList(); };
  const addItem = (tag, text) => {
    flushPara();
    if (list && list.tag !== tag) flushList();
    if (!list) list = { tag, items: [] };
    list.items.push(listItem(text));
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (/^\s*```/.test(line)) {
      flush();
      const code = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
    } else if ((m = /^#{1,6}\s+(.*)$/.exec(line))) {
      flush();
      out.push(`<h3>${inline(m[1])}</h3>`);
    } else if ((m = /^\s*[-*+]\s+(.*)$/.exec(line))) {
      addItem('ul', m[1]);
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      addItem('ol', m[1]);
    } else if (!line.trim()) {
      flush();
    } else {
      flushList();
      para.push(line);
    }
  }
  flush();
  return out.join('');
}
