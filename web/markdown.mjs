// Safe Markdown → HTML for planner replies and plans. No dependencies: the same
// file runs in Node (tests, server) and in the browser (served as a module).
// Every piece of source text is HTML-escaped before any markup is added.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = s => s.replace(/[&<>"']/g, c => ESC[c]);

// Placeholder marker; stripped from the input so it can't be forged.
const MARK = '\u0000';
// Match only the existing upload and report addresses after HTML escaping.
const ID = '[0-9a-f-]{36}';
const UPLOAD = `uploads/${ID}\\.(?:jpg|png|webp|gif)(?:\\?projectId=(?:general|${ID})&amp;chatId=${ID})?`;
const REPORT_IMAGE = `api/reports/image\\?project=[%+*.a-zA-Z0-9_-]+&amp;id=${ID}&amp;index=\\d+`;
const REPORT = `#report=${ID}`;

const LINK_TEXT = '\\[([^\\[\\]\\n]*)\\]';
const imageLink = assets => new RegExp(`!${LINK_TEXT}\\((${assets})\\)`, 'g');
const textLink = assets => new RegExp(`${LINK_TEXT}\\((https?://[^\\s()]+|${assets})\\)`, 'g');
const plainLinks = { image: imageLink(UPLOAD), text: textLink(UPLOAD) };
const chatLinks = { image: imageLink(`${UPLOAD}|${REPORT_IMAGE}`), text: textLink(`${UPLOAD}|${REPORT_IMAGE}|${REPORT}`) };
const heldMarkup = new RegExp(`${MARK}(\\d+)${MARK}`, 'g');

function sandboxLinks(line, unavailable) {
  // Match a balanced caption in one pass, including labels like [Акт [PDF]].
  const brackets = /\\[\[\]]|\[|\](\([ \t]*(&lt;)?sandbox:)?/gi;
  const starts = [];
  const parts = [];
  let end = 0;
  for (let match; (match = brackets.exec(line));) {
    if (match[0] === '[') starts.push({ index: match.index, end, count: parts.length });
    if (match[0][0] !== ']') continue;
    const start = starts.pop();
    if (!match[1] || !start) continue;
    const from = line[start.index - 1] === '!' ? start.index - 1 : start.index;
    // For a linked preview reuse the already sanitized image caption.
    const label = parts[start.count + 1] ?? unavailable(line.slice(start.index + 1, match.index));
    parts.length = start.count;
    parts.push(line.slice(start.end, from), label);
    end = brackets.lastIndex;
    if (match[2]) {
      const bracket = line.indexOf('&gt;', end);
      end = bracket < 0 ? line.length : bracket + 4;
    }
    let depth = 1;
    while (depth && end < line.length) {
      const char = line[end++];
      if (char === '\\' && (line[end] === '(' || line[end] === ')')) end++;
      if (char === '(') depth++;
      if (char === ')') depth--;
    }
    brackets.lastIndex = end;
  }
  return parts.length ? parts.join('') + line.slice(end) : line;
}

function inline(raw, uploadScope) {
  let s = escapeHtml(raw.replaceAll(MARK, ''));
  if (!/[`\[*]|https?:\/\//.test(s)) return s;

  const held = [];
  const hold = html => `${MARK}${held.push(html) - 1}${MARK}`;
  const release = str => str.replace(heldMarkup, (_, i) => held[i]);
  s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${c}</code>`));

  const caption = text => release(text).replace(/<[^>]*>/g, '');
  const unavailable = text => {
    // A linked preview can contain an upload from another topic. Its address
    // must not become part of the fallback text for the outer link.
    const target = text.indexOf('](');
    const name = caption(target < 0 ? text : text.slice(0, target).replace(/^!?\[/, '')).trim();
    const path = /(?:^|\s)(?:sandbox:|file:|[a-z]:[\\/]|[.~]*[\\/])/i;
    return hold(`<span class="img-gone">${name && !path.test(name) ? name : 'Материал'} · Файл недоступен в пульте</span>`);
  };
  // A sandbox target is a server path. A partial streamed target is handled
  // the same way, without sending a request or exposing the path in the DOM.
  if (/sandbox:/i.test(s)) s = sandboxLinks(s, unavailable);

  const scopedUrl = url => {
    if (!uploadScope || !url.startsWith('uploads/')) return url;
    const query = url.indexOf('?');
    if (query === -1) return url + uploadScope;
    return url.slice(query) === uploadScope ? url : null;
  };
  const links = uploadScope ? chatLinks : plainLinks;
  s = s.replace(links.image, (_, text, address) => {
    const url = scopedUrl(address);
    return url ? hold(`<a href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="${caption(text)}" loading="lazy"></a>`)
      : unavailable(text);
  });
  s = s.replace(links.text, (_, text, address) => {
    const url = scopedUrl(address);
    return url ? hold(`<a href="${url}" target="_blank" rel="noopener">${release(text)}</a>`) : unavailable(text);
  });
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

function listItem(text, inline) {
  const m = /^\[([ xX])\]\s+(.*)$/.exec(text);
  if (!m) return `<li>${inline(text)}</li>`;
  return m[1] === ' '
    ? `<li class="task"><input type="checkbox" disabled> ${inline(m[2])}</li>`
    : `<li class="task done"><input type="checkbox" checked disabled> ${inline(m[2])}</li>`;
}

function tableCells(line) {
  const cells = line.trim().split(/(?<!\\)\|/);
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map(cell => cell.trim().replaceAll('\\|', '|'));
}

function tableRow(cells, tag, inline) {
  const attrs = tag === 'th' ? ' scope="col"' : '';
  return '<tr>' + cells.map(cell => `<${tag}${attrs}>${inline(cell)}</${tag}>`).join('') + '</tr>';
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

const CODE_FENCE = /^\s*```/;
const HEADING = /^#{1,6}\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;

export function renderMarkdown(src, { chat } = {}) {
  const uploadScope = chat && escapeHtml('?' + new URLSearchParams({ projectId: chat.projectId, chatId: chat.chatId }));
  const renderInline = text => inline(text, uploadScope);
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null; // { tag: 'ul'|'ol', items: [] }

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(renderInline).join('<br>')}</p>`);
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
    list.items.push(listItem(text, renderInline));
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (CODE_FENCE.test(line)) {
      flush();
      const code = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
    } else if ((m = HEADING.exec(line))) {
      flush();
      out.push(`<h3>${renderInline(m[1])}</h3>`);
    } else if ((m = BULLET.exec(line))) {
      addItem('ul', m[1]);
    } else if ((m = ORDERED.exec(line))) {
      addItem('ol', m[1]);
    } else if (!line.trim()) {
      flush();
    } else if (line.includes('|') && /^(?:\|\s*)?:?-{3}/.test(lines[i + 1]?.trimStart() ?? '')) {
      const headings = tableCells(line);
      const divider = tableCells(lines[i + 1]);
      if (headings.length !== divider.length || !divider.every(cell => /^:?-{3,}:?$/.test(cell))) {
        flushList();
        para.push(line);
        continue;
      }
      flush();
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) {
        const row = lines[i];
        if ([CODE_FENCE, HEADING, BULLET, ORDERED].some(pattern => pattern.test(row))) break;
        const cells = tableCells(row);
        if (cells.length !== headings.length) break;
        rows.push(tableRow(cells, 'td', renderInline));
      }
      i--;
      out.push('<div class="table-scroll" role="region" aria-label="Таблица" tabindex="0"><table><thead>' +
        tableRow(headings, 'th', renderInline) + '</thead><tbody>' + rows.join('') + '</tbody></table></div>');
    } else {
      flushList();
      para.push(line);
    }
  }
  flush();
  return out.join('');
}
