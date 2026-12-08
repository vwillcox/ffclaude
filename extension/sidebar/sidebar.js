'use strict';
/*
 * ffclaude sidebar: chat UI for the headless Claude Code session (`claude -p`) that the native bridge
 * runs with the user's own Claude login. Contract with background.js: docs/PROTOCOL.md §4; the chat
 * event stream it renders: §3.
 *
 * SECURITY: model output can quote hostile HTML from web pages, and this page has extension privileges.
 * Everything untrusted is rendered with createElement / textContent / setAttribute only. Nothing is ever
 * assigned to innerHTML.
 *
 * Everything above initSidebar() has no DOM or browser.* dependencies (the markdown renderer takes a
 * `doc` argument; ChatModel is plain data + callbacks), so node can load it, e.g. for tests:
 *   const { renderMarkdownInto, ChatModel, toolLabel } = require('./sidebar.js');
 */

/* ================================================================== small helpers */

function errText(e) {
  if (!e) return 'Unknown error';
  if (typeof e === 'string') return e;
  return e.message || String(e);
}

function clip(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function clipTail(s, n) {
  const t = String(s == null ? '' : s);
  return t.length > n ? `…${t.slice(t.length - n + 1)}` : t;
}

/* ================================================================== safe markdown → DOM */

const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const MD_MAX_DEPTH = 8;

/** Returns a normalised href for http/https/mailto URLs, or null for anything else (javascript:, data:, relative…). */
function safeHref(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 4096 || /[\u0000- \u007f]/.test(s)) return null;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (!SAFE_LINK_SCHEMES.has(url.protocol)) return null;
  return url.href;
}

const RE_FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const RE_FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const RE_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_QUOTE = /^ {0,3}> ?(.*)$/;
const RE_BULLET = /^( *)([-*+])(?:[ \t]+(.*)|[ \t]*$)/;
const RE_ORDERED = /^( *)(\d{1,9})([.)])(?:[ \t]+(.*)|[ \t]*$)/;
const RE_TABLE_SEP = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const RE_PUNCT = /[!-/:-@[-`{-~]/;
const RE_BARE_URL = /https?:\/\/[^\s<>"'`]+/iy;
const RE_AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy;
const RE_WORD = /[\p{L}\p{N}]/u;
const RE_URL_BOUNDARY = /[\s([{"'*_~:;,]/;

function indentOf(line) {
  let n = 0;
  while (line[n] === ' ') n++;
  return n;
}

function stripSpaces(line, max) {
  let n = 0;
  while (n < max && line[n] === ' ') n++;
  return line.slice(n);
}

function isFenceStart(line) {
  const m = RE_FENCE.exec(line);
  if (!m) return null;
  if (m[2][0] === '`' && m[3].includes('`')) return null; // ```inline``` is a code span, not a fence
  return m;
}

function listMarker(line) {
  let m = RE_BULLET.exec(line);
  if (m) return { indent: m[1].length, ordered: false, start: 1, content: m[3] || '', contentIndent: m[1].length + 2 };
  m = RE_ORDERED.exec(line);
  if (m) {
    return {
      indent: m[1].length, ordered: true, start: parseInt(m[2], 10), content: m[4] || '',
      contentIndent: m[1].length + m[2].length + 2,
    };
  }
  return null;
}

function isTableStart(line, next) {
  return typeof next === 'string' && line.includes('|') && next.includes('|') && RE_TABLE_SEP.test(next);
}

/** Does `line` start a block that ends a running paragraph? */
function interrupts(line, next) {
  if (isFenceStart(line) || RE_HEADING.test(line) || RE_HR.test(line) || RE_QUOTE.test(line)) return true;
  const lm = listMarker(line);
  if (lm && lm.content.trim() && (!lm.ordered || lm.start === 1)) return true;
  return isTableStart(line, next);
}

function appendText(parent, text, doc) {
  const parts = text.split('\n');
  parts.forEach((part, i) => {
    if (i > 0) parent.appendChild(doc.createElement('br'));
    if (part) parent.appendChild(doc.createTextNode(part));
  });
}

function runLength(text, i, ch) {
  let n = 0;
  while (text[i + n] === ch) n++;
  return n;
}

/** Index of the closing backtick run of exactly `run` ticks at or after `from`, or -1. */
function findCodeClose(text, from, run, noClose) {
  const key = `\`${run}`;
  if (noClose[key] !== undefined && from >= noClose[key]) return -1;
  let k = from;
  while (k < text.length) {
    if (text[k] === '`') {
      const r = runLength(text, k, '`');
      if (r === run) return k;
      k += r;
    } else {
      k++;
    }
  }
  noClose[key] = from;
  return -1;
}

/**
 * Finds the closer for an emphasis opener (`*`, `_` or `~`, run of 1–3) whose content starts at `from`.
 * Returns { innerEnd, end } or null. `noClose` caches "no closer after position p" so unclosed delimiters
 * stay linear.
 */
function findEmphasisClose(text, from, c, run, noClose) {
  const key = c + run;
  if (noClose[key] !== undefined && from >= noClose[key]) return null;
  let k = from;
  while (k < text.length) {
    const ch = text[k];
    if (ch === '\\') { k += 2; continue; }
    if (ch === '`') {
      const r = runLength(text, k, '`');
      const close = findCodeClose(text, k + r, r, noClose);
      k = close >= 0 ? close + r : k + r;
      continue;
    }
    if (ch === c) {
      const r = runLength(text, k, c);
      const valid = k > from && !/\s/.test(text[k - 1]) && (c !== '_' || !RE_WORD.test(text[k + r] || ''));
      if (valid) {
        if (run === 1 && (r === 1 || r === 3)) return { innerEnd: k + r - 1, end: k + r };
        if (run === 2 && r >= 2) return { innerEnd: k + r - 2, end: k + r };
        if (run === 3 && r >= 3) return { innerEnd: k + r - 3, end: k + r };
      }
      k += r;
      continue;
    }
    k++;
  }
  noClose[key] = from;
  return null;
}

/** Parses `[label](url "title")` starting at text[i] === '['. Returns { label, url, end } or null. */
function parseLink(text, i) {
  let depth = 0;
  let k = i;
  const limit = Math.min(text.length, i + 1000);
  for (; k < limit; k++) {
    const ch = text[k];
    if (ch === '\\') { k++; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') { depth--; if (depth === 0) break; }
  }
  if (k >= limit || text[k] !== ']' || text[k + 1] !== '(') return null;
  const label = text.slice(i + 1, k);
  let p = k + 2;
  while (text[p] === ' ') p++;
  let url;
  if (text[p] === '<') {
    const close = text.indexOf('>', p);
    if (close < 0) return null;
    url = text.slice(p + 1, close);
    p = close + 1;
  } else {
    const start = p;
    let parens = 0;
    for (; p < text.length && p < start + 4096; p++) {
      const ch = text[p];
      if (ch === '\\') { p++; continue; }
      if (/\s/.test(ch)) break;
      if (ch === '(') parens++;
      else if (ch === ')') { if (parens === 0) break; parens--; }
    }
    url = text.slice(start, p);
  }
  while (text[p] === ' ') p++;
  if (text[p] === '"' || text[p] === "'") {
    const close = text.indexOf(text[p], p + 1);
    if (close < 0) return null;
    p = close + 1;
    while (text[p] === ' ') p++;
  }
  if (text[p] !== ')') return null;
  return { label, url, end: p + 1 };
}

function trimUrl(u) {
  for (;;) {
    const last = u[u.length - 1];
    if (/[.,;:!?'"*_~]/.test(last)) { u = u.slice(0, -1); continue; }
    if (last === ')' && (u.split('(').length < u.split(')').length)) { u = u.slice(0, -1); continue; }
    break;
  }
  return u;
}

function appendLink(parent, href, label, doc, depth, parseLabel) {
  const a = doc.createElement('a');
  a.setAttribute('href', href);
  a.setAttribute('target', '_blank');
  a.setAttribute('rel', 'noopener noreferrer');
  a.setAttribute('title', href);
  if (parseLabel) renderInline(a, label, doc, depth + 1, true);
  else appendText(a, label, doc);
  parent.appendChild(a);
}

function renderInline(parent, text, doc, depth, inLink = false) {
  if (depth > MD_MAX_DEPTH + 6) { appendText(parent, text, doc); return; }
  const noClose = Object.create(null);
  const n = text.length;
  let buf = '';
  const flush = () => { if (buf) { appendText(parent, buf, doc); buf = ''; } };
  let i = 0;
  while (i < n) {
    const c = text[i];

    if (c === '\\' && i + 1 < n && RE_PUNCT.test(text[i + 1])) { buf += text[i + 1]; i += 2; continue; }

    if (c === '`') {
      const run = runLength(text, i, '`');
      const close = findCodeClose(text, i + run, run, noClose);
      if (close >= 0) {
        flush();
        let code = text.slice(i + run, close).replace(/\n/g, ' ');
        if (code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ' && code.trim()) code = code.slice(1, -1);
        const el = doc.createElement('code');
        el.textContent = code;
        parent.appendChild(el);
        i = close + run;
        continue;
      }
      buf += text.slice(i, i + run);
      i += run;
      continue;
    }

    if (!inLink && (c === '[' || (c === '!' && text[i + 1] === '['))) {
      const isImage = c === '!';
      const link = parseLink(text, isImage ? i + 1 : i);
      if (link) {
        flush();
        const href = safeHref(link.url);
        // Images are never loaded (no remote requests from this page): they become plain links.
        const label = link.label || (isImage ? 'image' : link.url);
        if (href) appendLink(parent, href, label, doc, depth, true);
        else renderInline(parent, label, doc, depth + 1, false);
        i = link.end;
        continue;
      }
    }

    if (c === '<') {
      RE_AUTOLINK.lastIndex = i;
      const m = RE_AUTOLINK.exec(text);
      const href = m && safeHref(m[1]);
      if (href) {
        flush();
        if (inLink) appendText(parent, m[1], doc);
        else appendLink(parent, href, m[1], doc, depth, false);
        i += m[0].length;
        continue;
      }
    }

    if (!inLink && (c === 'h' || c === 'H') && (i === 0 || RE_URL_BOUNDARY.test(text[i - 1]))) {
      RE_BARE_URL.lastIndex = i;
      const m = RE_BARE_URL.exec(text);
      if (m) {
        const url = trimUrl(m[0]);
        const href = url.length > 8 ? safeHref(url) : null;
        if (href) {
          flush();
          appendLink(parent, href, url, doc, depth, false);
          i += url.length;
          continue;
        }
      }
    }

    if (c === '*' || c === '_' || (c === '~' && text[i + 1] === '~')) {
      const run = runLength(text, i, c);
      const next = text[i + run];
      const prev = i > 0 ? text[i - 1] : '';
      const opener = next !== undefined && !/\s/.test(next) && !(c === '_' && RE_WORD.test(prev));
      const usable = c === '~' ? run === 2 : run <= 3;
      if (opener && usable) {
        const close = findEmphasisClose(text, i + run, c, run, noClose);
        if (close) {
          flush();
          const inner = text.slice(i + run, close.innerEnd);
          let outer;
          let target;
          if (c === '~') {
            outer = target = doc.createElement('del');
          } else if (run === 3) {
            outer = doc.createElement('strong');
            target = doc.createElement('em');
            outer.appendChild(target);
          } else {
            outer = target = doc.createElement(run === 2 ? 'strong' : 'em');
          }
          renderInline(target, inner, doc, depth + 1, inLink);
          parent.appendChild(outer);
          i = close.end;
          continue;
        }
      }
      buf += text.slice(i, i + run);
      i += run;
      continue;
    }

    buf += c;
    i++;
  }
  flush();
}

function appendParagraph(parent, text, doc, depth) {
  const p = doc.createElement('p');
  renderInline(p, text, doc, depth);
  parent.appendChild(p);
}

function appendCodeBlock(parent, code, lang, doc) {
  const pre = doc.createElement('pre');
  pre.className = 'md-code';
  const el = doc.createElement('code');
  if (/^[\w+#.-]{1,24}$/.test(lang)) el.setAttribute('data-lang', lang);
  el.textContent = code;
  pre.appendChild(el);
  parent.appendChild(pre);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (s[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function renderTable(parent, lines, i, doc, depth) {
  const head = splitRow(lines[i]);
  const aligns = splitRow(lines[i + 1]).map((c) => {
    if (!c.endsWith(':')) return '';
    return c.startsWith(':') ? 'center' : 'right';
  });
  const wrap = doc.createElement('div');
  wrap.className = 'md-table';
  const table = doc.createElement('table');
  const addRow = (section, cells, tag) => {
    const tr = doc.createElement('tr');
    head.forEach((_, col) => {
      const cell = doc.createElement(tag);
      if (aligns[col]) cell.className = `al-${aligns[col]}`;
      renderInline(cell, cells[col] || '', doc, depth + 1);
      tr.appendChild(cell);
    });
    section.appendChild(tr);
  };
  const thead = doc.createElement('thead');
  addRow(thead, head, 'th');
  table.appendChild(thead);
  const tbody = doc.createElement('tbody');
  i += 2;
  while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
    addRow(tbody, splitRow(lines[i]), 'td');
    i++;
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  parent.appendChild(wrap);
  return i;
}

function renderListItem(li, lines, doc, depth) {
  // A leading paragraph is rendered inline (tight list); anything after it as blocks.
  let k = 0;
  const para = [];
  while (k < lines.length && lines[k].trim() && !interrupts(lines[k], lines[k + 1])) {
    para.push(lines[k].trim());
    k++;
  }
  if (para.length) renderInline(li, para.join('\n'), doc, depth + 1);
  if (k < lines.length) renderBlocks(li, lines.slice(k), doc, depth + 1);
}

function renderList(parent, lines, i, first, doc, depth) {
  const list = doc.createElement(first.ordered ? 'ol' : 'ul');
  if (first.ordered && first.start !== 1) list.setAttribute('start', String(first.start));
  const items = [];
  let cur = null;
  let loose = false;
  const sibling = (m) => m && m.indent < first.indent + 2 && m.ordered === first.ordered;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length || !cur) break;
      const nextMarker = RE_HR.test(lines[j]) ? null : listMarker(lines[j]);
      if (sibling(nextMarker)) { loose = true; i = j; continue; }
      if (indentOf(lines[j]) >= first.indent + 2) {
        for (let k = i; k < j; k++) cur.lines.push('');
        i = j;
        continue;
      }
      break;
    }
    const marker = RE_HR.test(line) ? null : listMarker(line);
    if (marker && marker.indent < first.indent + 2) {
      if (marker.ordered !== first.ordered) break; // a different kind of list starts here
      cur = { lines: [marker.content], contentIndent: marker.contentIndent };
      items.push(cur);
      i++;
      continue;
    }
    if (!cur) break;
    const ind = indentOf(line);
    if (ind >= first.indent + 2) { cur.lines.push(stripSpaces(line, Math.min(ind, cur.contentIndent))); i++; continue; }
    if (!interrupts(line, lines[i + 1])) { cur.lines.push(line.trim()); i++; continue; } // lazy continuation
    break;
  }
  if (loose) list.className = 'loose';
  for (const item of items) {
    const li = doc.createElement('li');
    renderListItem(li, item.lines, doc, depth);
    list.appendChild(li);
  }
  parent.appendChild(list);
  return i;
}

function renderBlocks(parent, lines, doc, depth) {
  if (depth > MD_MAX_DEPTH) { appendParagraph(parent, lines.join('\n'), doc, depth); return; }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;

    if ((m = isFenceStart(line))) {
      const indent = m[1].length;
      const fence = m[2];
      const lang = m[3].trim().split(/\s+/)[0] || '';
      const body = [];
      i++;
      while (i < lines.length) {
        const c = RE_FENCE_CLOSE.exec(lines[i]);
        if (c && c[1][0] === fence[0] && c[1].length >= fence.length) { i++; break; }
        body.push(stripSpaces(lines[i], indent));
        i++;
      }
      appendCodeBlock(parent, body.join('\n'), lang, doc);
      continue;
    }

    if ((m = RE_HEADING.exec(line))) {
      const level = m[1].length;
      const h = doc.createElement(level <= 3 ? `h${level + 2}` : 'h6');
      h.className = `md-h md-h${Math.min(level, 4)}`;
      renderInline(h, (m[2] || '').trim(), doc, depth);
      parent.appendChild(h);
      i++;
      continue;
    }

    if (RE_HR.test(line)) { parent.appendChild(doc.createElement('hr')); i++; continue; }

    if (RE_QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && lines[i].trim()) {
        const q = RE_QUOTE.exec(lines[i]);
        if (q) inner.push(q[1]);
        else if (!interrupts(lines[i], lines[i + 1])) inner.push(lines[i]); // lazy continuation
        else break;
        i++;
      }
      const bq = doc.createElement('blockquote');
      renderBlocks(bq, inner, doc, depth + 1);
      parent.appendChild(bq);
      continue;
    }

    if (isTableStart(line, lines[i + 1])) { i = renderTable(parent, lines, i, doc, depth); continue; }

    const lm = listMarker(line);
    if (lm) { i = renderList(parent, lines, i, lm, doc, depth); continue; }

    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !interrupts(lines[i], lines[i + 1])) {
      para.push(lines[i].trim());
      i++;
    }
    appendParagraph(parent, para.join('\n'), doc, depth);
  }
}

/** Renders markdown `text` as DOM nodes appended to `parent`. Never produces HTML from the input. */
function renderMarkdownInto(parent, text, doc) {
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  renderBlocks(parent, src.split('\n'), doc, 0);
}

/* ================================================================== tool labels */

function shortUrl(raw) {
  const s = String(raw || '').trim();
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      const path = u.pathname === '/' ? '' : u.pathname;
      return clip(u.host.replace(/^www\./, '') + path, 60);
    }
  } catch { /* fall through */ }
  return clip(s, 60);
}

function friendlyKeys(text) {
  return clip(String(text || '').split(/\s+/).filter(Boolean).join(', '), 40);
}

/** Short human label for a tool call, e.g. "Took a screenshot". `input` may be null while it streams. */
function toolLabel(name, input) {
  const tool = String(name || '').replace(/^mcp__browser__/, '');
  const a = input && typeof input === 'object' ? input : {};
  if (typeof a.action_summary === 'string' && a.action_summary.trim()) return clip(a.action_summary, 90);
  const at = () => {
    if (typeof a.ref === 'string' && a.ref) return ' an element';
    if (Array.isArray(a.coordinate) && a.coordinate.length === 2) return ` at (${a.coordinate.map((v) => Math.round(Number(v))).join(', ')})`;
    return '';
  };
  switch (tool) {
    case 'computer':
      switch (a.action) {
        case 'screenshot': return 'Took a screenshot';
        case 'left_click': return `Clicked${at()}`;
        case 'right_click': return `Right-clicked${at()}`;
        case 'double_click': return `Double-clicked${at()}`;
        case 'triple_click': return `Triple-clicked${at()}`;
        case 'hover': return a.ref ? 'Hovered over an element' : `Hovered${at()}`;
        case 'type': return a.text ? `Typed “${clip(a.text, 40)}”` : 'Typed text';
        case 'key': return a.text ? `Pressed ${friendlyKeys(a.text)}` : 'Pressed a key';
        case 'scroll': return a.scroll_direction ? `Scrolled ${a.scroll_direction}` : 'Scrolled';
        case 'scroll_to': return 'Scrolled to an element';
        case 'left_click_drag': return 'Dragged on the page';
        case 'zoom': return 'Zoomed in on part of the page';
        case 'wait': return Number.isFinite(Number(a.duration)) ? `Waited ${Number(a.duration)} s` : 'Waited';
        default: return 'Used the mouse and keyboard';
      }
    case 'navigate': {
      const url = typeof a.url === 'string' ? a.url.trim() : '';
      if (url === 'back') return 'Went back';
      if (url === 'forward') return 'Went forward';
      return url ? `Opened ${shortUrl(url)}` : 'Opening a page';
    }
    case 'tabs_context': return 'Checked the open tabs';
    case 'tabs_create': return a.url ? `Opened a new tab: ${shortUrl(a.url)}` : 'Opened a new tab';
    case 'tabs_close': return 'Closed a tab';
    case 'read_page': return 'Read the page';
    case 'get_page_text': return 'Read the page text';
    case 'find': return a.query ? `Searched for “${clip(a.query, 50)}”` : 'Searched the page';
    case 'form_input': return 'Filled a field';
    case 'javascript_tool': return 'Ran JavaScript on the page';
    case 'read_console_messages': return 'Read the console messages';
    case 'read_network_requests': return 'Read the network requests';
    case 'resize_window':
      return a.width && a.height ? `Resized the window to ${a.width}×${a.height}` : 'Resized the window';
    case 'file_upload': return 'Uploaded a file';
    default: return tool ? `Used ${clip(tool.replace(/_+/g, ' '), 40)}` : 'Used a tool';
  }
}

/** Text of a tool_result's content (string or [{type:"text",text} | {type:"image"}]). */
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function formatReset(epochSeconds, now = new Date()) {
  const n = Number(epochSeconds);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `at ${time}`;
  return `on ${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} at ${time}`;
}

function resultErrorText(ev) {
  const r = typeof ev.result === 'string' ? ev.result.trim() : '';
  switch (ev.subtype) {
    case 'error_max_turns':
      return 'Claude stopped because this task took too many steps. Send a follow-up to let it continue.';
    case 'error_during_execution':
      return r || 'Claude Code hit an error while working on this.';
    default:
      return r || `Claude Code ended this turn with an error (${ev.subtype || 'unknown'}).`;
  }
}

/* ================================================================== chat model (DOM-free) */

const MAX_SAVED_ITEMS = 400;
const MAX_SAVED_TEXT = 200000;

/*
 * Transcript items (plain data; serializeItem() picks the fields that get persisted):
 *   {id, kind:'user', text}
 *   {id, kind:'assistant', text, streaming?}
 *   {id, kind:'tool', toolId?, name, label, status:'running'|'done'|'error'|'stopped', error?}
 *   {id, kind:'notice', level:'error'|'warn'|'info'|'stopped', text, details?}
 *
 * hooks: added(item), changed(item), state() (running/thinking may have changed), session(id)
 */
class ChatModel {
  constructor(hooks = {}) {
    this.hooks = hooks;
    this.reset();
  }

  reset() {
    this.items = [];
    this.sessionId = null;
    this.turn = null;
    this.nextId = 1;
    this.tools = new Map(); // tool_use id -> tool item
  }

  get running() { return !!this.turn; }

  get stopping() { return !!this.turn && this.turn.stopRequested; }

  /** True while a turn runs and nothing visible is happening (no text streaming, no tool running). */
  get thinking() {
    const t = this.turn;
    return !!t && !t.stopRequested && !t.streamingText && t.runningTools.size === 0;
  }

  emit(name, arg) {
    const f = this.hooks[name];
    if (typeof f === 'function') f(arg);
  }

  add(item) {
    item.id = this.nextId++;
    this.items.push(item);
    this.emit('added', item);
    return item;
  }

  touch(item) { this.emit('changed', item); }

  notice(level, text, details) {
    return this.add({ kind: 'notice', level, text: String(text), details: details ? String(details) : '' });
  }

  setSession(id) {
    if (typeof id === 'string' && id && id !== this.sessionId) {
      this.sessionId = id;
      this.emit('session', id);
    }
  }

  beginTurn(text) {
    this.add({ kind: 'user', text: String(text) });
    this.turn = {
      stopRequested: false,
      streamingText: false,
      blocks: new Map(),       // `${apiMessageId}:${index}` -> {type, item, claimed, json}
      runningTools: new Set(), // tool_use ids
      sawText: false,
      rateNotices: new Set(),
      msgId: null,
      finals: 0,
    };
    this.emit('state');
    return this.turn;
  }

  requestStop() {
    if (this.turn && !this.turn.stopRequested) {
      this.turn.stopRequested = true;
      this.emit('state');
    }
  }

  endTurn(outcome) {
    const t = this.turn;
    if (!t) return;
    for (const id of t.runningTools) {
      const item = this.tools.get(id);
      if (item && item.status === 'running') {
        item.status = outcome === 'done' ? 'done' : 'stopped';
        this.touch(item);
      }
    }
    for (const b of t.blocks.values()) {
      if (b.type === 'text' && b.item.streaming) {
        b.item.streaming = false;
        this.touch(b.item);
      }
    }
    this.turn = null;
    this.emit('state');
  }

  failTurn(error, details) {
    this.notice('error', error, details);
    this.endTurn('error');
  }

  finishStopped() {
    this.notice('stopped', 'Stopped');
    this.endTurn('stopped');
  }

  /* ---------- relayed host messages */

  handleEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    switch (ev.type) {
      case 'system': this.onSystem(ev); break;
      case 'stream_event': if (this.turn) this.onStream(ev); break;
      case 'assistant': if (this.turn) this.onAssistant(ev); break;
      case 'user': if (this.turn) this.onUser(ev); break;
      case 'result': this.onResult(ev); break;
      case 'rate_limit_event': this.onRateLimit(ev); break;
      case 'ffclaude_truncated':
        if (this.turn && ev.original_type === 'assistant') {
          this.notice('info', 'Part of Claude’s reply was too large to show here.');
        }
        break;
      default: break; // unknown event types are ignored
    }
  }

  handleExit(msg) {
    if (!this.turn) return;
    if (this.turn.stopRequested) { this.finishStopped(); return; }
    const m = msg || {};
    const how = m.signal ? `was terminated (${m.signal})` : `exited${m.code != null ? ` with code ${m.code}` : ''}`;
    const stderr = typeof m.stderr === 'string' ? m.stderr.trim() : '';
    this.failTurn(`Claude Code ${how} before finishing.`, stderr ? clipTail(stderr, 3000) : '');
  }

  handleError(error) {
    const text = error ? errText(error) : 'Could not start Claude Code.';
    if (this.turn) this.failTurn(text);
    else this.notice('error', text);
  }

  /* ---------- event handlers */

  onSystem(ev) {
    if (ev.subtype !== 'init') return;
    this.setSession(ev.session_id);
    const servers = Array.isArray(ev.mcp_servers) ? ev.mcp_servers : [];
    const browserServer = servers.find((s) => s && s.name === 'browser');
    const hasTools = Array.isArray(ev.tools) && ev.tools.some((t) => typeof t === 'string' && t.startsWith('mcp__browser__'));
    if (browserServer ? browserServer.status === 'connected' : hasTools) return;
    if (browserServer && browserServer.status === 'pending') {
      this.notice('warn', 'The browser tools are still loading; Claude may not be able to use the page yet.');
      return;
    }
    const why = browserServer ? `status: ${browserServer.status || 'unknown'}` : 'not started';
    this.notice('error',
      'The browser tools failed to load, so Claude can’t see or act on pages in this chat. '
      + 'Re-run install.py in the ffclaude folder, restart the browser, then start a new chat.',
      `MCP server “browser” ${why}.`);
  }

  textBlock(key, initial) {
    const item = this.add({ kind: 'assistant', text: initial || '', streaming: true });
    const b = { type: 'text', item, claimed: false };
    this.turn.blocks.set(key, b);
    return b;
  }

  onStream(ev) {
    const t = this.turn;
    const e = ev.event;
    if (!e || typeof e !== 'object') return;
    if (e.type === 'message_start') {
      t.msgId = (e.message && e.message.id) || ev.api_message_id || t.msgId;
      return;
    }
    const msgId = ev.api_message_id || t.msgId || 'msg';
    const key = `${msgId}:${e.index}`;
    switch (e.type) {
      case 'content_block_start': {
        const cb = e.content_block || {};
        if (cb.type === 'text') {
          this.textBlock(key, typeof cb.text === 'string' ? cb.text : '');
          t.streamingText = true;
        } else if (cb.type === 'tool_use') {
          const item = this.ensureTool(cb.id, cb.name, null);
          t.blocks.set(key, { type: 'tool_use', item, json: '' });
          t.streamingText = false;
        } else {
          t.streamingText = false; // thinking / redacted_thinking: the "Thinking…" indicator covers it
        }
        this.emit('state');
        break;
      }
      case 'content_block_delta': {
        const d = e.delta || {};
        let b = t.blocks.get(key);
        if (d.type === 'text_delta' && typeof d.text === 'string') {
          if (!b) { b = this.textBlock(key, ''); t.streamingText = true; this.emit('state'); }
          if (b.type !== 'text') break;
          b.item.text += d.text;
          if (b.item.text.trim()) t.sawText = true;
          this.touch(b.item);
        } else if (d.type === 'input_json_delta' && b && b.type === 'tool_use' && typeof d.partial_json === 'string') {
          if (b.json.length < 200000) b.json += d.partial_json;
        }
        break;
      }
      case 'content_block_stop': {
        const b = t.blocks.get(key);
        if (b && b.type === 'text') {
          if (b.item.streaming) { b.item.streaming = false; this.touch(b.item); }
          t.streamingText = false;
          this.emit('state');
        } else if (b && b.type === 'tool_use' && !b.item.hasInput && b.json) {
          try { this.setToolInput(b.item, JSON.parse(b.json)); } catch { /* the assistant event will carry it */ }
        }
        break;
      }
      case 'message_stop':
        if (t.streamingText) { t.streamingText = false; this.emit('state'); }
        break;
      default:
        break;
    }
  }

  onAssistant(ev) {
    const t = this.turn;
    const m = ev.message;
    if (!m || !Array.isArray(m.content)) return;
    const prefix = `${m.id}:`;
    for (const block of m.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        const text = typeof block.text === 'string' ? block.text : '';
        if (!text.trim()) continue;
        const mine = [...t.blocks.entries()].filter(([k, b]) => b.type === 'text' && k.startsWith(prefix)).map(([, b]) => b);
        if (mine.some((b) => b.claimed && b.item.text === text)) continue; // already seen (repeated event)
        let match = mine.find((b) => !b.claimed && b.item.text === text)
          || mine.find((b) => !b.claimed && (text.startsWith(b.item.text) || b.item.text.startsWith(text)));
        if (match) {
          match.claimed = true;
          if (match.item.text !== text) { match.item.text = text; this.touch(match.item); }
        } else {
          // Text we did not stream (e.g. partial messages were lost): render it now.
          match = { type: 'text', item: this.add({ kind: 'assistant', text, streaming: false }), claimed: true };
          t.blocks.set(`${prefix}final${t.finals++}`, match);
        }
        t.sawText = true;
      } else if (block.type === 'tool_use') {
        this.ensureTool(block.id, block.name, block.input && typeof block.input === 'object' ? block.input : null);
      }
    }
  }

  onUser(ev) {
    const content = ev.message && ev.message.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_result') continue;
      const item = this.ensureTool(block.tool_use_id, null, null);
      item.status = block.is_error ? 'error' : 'done';
      if (block.is_error) item.error = clip(toolResultText(block.content), 4000) || 'The tool reported an error.';
      this.turn.runningTools.delete(item.toolId);
      this.touch(item);
    }
    this.emit('state');
  }

  ensureTool(id, name, input) {
    const toolId = typeof id === 'string' && id ? id : `tool-${this.nextId}`;
    let item = this.tools.get(toolId);
    if (!item) {
      item = this.add({ kind: 'tool', toolId, name: name || 'tool', label: toolLabel(name, input), status: 'running' });
      this.tools.set(toolId, item);
      if (this.turn) this.turn.runningTools.add(toolId);
    } else if (name && item.name === 'tool') {
      item.name = name;
      item.label = toolLabel(name, input);
      this.touch(item);
    }
    if (input) this.setToolInput(item, input);
    return item;
  }

  setToolInput(item, input) {
    if (!input || typeof input !== 'object' || item.hasInput) return;
    item.hasInput = true;
    const label = toolLabel(item.name, input);
    if (label !== item.label) { item.label = label; this.touch(item); }
  }

  onResult(ev) {
    this.setSession(ev.session_id);
    const t = this.turn;
    if (!t) return;
    if (t.stopRequested) { this.finishStopped(); return; }
    const failed = ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype !== 'success');
    if (failed) {
      this.failTurn(resultErrorText(ev));
      return;
    }
    if (!t.sawText && typeof ev.result === 'string' && ev.result.trim()) {
      this.add({ kind: 'assistant', text: ev.result, streaming: false });
    }
    this.endTurn('done');
  }

  onRateLimit(ev) {
    const info = ev.rate_limit_info || {};
    const status = info.status;
    if (!status || status === 'allowed') return;
    if (!this.turn) return;
    if (this.turn.rateNotices.has(status)) return;
    this.turn.rateNotices.add(status);
    const when = formatReset(info.resetsAt);
    if (status === 'allowed_warning') {
      this.notice('warn', `You’re close to your Claude usage limit${when ? ` (it resets ${when})` : ''}.`);
    } else {
      this.notice('warn', `You’ve reached your Claude usage limit${when ? `; it resets ${when}` : ''}.`);
    }
  }

  /* ---------- persistence */

  toJSON() {
    const items = [];
    for (const it of this.items) {
      const s = serializeItem(it);
      if (s) items.push(s);
    }
    return { sessionId: this.sessionId, running: this.running, items: items.slice(-MAX_SAVED_ITEMS) };
  }

  load(saved) {
    this.reset();
    if (!saved || typeof saved !== 'object') return;
    this.sessionId = typeof saved.sessionId === 'string' && saved.sessionId ? saved.sessionId : null;
    for (const raw of Array.isArray(saved.items) ? saved.items : []) {
      const it = deserializeItem(raw);
      if (it) this.add(it);
    }
  }
}

function serializeItem(it) {
  const str = (s, n = MAX_SAVED_TEXT) => String(s == null ? '' : s).slice(0, n);
  switch (it.kind) {
    case 'user': return { kind: 'user', text: str(it.text) };
    case 'assistant': return it.text && it.text.trim() ? { kind: 'assistant', text: str(it.text) } : null;
    case 'tool': return { kind: 'tool', name: str(it.name, 200), label: str(it.label, 300), status: it.status, error: str(it.error, 4000) };
    case 'notice': return { kind: 'notice', level: it.level, text: str(it.text, 4000), details: str(it.details, 4000) };
    default: return null;
  }
}

function deserializeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const s = (v) => (typeof v === 'string' ? v : '');
  switch (raw.kind) {
    case 'user': return { kind: 'user', text: s(raw.text) };
    case 'assistant': return s(raw.text).trim() ? { kind: 'assistant', text: s(raw.text), streaming: false } : null;
    case 'tool': {
      const status = ['done', 'error', 'stopped'].includes(raw.status) ? raw.status : 'stopped';
      return { kind: 'tool', name: s(raw.name) || 'tool', label: s(raw.label) || 'Used a tool', status, error: s(raw.error), hasInput: true };
    }
    case 'notice': {
      const level = ['error', 'warn', 'info', 'stopped'].includes(raw.level) ? raw.level : 'info';
      return { kind: 'notice', level, text: s(raw.text), details: s(raw.details) };
    }
    default: return null;
  }
}

/* ================================================================== exports for node */

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { renderMarkdownInto, safeHref, toolLabel, toolResultText, ChatModel, serializeItem, deserializeItem, formatReset };
}

/* ================================================================== sidebar UI */

const EXAMPLE_PROMPTS = [
  'Summarise this page',
  'Find the contact email on this site',
  'Fill in this form with test data and show me before submitting',
];

function initSidebar() {
  const $ = (id) => document.getElementById(id);
  const els = {
    banner: $('bridgeBanner'),
    bridgeTitle: $('bridgeTitle'),
    bridgeError: $('bridgeError'),
    bridgeHint: $('bridgeHint'),
    retryBtn: $('retryBtn'),
    newChatBtn: $('newChatBtn'),
    settingsBtn: $('settingsBtn'),
    chatView: $('chatView'),
    scroller: $('scroller'),
    empty: $('emptyState'),
    examples: $('examples'),
    log: $('log'),
    thinking: $('thinking'),
    composer: $('composer'),
    input: $('input'),
    sendBtn: $('sendBtn'),
    sendLabel: $('sendLabel'),
    settings: $('settings'),
    settingsDone: $('settingsDone'),
    modelSelect: $('modelSelect'),
    askToggle: $('askToggle'),
    groupTabsToggle: $('groupTabsToggle'),
    siteList: $('siteList'),
    siteEmpty: $('siteEmpty'),
    tabHost: $('tabHost'),
    shareToggle: $('shareToggle'),
    resumeBtn: $('resumeBtn'),
  };

  const ui = {
    windowId: null,
    chatId: null,
    ready: false,
    status: null,
    currentTab: null,
    settings: { model: '', askPerSite: true, groupTabs: true, allowedSites: [] },
    nodes: new Map(),   // item id -> element
    dirty: new Map(),   // item id -> item awaiting re-render
    flushQueued: false,
    stick: true,        // keep the log scrolled to the bottom
    pendingPerms: new Set(),
    stopTimer: null,
    saveTimer: null,
    view: 'chat',
  };

  const model = new ChatModel({
    added: (item) => { renderNewItem(item); scheduleSave(); },
    changed: (item) => { ui.dirty.set(item.id, item); queueFlush(); scheduleSave(); },
    state: () => { updateTurnUi(); scheduleSave(); },
    session: () => scheduleSave(),
  });

  /* ---------------------------------------------------------- rendering */

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }

  function detailsBlock(summary, body) {
    const d = el('details', 'details');
    d.appendChild(el('summary', null, summary));
    d.appendChild(el('pre', 'details-body', body));
    return d;
  }

  function buildItem(item) {
    switch (item.kind) {
      case 'user': {
        const row = el('div', 'msg user');
        row.appendChild(el('div', 'bubble'));
        return row;
      }
      case 'assistant': {
        const row = el('div', 'msg assistant');
        row.appendChild(el('div', 'md'));
        return row;
      }
      case 'tool': {
        const row = el('div', 'tool');
        const icon = el('span', 'tool-icon');
        icon.setAttribute('aria-hidden', 'true');
        row.appendChild(icon);
        row.appendChild(el('span', 'tool-label'));
        row.appendChild(el('span', 'visually-hidden tool-state'));
        return row;
      }
      case 'notice':
      default: {
        const row = el('div', 'notice');
        row.appendChild(el('p', 'notice-text'));
        return row;
      }
    }
  }

  const TOOL_STATE_TEXT = { running: 'in progress', done: 'done', error: 'failed', stopped: 'stopped' };
  const TOOL_ICON = { running: '', done: '✓', error: '✗', stopped: '–' };

  function updateItem(node, item) {
    switch (item.kind) {
      case 'user':
        node.firstChild.textContent = item.text;
        break;
      case 'assistant': {
        const md = node.firstChild;
        md.replaceChildren();
        renderMarkdownInto(md, item.text, document);
        node.hidden = !item.text.trim();
        node.setAttribute('aria-busy', item.streaming ? 'true' : 'false');
        break;
      }
      case 'tool': {
        node.dataset.status = item.status;
        node.querySelector('.tool-icon').textContent = TOOL_ICON[item.status] || '';
        node.querySelector('.tool-label').textContent = item.label;
        node.querySelector('.tool-state').textContent = ` (${TOOL_STATE_TEXT[item.status] || item.status})`;
        const old = node.querySelector('details');
        if (item.status === 'error' && item.error) {
          if (!old) node.appendChild(detailsBlock('Show error', item.error));
          else old.querySelector('pre').textContent = item.error;
        } else if (old) {
          old.remove();
        }
        break;
      }
      case 'notice':
      default: {
        node.dataset.level = item.level;
        node.setAttribute('role', item.level === 'error' ? 'alert' : 'status');
        node.querySelector('.notice-text').textContent = item.text;
        if (item.details && !node.querySelector('details')) node.appendChild(detailsBlock('Details', item.details));
        break;
      }
    }
  }

  function renderNewItem(item) {
    const node = buildItem(item);
    updateItem(node, item);
    ui.nodes.set(item.id, node);
    els.log.appendChild(node);
    updateEmpty();
    queueFlush();
  }

  function queueFlush() {
    if (ui.flushQueued) return;
    ui.flushQueued = true;
    requestAnimationFrame(flush);
  }

  function flush() {
    ui.flushQueued = false;
    for (const [id, item] of ui.dirty) {
      const node = ui.nodes.get(id);
      if (node) updateItem(node, item);
    }
    ui.dirty.clear();
    if (ui.stick) els.scroller.scrollTop = els.scroller.scrollHeight;
  }

  function clearLog() {
    ui.nodes.clear();
    ui.dirty.clear();
    els.log.replaceChildren();
  }

  function updateEmpty() {
    els.empty.hidden = model.items.length > 0 || ui.pendingPerms.size > 0 || model.running;
  }

  function updateTurnUi() {
    const running = model.running;
    els.sendBtn.classList.toggle('is-stop', running);
    if (running) {
      const label = model.stopping ? 'Stopping…' : 'Stop';
      els.sendBtn.setAttribute('aria-label', label);
      els.sendBtn.title = model.stopping ? 'Stopping…' : 'Stop (Esc)';
      els.sendLabel.textContent = label;
      els.sendBtn.disabled = model.stopping;
    } else {
      els.sendBtn.setAttribute('aria-label', 'Send');
      els.sendBtn.title = 'Send (Enter)';
      els.sendLabel.textContent = 'Send';
      els.sendBtn.disabled = !els.input.value.trim();
      clearTimeout(ui.stopTimer);
      // The turn is over (finished, stopped or failed): nobody is waiting for a pending site question.
      for (const p of [...ui.pendingPerms]) p.answer('deny');
    }
    els.thinking.hidden = !model.thinking;
    updateEmpty();
    queueFlush();
  }

  /* ---------------------------------------------------------- persistence (per window, storage.session) */

  const storageKey = () => `ffclaude.sidebar.${ui.windowId}`;

  function scheduleSave() {
    if (!ui.ready) return;
    clearTimeout(ui.saveTimer);
    ui.saveTimer = setTimeout(saveNow, 400);
  }

  function saveNow() {
    clearTimeout(ui.saveTimer);
    if (!ui.ready || ui.windowId == null || !browser.storage.session) return;
    const data = { v: 1, chatId: ui.chatId, ...model.toJSON() };
    browser.storage.session.set({ [storageKey()]: data }).catch(() => {});
  }

  async function restore() {
    let saved = null;
    try {
      if (browser.storage.session) saved = (await browser.storage.session.get(storageKey()))[storageKey()];
    } catch { saved = null; }
    if (saved && saved.v === 1 && typeof saved.chatId === 'string' && saved.chatId) {
      ui.chatId = saved.chatId;
      clearLog();
      model.load(saved); // re-renders through the model's `added` hook
      if (saved.running) {
        // The sidebar closed mid-turn: make sure that turn is really over, and say so.
        browser.runtime.sendMessage({ type: 'chat_stop', chatId: ui.chatId }).catch(() => {});
        model.notice('warn', 'Interrupted: the sidebar was closed while Claude was working. Send a message to continue.');
      }
    } else {
      ui.chatId = crypto.randomUUID();
    }
  }

  /* ---------------------------------------------------------- chat actions */

  async function send(textArg) {
    const text = String(textArg != null ? textArg : els.input.value).trim();
    if (!text || model.running || !ui.ready) return;
    showView('chat');
    if (textArg == null) { els.input.value = ''; autoGrow(); }
    ui.stick = true;
    const turn = model.beginTurn(text);
    let res;
    try {
      res = await browser.runtime.sendMessage({
        type: 'chat_send',
        chatId: ui.chatId,
        sessionId: model.sessionId,
        model: ui.settings.model || null,
        text,
        windowId: ui.windowId,
      });
    } catch (e) {
      res = { ok: false, error: errText(e) };
    }
    if ((!res || !res.ok) && model.turn === turn) {
      model.failTurn((res && res.error) || 'Could not reach the ffclaude background script.');
    }
    refreshStatus(); // sending clears an on-page Stop for the active tab
  }

  function stop() {
    if (!model.running || model.stopping) return;
    const turn = model.turn;
    model.requestStop();
    browser.runtime.sendMessage({ type: 'chat_stop', chatId: ui.chatId }).catch(() => {});
    clearTimeout(ui.stopTimer);
    // The host interrupts within ~6 s (SIGINT, SIGTERM, SIGKILL); don't leave the UI stuck if no exit arrives.
    ui.stopTimer = setTimeout(() => { if (model.turn === turn) model.finishStopped(); }, 8000);
  }

  function newChat() {
    for (const p of [...ui.pendingPerms]) p.answer('deny');
    if (ui.chatId) browser.runtime.sendMessage({ type: 'chat_close', chatId: ui.chatId }).catch(() => {});
    clearTimeout(ui.stopTimer);
    model.reset();
    clearLog();
    ui.chatId = crypto.randomUUID();
    ui.stick = true;
    updateTurnUi();
    saveNow();
    showView('chat');
    els.input.focus();
  }

  /* ---------------------------------------------------------- site permission cards */

  function askPermission(host) {
    showView('chat');
    return new Promise((resolve) => {
      const card = el('div', 'perm-card');
      card.setAttribute('role', 'group');
      card.setAttribute('aria-label', `Site permission for ${host}`);
      const q = el('p', 'perm-title');
      q.appendChild(document.createTextNode('Allow Claude to act on '));
      q.appendChild(el('strong', null, host));
      q.appendChild(document.createTextNode('?'));
      card.appendChild(q);
      card.appendChild(el('p', 'perm-hint', 'Claude will be able to read and interact with pages on this site.'));
      const actions = el('div', 'perm-actions');
      const entry = {
        answer(choice) {
          if (!ui.pendingPerms.has(entry)) return;
          ui.pendingPerms.delete(entry);
          card.remove();
          if (choice === 'once') model.notice('info', `Allowed Claude on ${host} for this chat.`);
          else if (choice === 'always') model.notice('info', `Always allowed on ${host}. You can change this in Settings.`);
          else model.notice('info', `Not allowed on ${host}.`);
          resolve(choice);
          updateEmpty();
        },
      };
      const btn = (label, choice, cls) => {
        const b = el('button', `btn ${cls}`, label);
        b.type = 'button';
        b.addEventListener('click', () => entry.answer(choice));
        actions.appendChild(b);
        return b;
      };
      const buttons = [
        btn('Allow for this chat', 'once', 'primary'),
        btn('Always allow', 'always', 'secondary'),
        btn('Deny', 'deny', 'ghost'),
      ];
      card.appendChild(actions);
      ui.pendingPerms.add(entry);
      els.log.appendChild(card);
      ui.stick = true;
      updateEmpty();
      queueFlush();
      // Claude decides when this card appears, so a click or key press meant for something else must not answer it:
      // the buttons wake up after a moment (as Firefox's own permission prompts do), and focus never jumps to them.
      // If the user isn't typing, focus goes to the card itself; Tab then reaches the buttons.
      for (const b of buttons) b.disabled = true;
      card.tabIndex = -1;
      setTimeout(() => {
        for (const b of buttons) b.disabled = false;
        const typing = document.activeElement && ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName);
        if (document.hasFocus() && !typing && ui.pendingPerms.has(entry)) card.focus({ preventScroll: true });
      }, 600);
    });
  }

  /* ---------------------------------------------------------- views */

  function showView(view) {
    if (ui.view === view) return;
    ui.view = view;
    const settings = view === 'settings';
    els.settings.hidden = !settings;
    els.chatView.hidden = settings;
    els.settingsBtn.setAttribute('aria-pressed', settings ? 'true' : 'false');
    if (settings) els.settingsDone.focus();
    else queueFlush();
  }

  /* ---------------------------------------------------------- status, banner, footer */

  async function refreshStatus() {
    try { applyStatus(await browser.runtime.sendMessage({ type: 'get_status' })); } catch { /* background not ready */ }
  }

  function applyStatus(s) {
    if (!s || typeof s !== 'object') return;
    ui.status = {
      bridgeConnected: !!s.bridgeConnected,
      bridgeError: typeof s.bridgeError === 'string' ? s.bridgeError : '',
      versionProblem: s.versionProblem && typeof s.versionProblem.text === 'string'
        ? { level: s.versionProblem.level === 'error' ? 'error' : 'warn', text: s.versionProblem.text }
        : null,
      mcpTabs: Array.isArray(s.mcpTabs) ? s.mcpTabs : [],
      stoppedTabs: Array.isArray(s.stoppedTabs) ? s.stoppedTabs : [],
    };
    renderBanner();
    renderFooter();
  }

  function renderBanner() {
    const s = ui.status;
    const problem = s && s.bridgeConnected ? s.versionProblem : null;
    els.banner.hidden = !s || (s.bridgeConnected && !problem);
    els.banner.classList.toggle('info', !!problem && problem.level === 'warn');
    if (!s || els.banner.hidden) return;
    if (problem) {
      // The add-on updated itself but the bridge (a git checkout) didn't, or the other way round.
      els.bridgeTitle.textContent = problem.level === 'error' ? 'ffclaude needs updating' : 'ffclaude versions differ';
      els.bridgeError.textContent = problem.text;
      els.bridgeHint.hidden = true;
      if (!els.retryBtn.disabled) els.retryBtn.textContent = 'Reconnect';
    } else {
      els.bridgeTitle.textContent = 'Claude Code isn’t connected';
      els.bridgeError.textContent = s.bridgeError || 'The ffclaude bridge is not running.';
      els.bridgeHint.hidden = false;
      if (!els.retryBtn.disabled) els.retryBtn.textContent = 'Retry';
    }
  }

  function describeTabLocation(tab) {
    if (!tab || !tab.url) return 'No page';
    let u;
    try { u = new URL(tab.url); } catch { return clip(tab.url, 50); }
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname;
    if (u.protocol === 'file:') return 'Local file';
    if (u.href === 'about:newtab' || u.href === 'about:home') return 'New tab';
    if (u.href === 'about:blank') return 'Blank page';
    if (u.protocol === 'moz-extension:') return 'Extension page';
    return clip(`${u.protocol}${u.pathname}`, 50);
  }

  function renderFooter() {
    const tab = ui.currentTab;
    const s = ui.status || { mcpTabs: [], stoppedTabs: [] };
    els.tabHost.textContent = describeTabLocation(tab);
    els.tabHost.title = tab && tab.url ? tab.url : '';
    els.shareToggle.disabled = !tab;
    els.shareToggle.checked = !!tab && s.mcpTabs.includes(tab.id);
    els.resumeBtn.hidden = !(tab && s.stoppedTabs.includes(tab.id));
  }

  async function refreshTab() {
    try {
      const [tab] = await browser.tabs.query({ active: true, windowId: ui.windowId });
      ui.currentTab = tab || null;
    } catch {
      ui.currentTab = null;
    }
    renderFooter();
  }

  /* ---------------------------------------------------------- settings */

  async function loadSettings() {
    let s = {};
    try { s = await browser.storage.local.get(['model', 'askPerSite', 'groupTabs', 'allowedSites']); } catch { /* defaults */ }
    ui.settings = {
      model: typeof s.model === 'string' ? s.model : '',
      askPerSite: s.askPerSite !== false,
      groupTabs: s.groupTabs !== false, // missing key = on
      allowedSites: Array.isArray(s.allowedSites) ? s.allowedSites.filter((h) => typeof h === 'string') : [],
    };
    renderSettings();
  }

  function renderSettings() {
    const { model: m, askPerSite, groupTabs, allowedSites } = ui.settings;
    if (m && ![...els.modelSelect.options].some((o) => o.value === m)) {
      const opt = el('option', null, m);
      opt.value = m;
      els.modelSelect.appendChild(opt);
    }
    els.modelSelect.value = m;
    els.askToggle.checked = askPerSite;
    els.groupTabsToggle.checked = groupTabs;
    els.siteList.replaceChildren();
    for (const host of allowedSites) {
      const li = el('li', 'site');
      li.appendChild(el('span', 'site-host', host));
      const rm = el('button', 'btn small ghost', 'Remove');
      rm.type = 'button';
      rm.setAttribute('aria-label', `Remove ${host}`);
      rm.addEventListener('click', async () => {
        const cur = (await browser.storage.local.get('allowedSites')).allowedSites || [];
        await browser.storage.local.set({ allowedSites: cur.filter((h) => h !== host) });
      });
      li.appendChild(rm);
      els.siteList.appendChild(li);
    }
    els.siteEmpty.hidden = allowedSites.length > 0;
  }

  /* ---------------------------------------------------------- composer */

  function autoGrow() {
    els.input.style.height = 'auto';
    els.input.style.height = `${Math.min(els.input.scrollHeight, 200)}px`;
    if (!model.running) els.sendBtn.disabled = !els.input.value.trim();
  }

  /* ---------------------------------------------------------- event wiring */

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || typeof msg !== 'object') return undefined;
    // Only the background (and other extension pages) talk to the sidebar. A message from a tab comes from a content
    // script running in a web page: never let it show status text, stop chats or ask for permissions.
    if (!sender || sender.tab || sender.id !== browser.runtime.id) return undefined;
    switch (msg.type) {
      case 'chat_event':
        if (ui.chatId && msg.chatId === ui.chatId) model.handleEvent(msg.event);
        return undefined;
      case 'chat_exit':
        if (ui.chatId && msg.chatId === ui.chatId) model.handleExit(msg);
        return undefined;
      case 'chat_error':
        if (ui.chatId && msg.chatId === ui.chatId) model.handleError(msg.error);
        return undefined;
      case 'status':
        applyStatus(msg.status);
        return undefined;
      case 'tab_stopped':
        if (model.running) stop();
        return undefined;
      case 'permission_request':
        if (ui.windowId == null || msg.windowId !== ui.windowId) return undefined;
        if (msg.chatId && msg.chatId !== ui.chatId) return undefined; // another chat's request
        // No turn of ours is running, so this comes from a turn that is already over: refuse it.
        if (!model.running) return Promise.resolve('deny');
        return askPermission(String(msg.host || 'this site'));
      default:
        return undefined; // messages meant for the background (chat_send from other sidebars, …)
    }
  });

  els.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    if (model.running) stop();
    else send();
  });

  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!model.running) send();
    } else if (e.key === 'Escape' && model.running) {
      e.preventDefault();
      stop();
    }
  });
  els.input.addEventListener('input', autoGrow);

  els.scroller.addEventListener('scroll', () => {
    const s = els.scroller;
    ui.stick = s.scrollHeight - s.scrollTop - s.clientHeight < 60;
  }, { passive: true });

  // Links in Claude's replies open in a new tab of this window.
  els.log.addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a) return;
    const href = safeHref(a.getAttribute('href'));
    if (href && href.startsWith('mailto:')) return; // default: hand off to the mail client
    e.preventDefault();
    if (href) browser.tabs.create({ url: href, active: true, windowId: ui.windowId ?? undefined }).catch(() => {});
  });

  for (const prompt of EXAMPLE_PROMPTS) {
    const b = el('button', 'example', prompt);
    b.type = 'button';
    b.addEventListener('click', () => send(prompt));
    const li = el('li');
    li.appendChild(b);
    els.examples.appendChild(li);
  }

  els.newChatBtn.addEventListener('click', newChat);
  els.settingsBtn.addEventListener('click', () => showView(ui.view === 'settings' ? 'chat' : 'settings'));
  els.settingsDone.addEventListener('click', () => { showView('chat'); els.settingsBtn.focus(); });

  els.retryBtn.addEventListener('click', async () => {
    // With a version problem the bridge is running, but an old copy: Reconnect starts the updated one.
    const restart = !!(ui.status && ui.status.bridgeConnected && ui.status.versionProblem);
    els.retryBtn.disabled = true;
    els.retryBtn.textContent = 'Connecting…';
    try { await browser.runtime.sendMessage({ type: 'reconnect_bridge', restart }); } catch { /* ignore */ }
    setTimeout(async () => {
      els.retryBtn.disabled = false;
      await refreshStatus();
      renderBanner();
    }, 1500);
  });

  els.shareToggle.addEventListener('change', async () => {
    const tab = ui.currentTab;
    if (!tab) return;
    try {
      applyStatus(await browser.runtime.sendMessage({ type: 'share_tab', tabId: tab.id, share: els.shareToggle.checked }));
    } catch {
      renderFooter();
    }
  });

  els.resumeBtn.addEventListener('click', async () => {
    const tab = ui.currentTab;
    if (!tab) return;
    try { await browser.runtime.sendMessage({ type: 'resume_tab', tabId: tab.id }); } catch { /* ignore */ }
    refreshStatus();
  });

  els.modelSelect.addEventListener('change', () => {
    browser.storage.local.set({ model: els.modelSelect.value }).catch(() => {});
  });
  els.askToggle.addEventListener('change', () => {
    browser.storage.local.set({ askPerSite: els.askToggle.checked }).catch(() => {});
  });
  // Read by background.js directly; no message needed.
  els.groupTabsToggle.addEventListener('change', () => {
    browser.storage.local.set({ groupTabs: els.groupTabsToggle.checked }).catch(() => {});
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.model || changes.askPerSite || changes.groupTabs || changes.allowedSites)) loadSettings();
  });

  window.addEventListener('pagehide', () => {
    // Best effort: a turn nobody can see or stop should not keep acting on pages.
    if (model.running && ui.chatId) browser.runtime.sendMessage({ type: 'chat_stop', chatId: ui.chatId }).catch(() => {});
    saveNow();
  });

  /* ---------------------------------------------------------- start */

  (async () => {
    updateTurnUi();
    try {
      const win = await browser.windows.getCurrent();
      ui.windowId = win.id;
    } catch { ui.windowId = null; }
    await Promise.all([loadSettings(), restore()]); // restore() always sets ui.chatId
    ui.ready = true;
    updateTurnUi();
    saveNow();
    if (ui.windowId != null) {
      browser.tabs.onActivated.addListener((info) => { if (info.windowId === ui.windowId) refreshTab(); });
      browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (tab && tab.active && tab.windowId === ui.windowId) { ui.currentTab = tab; renderFooter(); }
      }, { windowId: ui.windowId, properties: ['url', 'status', 'title'] });
    }
    await Promise.all([refreshTab(), refreshStatus()]);
    if (!ui.status) setTimeout(refreshStatus, 1000);
    ui.stick = true;
    queueFlush();
  })();
}

if (typeof browser !== 'undefined' && typeof document !== 'undefined' && document.getElementById('log')) {
  initSidebar();
}
