'use strict';
/*
 * ffclaude content script. Injected on demand (by the background script) into tabs Claude works with.
 * Answers {op: ...} messages from the background script: page outline, element search, simulated
 * mouse/keyboard input, form filling, JavaScript evaluation, console capture and the on-page indicator.
 *
 * Firefox gives extensions no trusted-input API, so input is simulated with DOM events; default actions
 * the browser would normally perform (typing, focus moves, form submission, scrolling) are emulated.
 */
(() => {
  if (window.__ffclaudeLoaded) return;
  window.__ffclaudeLoaded = true;

  // A copy of this script from before the add-on restarted (to update, say) is gone, but the indicator it drew can
  // still be on the page, with a Stop button that no longer does anything.
  if (window === window.top) for (const old of document.querySelectorAll('ffclaude-indicator')) old.remove();

  const PAGE = window.wrappedJSObject; // the page's own window (Firefox "waived Xray")

  /* ================================================================ refs */

  const refToEl = new Map();
  const elToRef = new WeakMap();
  let refSeq = 0;

  function refOf(el) {
    let r = elToRef.get(el);
    if (!r) {
      r = `ref_${++refSeq}`;
      elToRef.set(el, r);
      refToEl.set(r, new WeakRef(el));
    }
    return r;
  }

  function byRef(ref) {
    const w = refToEl.get(String(ref).trim());
    const el = w && w.deref();
    if (!el || !el.isConnected) {
      throw new Error(`Element ${ref} was not found; the page may have changed. Call read_page or find again to get fresh refs.`);
    }
    return el;
  }

  /* ================================================================ roles & names */

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'BASE', 'FFCLAUDE-INDICATOR']);
  const NAME_FROM_CONTENT = new Set(['link', 'button', 'heading', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'checkbox', 'radio', 'switch', 'treeitem', 'cell', 'columnheader', 'rowheader', 'tooltip', 'label', 'legend', 'summary']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem', 'file']);
  // Structural roles read_page (filter "all") leaves out unless the element has a name or is interactive.
  const UNNAMED_SKIPPED_ROLES = new Set(['group', 'label', 'blockquote', 'figure', 'term', 'definition', 'code', 'legend']);
  const MAX_NODES = 60000; // elements visited per read_page / find call

  function inputRole(el) {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    switch (t) {
      case 'hidden': return null;
      case 'checkbox': return 'checkbox';
      case 'radio': return 'radio';
      case 'button': case 'submit': case 'reset': case 'image': case 'color': return 'button';
      case 'range': return 'slider';
      case 'number': return 'spinbutton';
      case 'search': return 'searchbox';
      case 'file': return 'file';
      default: return el.hasAttribute('list') ? 'combobox' : 'textbox';
    }
  }

  function implicitRole(el) {
    switch (el.tagName) {
      case 'A': case 'AREA': return el.hasAttribute('href') ? 'link' : null;
      case 'BUTTON': return 'button';
      case 'INPUT': return inputRole(el);
      case 'TEXTAREA': return 'textbox';
      case 'SELECT': return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'OPTION': return 'option';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'IMG': return el.getAttribute('alt') === '' ? null : 'img';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return el.closest('article, section, main, aside, nav') ? null : 'banner';
      case 'FOOTER': return el.closest('article, section, main, aside, nav') ? null : 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'FORM': return 'form';
      case 'SEARCH': return 'search';
      case 'SECTION': return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : null;
      case 'ARTICLE': return 'article';
      case 'DIALOG': return 'dialog';
      case 'TABLE': return 'table';
      case 'TR': return 'row';
      case 'TD': return 'cell';
      case 'TH': return el.getAttribute('scope') === 'row' ? 'rowheader' : 'columnheader';
      case 'UL': case 'OL': case 'MENU': case 'DL': return 'list';
      case 'LI': return 'listitem';
      case 'DT': return 'term';
      case 'DD': return 'definition';
      case 'SUMMARY': return 'button';
      case 'DETAILS': case 'FIELDSET': return 'group';
      case 'LEGEND': return 'legend';
      case 'LABEL': return 'label';
      case 'P': return 'paragraph';
      case 'BLOCKQUOTE': return 'blockquote';
      case 'PRE': return 'code';
      case 'FIGURE': return 'figure';
      case 'HR': return 'separator';
      case 'PROGRESS': return 'progressbar';
      case 'METER': return 'meter';
      case 'IFRAME': case 'FRAME': return 'iframe';
      case 'VIDEO': return 'video';
      case 'AUDIO': return 'audio';
      case 'CANVAS': return 'canvas';
      case 'svg': case 'SVG': return el.getAttribute('aria-label') || el.querySelector?.('title') ? 'img' : null;
      default: return null;
    }
  }

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit === 'none' || explicit === 'presentation') return null;
    if (explicit) return explicit;
    const r = implicitRole(el);
    if (r) return r;
    if (el.isContentEditable && (el.getAttribute('contenteditable') ?? '') !== 'false' && !el.parentElement?.isContentEditable) return 'textbox';
    return null;
  }

  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

  function textOf(el) {
    // innerText respects CSS visibility but forces layout; textContent is cheap. Use innerText for small elements.
    try {
      return norm(el.childElementCount < 50 && typeof el.innerText === 'string' ? el.innerText : el.textContent);
    } catch { return norm(el.textContent); }
  }

  function labelledBy(el) {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    if (!ids.length) return '';
    const doc = el.ownerDocument;
    return norm(ids.map((id) => doc.getElementById(id)?.textContent || '').join(' '));
  }

  function accName(el, role) {
    const lb = labelledBy(el);
    if (lb) return lb;
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (['button', 'submit', 'reset'].includes(t)) return norm(el.value) || (t === 'submit' ? 'Submit' : t === 'reset' ? 'Reset' : '');
      if (t === 'image') return norm(el.getAttribute('alt')) || 'Submit';
      const labels = el.labels ? [...el.labels].map((l) => textOf(l)).filter(Boolean) : [];
      if (labels.length) return norm(labels.join(' '));
      const wrap = el.closest('label');
      if (wrap) return textOf(wrap);
      return norm(el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || '');
    }
    if (tag === 'IMG' || tag === 'AREA') return norm(el.getAttribute('alt') || el.getAttribute('title'));
    if (tag === 'svg' || tag === 'SVG') return norm(el.querySelector?.('title')?.textContent || '');
    if (tag === 'FIELDSET') { const lg = el.querySelector(':scope > legend'); if (lg) return textOf(lg); }
    if (tag === 'TABLE') { const cap = el.querySelector(':scope > caption'); if (cap) return textOf(cap); }
    if (tag === 'IFRAME' || tag === 'FRAME') return norm(el.getAttribute('title') || el.getAttribute('name') || '');
    if (role && NAME_FROM_CONTENT.has(role)) {
      let t = textOf(el);
      if (!t) {
        const img = el.querySelector('img[alt], svg title, [aria-label]');
        if (img) t = norm(img.getAttribute?.('alt') || img.getAttribute?.('aria-label') || img.textContent);
      }
      if (t) return t;
    }
    return norm(el.getAttribute('title') || '');
  }

  function isEditable(el) {
    if (!el) return false;
    if (el.tagName === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      return !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden', 'range', 'color'].includes(t) && !el.readOnly && !el.disabled;
    }
    return !!el.isContentEditable;
  }

  function isTextField(el) {
    return el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && isEditable(el)));
  }

  function isVisible(el) {
    try {
      if (typeof el.checkVisibility === 'function') {
        if (el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) return true;
        // display:contents elements have no box but their children render.
        return getComputedStyle(el).display === 'contents';
      }
      return el.getClientRects().length > 0;
    } catch { return true; }
  }

  function isInteractive(el, role) {
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick')) return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && Number(ti) >= 0 && el.tagName !== 'BODY') return true;
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return true;
    return false;
  }

  function flatChildren(el) {
    const sr = el.openOrClosedShadowRoot || el.shadowRoot;
    if (sr) return [...sr.children];
    if (el.tagName === 'SLOT') {
      const assigned = el.assignedElements({ flatten: true });
      return assigned.length ? assigned : [...el.children];
    }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      try {
        const d = el.contentDocument;
        return d && d.body ? [d.body] : [];
      } catch { return []; }
    }
    return [...el.children];
  }

  function ownTextNodes(el) {
    const root = el.openOrClosedShadowRoot || el.shadowRoot || el;
    const out = [];
    for (const n of root.childNodes) {
      if (n.nodeType === 3) { const t = norm(n.data); if (t) out.push(t); }
    }
    return out;
  }

  /* Geometry relative to the top-level viewport (adds same-origin iframe offsets). */
  function topRect(el) {
    const r = el.getBoundingClientRect();
    let x = r.left; let y = r.top;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window && win.frameElement) {
      const fr = win.frameElement.getBoundingClientRect();
      x += fr.left + win.frameElement.clientLeft;
      y += fr.top + win.frameElement.clientTop;
      win = win.parent;
    }
    return { left: x, top: y, width: r.width, height: r.height, right: x + r.width, bottom: y + r.height };
  }

  function isOffscreen(el) {
    const r = topRect(el);
    if (r.width === 0 && r.height === 0) return false;
    return r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth;
  }

  function shortUrl(href) {
    try {
      const u = new URL(href, location.href);
      return u.origin === location.origin ? `${u.pathname}${u.search}${u.hash}` : u.href;
    } catch { return href; }
  }

  function describe(el, role, name) {
    const parts = [role || el.tagName.toLowerCase()];
    if (name) parts.push(JSON.stringify(clip(name, 120)));
    parts.push(`[${refOf(el)}]`);
    const tag = el.tagName;
    if (role === 'link' && el.getAttribute('href')) parts.push(`href=${JSON.stringify(clip(shortUrl(el.getAttribute('href')), 120))}`);
    if (role === 'heading') parts.push(`level=${tag.match(/^H(\d)$/)?.[1] || el.getAttribute('aria-level') || '?'}`);
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (!['text', 'checkbox', 'radio', 'button', 'submit'].includes(t) || tag === 'TEXTAREA') parts.push(`type=${tag === 'TEXTAREA' ? 'textarea' : t}`);
      if (['checkbox', 'radio'].includes(t)) parts.push(el.checked ? 'checked' : 'unchecked');
      else if (!['button', 'submit', 'reset', 'image', 'file'].includes(t)) {
        const v = t === 'password' ? (el.value ? '•'.repeat(Math.min(el.value.length, 8)) : '') : el.value;
        parts.push(`value=${JSON.stringify(clip(String(v ?? ''), 200))}`);
        const ph = el.getAttribute('placeholder');
        if (ph && ph !== name) parts.push(`placeholder=${JSON.stringify(clip(ph, 80))}`);
      }
      if (t === 'file' && el.files && el.files.length) parts.push(`files=${JSON.stringify([...el.files].map((f) => f.name).join(', '))}`);
      if (el.required) parts.push('required');
      if (el.readOnly) parts.push('readonly');
    }
    if (tag === 'SELECT') {
      const sel = [...el.selectedOptions].map((o) => norm(o.textContent));
      parts.push(`value=${JSON.stringify(clip(sel.join(', '), 120))}`);
      parts.push(`options=${el.options.length}`);
    }
    if (tag === 'OPTION' && el.selected) parts.push('selected');
    if (el.isContentEditable && role === 'textbox' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
      parts.push(`value=${JSON.stringify(clip(textOf(el), 200))}`);
    }
    const ariaChecked = el.getAttribute('aria-checked');
    if (ariaChecked && tag !== 'INPUT') parts.push(ariaChecked === 'true' ? 'checked' : ariaChecked === 'mixed' ? 'mixed' : 'unchecked');
    const exp = el.getAttribute('aria-expanded');
    if (exp) parts.push(exp === 'true' ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-pressed') === 'true') parts.push('pressed');
    if (el.getAttribute('aria-selected') === 'true' && tag !== 'OPTION') parts.push('selected');
    if (el.getAttribute('aria-current') && el.getAttribute('aria-current') !== 'false') parts.push('current');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (el === deepActive()) parts.push('focused');
    if (role === 'img' && tag === 'IMG' && !name) parts.push(`src=${JSON.stringify(clip(shortUrl(el.getAttribute('src') || ''), 80))}`);
    if (isOffscreen(el)) parts.push('(offscreen)');
    return parts.join(' ');
  }

  function deepActive() {
    let a = document.activeElement;
    while (a) {
      const sr = a.openOrClosedShadowRoot || a.shadowRoot;
      if (sr && sr.activeElement) { a = sr.activeElement; continue; }
      if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
        try { const d = a.contentDocument; if (d && d.activeElement && d.activeElement !== d.body) { a = d.activeElement; continue; } } catch { /* cross-origin */ }
      }
      break;
    }
    return a;
  }

  /* ================================================================ read_page */

  function readPage({ filter = 'all', refId, depth = 15, maxChars = 50000 }) {
    const interactiveOnly = filter === 'interactive';
    const lines = [];
    let chars = 0;
    let truncated = false;
    let tooManyNodes = false;
    let visited = 0;

    const push = (line) => {
      if (truncated) return;
      if (chars + line.length + 1 > maxChars) { truncated = true; return; }
      lines.push(line);
      chars += line.length + 1;
    };

    function walk(el, level) {
      if (truncated) return;
      if (visited++ > MAX_NODES) { truncated = true; tooManyNodes = true; return; }
      if (SKIP_TAGS.has(el.tagName)) return;
      if (el.getAttribute?.('aria-hidden') === 'true') return;
      if (!isVisible(el)) return;
      const role = roleOf(el);
      const interactive = isInteractive(el, role);
      const name = (role || interactive) ? accName(el, role) : '';
      let printed = false;
      if (interactiveOnly) {
        if (interactive) { push(`- ${describe(el, role, name)}`); printed = true; }
      } else if (role || interactive) {
        if (interactive || name || !UNNAMED_SKIPPED_ROLES.has(role)) {
          if (level < depth) push(`${'  '.repeat(level)}- ${describe(el, role, name)}`);
          printed = true;
        }
      }
      const childLevel = printed && !interactiveOnly ? level + 1 : level;
      // Buttons, links, headings etc. show their text as their name: only descend if they contain controls.
      if (printed && role && NAME_FROM_CONTENT.has(role) && !el.querySelector('input, select, textarea, button, a[href], [role=button], [role=link], [contenteditable]')) return;
      if (el.tagName === 'SELECT') {
        if (!interactiveOnly && childLevel < depth) {
          for (const o of [...el.options].slice(0, 50)) push(`${'  '.repeat(childLevel)}- option ${JSON.stringify(clip(norm(o.textContent), 80))} [${refOf(o)}]${o.selected ? ' selected' : ''}${o.value !== norm(o.textContent) ? ` value=${JSON.stringify(clip(o.value, 60))}` : ''}`);
          if (el.options.length > 50) push(`${'  '.repeat(childLevel)}- … ${el.options.length - 50} more options`);
        }
        return;
      }
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return;
      if (!interactiveOnly && childLevel < depth) {
        // Text directly inside this element, in order with its children (approximate: text first).
        const texts = ownTextNodes(el);
        if (texts.length && !(printed && name && texts.join(' ') === name)) {
          const t = clip(texts.join(' '), 400);
          push(`${'  '.repeat(childLevel)}- text ${JSON.stringify(t)}`);
        }
      }
      // Below the requested depth nothing more is printed (only interactive mode lists elements at any depth), so
      // don't visit it: on a large page that is most of the work.
      if (!interactiveOnly && childLevel >= depth) return;
      for (const child of flatChildren(el)) walk(child, childLevel);
    }

    const root = refId ? byRef(refId) : document.body || document.documentElement;
    const header = [
      `Page: ${document.title}`,
      `URL: ${location.href}`,
      `Viewport: ${window.innerWidth}x${window.innerHeight} CSS px, scrolled to (${Math.round(window.scrollX)}, ${Math.round(window.scrollY)}) of ${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`,
      '',
    ];
    if (root) walk(root, 0);
    if (!lines.length) lines.push(interactiveOnly ? '(no interactive elements found)' : '(page has no visible content)');
    let text = header.join('\n') + lines.join('\n');
    if (tooManyNodes) text += `\n… (stopped after ${MAX_NODES} elements; use ref_id to read part of the page, a smaller depth, or filter "interactive")`;
    else if (truncated) text += `\n… (output truncated at ${maxChars} characters; use ref_id to read part of the page, a smaller depth, or filter "interactive")`;
    return { text };
  }

  /* ================================================================ find */

  const WORD_SEPARATORS = /[^a-z0-9À-￿]+/i;
  const STOP_WORDS = new Set(['the', 'a', 'an', 'to', 'of', 'for', 'on', 'in', 'with', 'and', 'or', 'that', 'this', 'is', 'element', 'please', 'find', 'me', 'my']);
  const ROLE_WORDS = {
    button: ['button', 'btn', 'submit', 'click'],
    link: ['link', 'anchor', 'url'],
    textbox: ['input', 'field', 'box', 'textbox', 'text', 'textarea', 'entry', 'editor'],
    searchbox: ['search', 'input', 'field', 'box', 'bar', 'query'],
    checkbox: ['checkbox', 'check', 'tick', 'toggle'],
    switch: ['switch', 'toggle'],
    radio: ['radio', 'option', 'choice'],
    combobox: ['dropdown', 'select', 'combobox', 'picker', 'menu', 'list'],
    listbox: ['list', 'listbox', 'select'],
    img: ['image', 'img', 'picture', 'photo', 'icon', 'logo'],
    heading: ['heading', 'title', 'header', 'headline'],
    tab: ['tab'],
    menuitem: ['menu', 'item', 'menuitem'],
    navigation: ['nav', 'navigation', 'menu'],
    slider: ['slider', 'range'],
    file: ['file', 'upload', 'attach', 'attachment'],
    dialog: ['dialog', 'modal', 'popup'],
  };

  function find({ query }) {
    const tokens = norm(query).toLowerCase().split(WORD_SEPARATORS).filter((t) => t && !STOP_WORDS.has(t));
    if (!tokens.length) return { text: 'The query had no searchable words.' };
    const results = [];
    let visited = 0;
    function visit(el) {
      if (visited++ > MAX_NODES) return;
      if (SKIP_TAGS.has(el.tagName) || el.getAttribute?.('aria-hidden') === 'true' || !isVisible(el)) return;
      const role = roleOf(el);
      const interactive = isInteractive(el, role);
      const own = ownTextNodes(el).join(' ');
      if (interactive || role || own) {
        const name = accName(el, role) || clip(own, 200);
        const attrs = [el.getAttribute('placeholder'), el.getAttribute('title'), el.getAttribute('aria-label'), el.id, el.getAttribute('name'),
          el.getAttribute('type'), el.getAttribute('alt'), el.getAttribute('href'), typeof el.className === 'string' ? el.className.slice(0, 120) : '',
          el.getAttribute('data-testid'), el.tagName === 'INPUT' ? el.value : ''].filter(Boolean).join(' ').toLowerCase();
        const nameL = name.toLowerCase();
        const nameWords = nameL.split(WORD_SEPARATORS);
        const roleWords = ROLE_WORDS[role] || [];
        let score = 0; let matched = 0;
        for (const t of tokens) {
          if (nameWords.includes(t)) { score += 4; matched++; }
          else if (nameL.includes(t)) { score += 3; matched++; }
          else if (attrs.includes(t)) { score += 1.5; matched++; }
          else if (roleWords.includes(t)) { score += 2; matched++; }
        }
        if (matched) {
          if (matched === tokens.length) score += 3;
          if (interactive) score += 1;
          if (!isOffscreen(el)) score += 0.5;
          score -= Math.min(2, name.length / 200);
          results.push({ el, role, name, score });
        }
      }
      for (const c of flatChildren(el)) visit(c);
    }
    if (document.body) visit(document.body);
    results.sort((a, b) => b.score - a.score);
    // Skip a non-interactive ancestor of an element already listed (which scored at least as high, since
    // results are sorted): prefer the most specific element.
    const best = [];
    for (const r of results) {
      if (best.length >= 20) break;
      if (best.some((b) => r.el.contains(b.el) && !isInteractive(r.el, r.role))) continue;
      best.push(r);
    }
    if (!best.length) return { text: `No elements matched "${query}". Try other words that appear on the page, or use read_page.` };
    const more = results.length > 20 ? `\n(${results.length} candidates; showing the best 20. Use a more specific query if needed.)` : '';
    return { text: `Matches for "${query}":\n${best.map((r) => `- ${describe(r.el, r.role, r.name)}`).join('\n')}${more}` };
  }

  /* ================================================================ indicator overlay */

  let ov = null;
  let hideTimer = null;
  let stopped = false;

  function styleAll(el, css) { for (const [k, v] of Object.entries(css)) el.style.setProperty(k, v, 'important'); }

  function overlay() {
    if (ov && ov.host.isConnected) return ov;
    const host = document.createElement('ffclaude-indicator');
    styleAll(host, { all: 'initial', position: 'fixed', inset: '0', 'pointer-events': 'none', 'z-index': '2147483647', display: 'none' });
    const root = host.attachShadow({ mode: 'closed' });
    const glow = document.createElement('div');
    styleAll(glow, { position: 'fixed', inset: '0', 'box-shadow': 'inset 0 0 0 3px rgba(217,119,87,.9), inset 0 0 28px rgba(217,119,87,.55)', 'pointer-events': 'none', 'border-radius': '2px' });
    const pill = document.createElement('div');
    styleAll(pill, {
      position: 'fixed', left: '50%', bottom: '18px', transform: 'translateX(-50%)', display: 'flex', 'align-items': 'center', gap: '10px',
      background: '#2b2622', color: '#fbf7f2', 'font': '13px/1.3 system-ui, -apple-system, Segoe UI, sans-serif', padding: '8px 8px 8px 14px',
      'border-radius': '999px', 'box-shadow': '0 6px 24px rgba(0,0,0,.35)', 'pointer-events': 'auto', 'max-width': '80vw',
    });
    const dot = document.createElement('span');
    styleAll(dot, { width: '8px', height: '8px', 'border-radius': '50%', background: '#d97757', flex: 'none' });
    const caption = document.createElement('span');
    styleAll(caption, { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
    const btn = document.createElement('button');
    btn.type = 'button';
    styleAll(btn, { all: 'unset', cursor: 'pointer', background: '#d97757', color: '#fff', padding: '4px 12px', 'border-radius': '999px', 'font-weight': '600', 'font-size': '12px' });
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!e.isTrusted) return; // only the user's own click may stop or resume Claude
      browser.runtime.sendMessage({ type: stopped ? 'user_resume' : 'user_stop' }).catch(() => {});
    });
    pill.append(dot, caption, btn);
    root.append(glow, pill);
    (document.documentElement || document).appendChild(host);
    try { dot.animate([{ opacity: 1 }, { opacity: 0.25 }, { opacity: 1 }], { duration: 1200, iterations: Infinity }); } catch { /* ignore */ }
    ov = { host, glow, caption, btn };
    return ov;
  }

  function overlayShown() {
    return !!ov && ov.host.style.getPropertyValue('display') !== 'none';
  }

  function setOverlayShown(shown) {
    ov.host.style.setProperty('display', shown ? 'block' : 'none', 'important');
  }

  function renderOverlay(text) {
    const o = overlay();
    o.caption.textContent = stopped ? 'You stopped Claude in this tab' : (text || 'Claude is working…');
    o.btn.textContent = stopped ? 'Let Claude continue' : 'Stop';
    o.glow.style.setProperty('display', stopped ? 'none' : 'block', 'important');
    setOverlayShown(true);
  }

  // Shown while Claude acts on or reads the page, and for a few seconds after, so the user can see it and press Stop.
  // A page can hide or imitate this, so it is a convenience: the tab's right-click menu, the "Stop Claude" shortcut
  // and the sidebar are the controls a page can't touch.
  const ACTIVITY_LINGER_MS = 5000;
  function showActivity(text) {
    if (window !== window.top) return;
    renderOverlay(text ? `Claude: ${text}` : 'Claude is working…');
    clearTimeout(hideTimer);
    if (!stopped) hideTimer = setTimeout(() => { if (ov && !stopped) setOverlayShown(false); }, ACTIVITY_LINGER_MS);
  }

  // Screenshots must not show the indicator: hide it around each capture.
  let overlayHiddenForCapture = false;
  function hideOverlayTemporarily() {
    if (overlayShown()) {
      overlayHiddenForCapture = true;
      setOverlayShown(false);
    }
  }
  function restoreOverlay() {
    if (overlayHiddenForCapture && ov) setOverlayShown(true);
    overlayHiddenForCapture = false;
  }

  /* ================================================================ hit testing */

  function elementAt(x, y) {
    const wasShown = overlayShown();
    if (wasShown) setOverlayShown(false);
    let lx = x; let ly = y;
    let el = document.elementFromPoint(lx, ly);
    for (let guard = 0; el && guard < 20; guard++) {
      const sr = el.openOrClosedShadowRoot || el.shadowRoot;
      if (sr) {
        const inner = sr.elementFromPoint(lx, ly);
        if (inner && inner !== el) { el = inner; continue; }
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let inner = null;
        try {
          const d = el.contentDocument;
          if (d) {
            const r = el.getBoundingClientRect();
            lx = lx - r.left - el.clientLeft;
            ly = ly - r.top - el.clientTop;
            inner = d.elementFromPoint(lx, ly);
          }
        } catch { /* cross-origin frame */ }
        if (inner) { el = inner; continue; }
      }
      break;
    }
    if (wasShown) setOverlayShown(true);
    return { el, x: lx, y: ly };
  }

  function centerOf(el) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  /* ================================================================ mouse */

  function parseMods(str) {
    const m = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    for (const p of String(str || '').toLowerCase().split('+').map((s) => s.trim()).filter(Boolean)) {
      if (p === 'ctrl' || p === 'control') m.ctrlKey = true;
      else if (p === 'shift') m.shiftKey = true;
      else if (p === 'alt' || p === 'option') m.altKey = true;
      else if (['meta', 'cmd', 'command', 'super', 'win', 'windows'].includes(p)) m.metaKey = true;
    }
    return m;
  }

  let hovered = null;

  function fireMouse(el, type, x, y, extra = {}) {
    const view = el.ownerDocument.defaultView;
    const isPointer = type.startsWith('pointer');
    const Ctor = isPointer ? view.PointerEvent || PointerEvent : view.MouseEvent || MouseEvent;
    const noBubble = type === 'mouseenter' || type === 'mouseleave' || type === 'pointerenter' || type === 'pointerleave';
    const init = {
      bubbles: !noBubble, cancelable: !noBubble, composed: true, view,
      clientX: x, clientY: y, screenX: x + (view.mozInnerScreenX || 0), screenY: y + (view.mozInnerScreenY || 0),
      button: 0, buttons: 0, detail: 0, ...extra,
    };
    if (isPointer) Object.assign(init, { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, pressure: init.buttons ? 0.5 : 0 });
    return el.dispatchEvent(new Ctor(type, init));
  }

  function moveTo(el, x, y, mods, buttons = 0) {
    if (hovered && hovered !== el && hovered.isConnected) {
      fireMouse(hovered, 'pointerout', x, y, { ...mods, relatedTarget: el, buttons });
      fireMouse(hovered, 'pointerleave', x, y, { ...mods, relatedTarget: el, buttons });
      fireMouse(hovered, 'mouseout', x, y, { ...mods, relatedTarget: el, buttons });
      fireMouse(hovered, 'mouseleave', x, y, { ...mods, relatedTarget: el, buttons });
    }
    if (hovered !== el) {
      fireMouse(el, 'pointerover', x, y, { ...mods, buttons });
      fireMouse(el, 'pointerenter', x, y, { ...mods, buttons });
      fireMouse(el, 'mouseover', x, y, { ...mods, buttons });
      fireMouse(el, 'mouseenter', x, y, { ...mods, buttons });
      hovered = el;
    }
    fireMouse(el, 'pointermove', x, y, { ...mods, buttons });
    fireMouse(el, 'mousemove', x, y, { ...mods, buttons });
  }

  const FOCUSABLE = 'input:not([type=hidden]), textarea, select, button, a[href], area[href], iframe, summary, [tabindex], [contenteditable]:not([contenteditable="false"]), audio[controls], video[controls]';

  function focusTarget(el) {
    const f = el.closest ? el.closest(FOCUSABLE) : null;
    if (f && !f.disabled) {
      f.focus({ preventScroll: true });
      return f;
    }
    const a = el.ownerDocument.activeElement;
    if (a && a !== el.ownerDocument.body && a.blur) a.blur();
    return null;
  }

  function placeCaret(target, x, y) {
    if (!target) return;
    try {
      if (isTextField(target)) {
        if (target.selectionStart === target.selectionEnd || document.activeElement !== target) {
          const end = target.value.length;
          target.setSelectionRange(end, end);
        }
      } else if (target.isContentEditable) {
        const doc = target.ownerDocument;
        const pos = doc.caretPositionFromPoint ? doc.caretPositionFromPoint(x, y) : null;
        if (pos && target.contains(pos.offsetNode)) {
          const sel = doc.defaultView.getSelection();
          sel.collapse(pos.offsetNode, pos.offset);
        }
      }
    } catch { /* some input types do not support selection */ }
  }

  function selectWordAt(target, x, y) {
    const doc = target.ownerDocument;
    if (isTextField(target)) {
      try {
        const v = target.value;
        let s = target.selectionStart ?? v.length;
        let e = s;
        while (s > 0 && /\w/.test(v[s - 1])) s--;
        while (e < v.length && /\w/.test(v[e])) e++;
        target.setSelectionRange(s, e);
      } catch { /* ignore */ }
      return;
    }
    const pos = doc.caretPositionFromPoint ? doc.caretPositionFromPoint(x, y) : null;
    if (!pos) return;
    const sel = doc.defaultView.getSelection();
    sel.collapse(pos.offsetNode, pos.offset);
    try { sel.modify('move', 'backward', 'word'); sel.modify('extend', 'forward', 'word'); } catch { /* ignore */ }
  }

  function selectBlockAt(target) {
    if (isTextField(target)) { try { target.select(); } catch { /* ignore */ } return; }
    const doc = target.ownerDocument;
    let block = target;
    while (block && block.parentElement && getComputedStyle(block).display.startsWith('inline')) block = block.parentElement;
    const range = doc.createRange();
    range.selectNodeContents(block);
    const sel = doc.defaultView.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function clickSequence(el, x, y, mods, { button = 0, count = 1 } = {}) {
    const buttons = button === 2 ? 2 : 1;
    let focused = null;
    for (let i = 1; i <= count; i++) {
      const down = fireMouse(el, 'pointerdown', x, y, { ...mods, button, buttons, detail: i }) &&
        fireMouse(el, 'mousedown', x, y, { ...mods, button, buttons, detail: i });
      if (down && i === 1) focused = focusTarget(el);
      fireMouse(el, 'pointerup', x, y, { ...mods, button, buttons: 0, detail: i });
      fireMouse(el, 'mouseup', x, y, { ...mods, button, buttons: 0, detail: i });
      if (button === 0) fireMouse(el, 'click', x, y, { ...mods, button, detail: i });
    }
    if (button === 2) fireMouse(el, 'contextmenu', x, y, { ...mods, button: 2, buttons: 0, detail: 1 });
    if (count === 2) fireMouse(el, 'dblclick', x, y, { ...mods, detail: 2 });
    return focused;
  }

  function label(el) {
    const role = roleOf(el);
    const name = accName(el, role) || clip(textOf(el), 60);
    return `${role || el.tagName.toLowerCase()}${name ? ` "${clip(name, 60)}"` : ''}`;
  }

  function mouse({ kind, ref, x, y, modifiers }) {
    let el; let lx; let ly;
    if (ref) {
      el = byRef(ref);
      const c = centerOf(el);
      lx = c.x; ly = c.y;
      // If something covers the element's centre, click the element anyway (refs are explicit).
    } else {
      const hit = elementAt(x, y);
      el = hit.el; lx = hit.x; ly = hit.y;
      if (!el) return { message: `Nothing is at (${Math.round(x)}, ${Math.round(y)}) CSS px in the viewport.` };
    }
    const mods = parseMods(modifiers);
    moveTo(el, lx, ly, mods);
    if (kind === 'hover') return { message: `Hovering over ${label(el)}.` };
    let focused = null;
    if (kind === 'left_click') { focused = clickSequence(el, lx, ly, mods); placeCaret(focused, lx, ly); }
    else if (kind === 'right_click') { clickSequence(el, lx, ly, mods, { button: 2 }); return { message: `Right-clicked ${label(el)} (the page's own context menu handler ran; the browser's native menu is not shown).` }; }
    else if (kind === 'double_click') { focused = clickSequence(el, lx, ly, mods, { count: 2 }); selectWordAt(focused || el, lx, ly); }
    else if (kind === 'triple_click') { focused = clickSequence(el, lx, ly, mods, { count: 3 }); selectBlockAt(focused || el); }
    let note = '';
    if (el.tagName === 'SELECT' || el.closest?.('select')) note = ' Native dropdowns do not open from simulated clicks; use form_input with this element\'s ref to choose an option.';
    if (el.tagName === 'INPUT' && el.type === 'file') note = ' File pickers cannot be opened; use file_upload.';
    const f = focused && isEditable(focused) ? ' A text field now has focus; use the type action to enter text.' : '';
    return { message: `${kind.replace('_', ' ')} on ${label(el)}.${f}${note}` };
  }

  function drag({ from, to }) {
    const a = elementAt(from.x, from.y);
    if (!a.el) return { message: 'Nothing at the start point.' };
    const src = a.el;
    const mods = parseMods('');
    if (src.tagName === 'INPUT' && src.type === 'range') {
      const r = src.getBoundingClientRect();
      const min = Number(src.min || 0); const max = Number(src.max || 100); const step = Number(src.step) || 1;
      const frac = Math.min(1, Math.max(0, (to.x - r.left) / r.width));
      let v = min + frac * (max - min);
      v = Math.round(v / step) * step;
      src.value = String(v);
      fireInputAndChange(src);
      return { message: `Moved slider ${label(src)} to ${src.value}.` };
    }
    moveTo(src, a.x, a.y, mods);
    fireMouse(src, 'pointerdown', a.x, a.y, { buttons: 1, detail: 1 });
    fireMouse(src, 'mousedown', a.x, a.y, { buttons: 1, detail: 1 });
    const draggable = src.closest && src.closest('[draggable="true"]');
    let dt = null;
    if (draggable) {
      dt = new DataTransfer();
      draggable.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: a.x, clientY: a.y }));
    }
    const steps = 12;
    let last = { el: src, x: a.x, y: a.y };
    for (let i = 1; i <= steps; i++) {
      const px = from.x + ((to.x - from.x) * i) / steps;
      const py = from.y + ((to.y - from.y) * i) / steps;
      const h = elementAt(px, py);
      const target = h.el || document.documentElement;
      if (dt) {
        if (target !== last.el) target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: h.x, clientY: h.y }));
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: h.x, clientY: h.y }));
      } else {
        fireMouse(target, 'pointermove', h.x, h.y, { buttons: 1 });
        fireMouse(target, 'mousemove', h.x, h.y, { buttons: 1 });
      }
      last = { el: target, x: h.x, y: h.y };
    }
    if (dt) {
      last.el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: last.x, clientY: last.y }));
      draggable.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: last.x, clientY: last.y }));
    }
    fireMouse(last.el, 'pointerup', last.x, last.y, { buttons: 0, detail: 1 });
    fireMouse(last.el, 'mouseup', last.x, last.y, { buttons: 0, detail: 1 });
    hovered = last.el;
    return { message: `Dragged from ${label(src)} to ${label(last.el)}${dt ? ' (HTML drag and drop)' : ''}.` };
  }

  /* ================================================================ scrolling */

  function scrollableAncestor(el, vertical) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement || n.getRootNode?.().host) {
      if (n === document.body || n === document.documentElement) break;
      const s = getComputedStyle(n);
      const overflow = vertical ? s.overflowY : s.overflowX;
      if ((overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') &&
        (vertical ? n.scrollHeight > n.clientHeight + 1 : n.scrollWidth > n.clientWidth + 1)) return n;
    }
    return el.ownerDocument.scrollingElement || el.ownerDocument.documentElement;
  }

  function scroll({ x, y, direction, amount }) {
    const hit = elementAt(x, y);
    const el = hit.el || document.documentElement;
    const px = amount * 100;
    const dx = direction === 'left' ? -px : direction === 'right' ? px : 0;
    const dy = direction === 'up' ? -px : direction === 'down' ? px : 0;
    const view = el.ownerDocument.defaultView;
    const wheelOk = el.dispatchEvent(new (view.WheelEvent || WheelEvent)('wheel', {
      bubbles: true, cancelable: true, composed: true, view, clientX: hit.x, clientY: hit.y, deltaX: dx, deltaY: dy, deltaMode: 0,
    }));
    const scroller = scrollableAncestor(el, dy !== 0);
    const before = { l: scroller.scrollLeft, t: scroller.scrollTop };
    if (wheelOk) scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    const moved = scroller.scrollLeft !== before.l || scroller.scrollTop !== before.t;
    const isDoc = scroller === el.ownerDocument.scrollingElement || scroller === el.ownerDocument.documentElement;
    const where = isDoc ? 'the page' : label(scroller);
    if (!wheelOk) return { message: `Sent a wheel ${direction} event; the page handled it itself (it may have zoomed or moved content).` };
    if (!moved) return { message: `Could not scroll ${where} further ${direction}.` };
    return { message: `Scrolled ${where} ${direction}. Position now (${Math.round(scroller.scrollLeft)}, ${Math.round(scroller.scrollTop)}) of ${scroller.scrollWidth}x${scroller.scrollHeight}.` };
  }

  function scrollTo({ ref }) {
    const el = byRef(ref);
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    return { message: `Scrolled ${label(el)} into view.` };
  }

  /* ================================================================ keyboard */

  const KEY_ALIASES = {
    return: 'Enter', enter: 'Enter', kp_enter: 'Enter', tab: 'Tab', backspace: 'Backspace', back_space: 'Backspace',
    escape: 'Escape', esc: 'Escape', delete: 'Delete', del: 'Delete', insert: 'Insert',
    up: 'ArrowUp', arrowup: 'ArrowUp', down: 'ArrowDown', arrowdown: 'ArrowDown', left: 'ArrowLeft', arrowleft: 'ArrowLeft', right: 'ArrowRight', arrowright: 'ArrowRight',
    page_up: 'PageUp', pageup: 'PageUp', prior: 'PageUp', page_down: 'PageDown', pagedown: 'PageDown', next: 'PageDown',
    home: 'Home', end: 'End', space: ' ', spacebar: ' ', plus: '+', minus: '-', comma: ',', period: '.', slash: '/',
  };
  const KEYCODES = { Enter: 13, Tab: 9, Backspace: 8, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46 };
  const PUNCTUATION_CODES = { '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '\\': 'Backslash', '`': 'Backquote' };

  function parseCombo(combo) {
    const parts = combo.split('+');
    let keyPart = parts.pop();
    if (keyPart === '' && parts.length) { parts.pop(); keyPart = '+'; } // "ctrl++"
    const mods = parseMods(parts.join('+'));
    const lower = keyPart.toLowerCase();
    let key = KEY_ALIASES[lower] || keyPart;
    if (/^f([1-9]|1[0-2])$/i.test(keyPart)) key = keyPart.toUpperCase();
    if (key.length === 1 && mods.shiftKey && /[a-z]/.test(key)) key = key.toUpperCase();
    return { key, mods };
  }

  function codeFor(key) {
    if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
    if (/^[0-9]$/.test(key)) return `Digit${key}`;
    if (key === ' ') return 'Space';
    return PUNCTUATION_CODES[key] || key;
  }

  function keyCodeFor(key) {
    if (KEYCODES[key]) return KEYCODES[key];
    if (/^F(\d+)$/.test(key)) return 111 + Number(key.slice(1));
    if (key.length === 1) return key.toUpperCase().charCodeAt(0);
    return 0;
  }

  /* Keyboard events are built in the page's scope so legacy keyCode/which values are visible to page scripts. */
  function fireKey(target, type, key, mods) {
    const keyCode = keyCodeFor(key);
    const charCode = type === 'keypress' && key.length === 1 ? key.charCodeAt(0) : 0;
    const init = { key, code: codeFor(key), bubbles: true, cancelable: true, composed: true, ...mods };
    let ev;
    try {
      const view = target.ownerDocument.defaultView.wrappedJSObject || PAGE;
      ev = new view.KeyboardEvent(type, cloneInto(init, view));
      const define = (name, value) => view.Object.defineProperty(ev, name, cloneInto({ value, configurable: true }, view));
      define('keyCode', type === 'keypress' ? charCode : keyCode);
      define('which', type === 'keypress' ? charCode : keyCode);
      define('charCode', charCode);
    } catch {
      ev = new KeyboardEvent(type, init);
    }
    return target.dispatchEvent(ev);
  }

  function insertText(target, text) {
    const doc = target.ownerDocument;
    try { if (doc.execCommand('insertText', false, text)) return true; } catch { /* fall back to editing directly */ }
    if (isTextField(target)) {
      try {
        const start = target.selectionStart ?? target.value.length;
        const end = target.selectionEnd ?? start;
        target.setRangeText(text, start, end, 'end');
      } catch {
        target.value += text;
      }
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return true;
    }
    if (target.isContentEditable) {
      const sel = doc.defaultView.getSelection();
      if (sel.rangeCount) {
        const r = sel.getRangeAt(0);
        r.deleteContents();
        const node = doc.createTextNode(text);
        r.insertNode(node);
        r.setStartAfter(node);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        return true;
      }
    }
    return false;
  }

  function tabbables(doc = document) {
    const all = [...doc.querySelectorAll(FOCUSABLE)].filter((el) => !el.disabled && el.tabIndex >= 0 && isVisible(el));
    const positive = all.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return [...positive, ...all.filter((el) => el.tabIndex === 0)];
  }

  function submitFrom(el) {
    const form = el.form || el.closest?.('form');
    if (!form) return false;
    const btn = form.querySelector('button:not([type]), button[type=submit], input[type=submit], input[type=image]');
    if (btn && !btn.disabled) { btn.click(); return true; }
    if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
    return true;
  }

  // Element ancestors of `el`, crossing shadow-root boundaries.
  function composedAncestors(el) {
    const out = [];
    for (let n = el; n; n = n.parentNode || n.host) if (n.nodeType === 1) out.push(n);
    return out;
  }

  /*
   * Escape is a "close request": the browser hides the topmost open popover, or else cancels the modal <dialog>
   * (fires a cancelable `cancel` event, then closes it unless the page prevented that). Firefox only does this for
   * real key presses, so do it for our simulated one, e.g. search palettes and modals built on <dialog>.
   */
  function closeRequest(target) {
    const doc = target.ownerDocument;
    const is = (el, sel) => { try { return el.matches(sel); } catch { return false; } };
    const chain = composedAncestors(target);

    const popovers = [...doc.querySelectorAll('[popover]')]
      .filter((p) => is(p, ':popover-open') && p.getAttribute('popover') !== 'manual');
    const pop = chain.find((el) => popovers.includes(el)) || popovers[popovers.length - 1];
    if (pop) {
      try { pop.hidePopover(); return `Closed the popup ${label(pop)}.`; } catch { /* fall through to dialogs */ }
    }

    const closable = (d) => {
      if (d.tagName !== 'DIALOG' || !d.open) return false;
      const by = (d.getAttribute('closedby') || '').toLowerCase();
      if (by === 'none') return false;
      return is(d, ':modal') || by === 'any' || by === 'closerequest';
    };
    const dialog = chain.find(closable) || [...doc.querySelectorAll('dialog[open]')].filter(closable).pop();
    if (!dialog) return null;
    const cancel = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancel);
    if (cancel.defaultPrevented) {
      // Many pages cancel the instant close so they can animate the dialog out and close it themselves:
      // give them a moment before reporting.
      return (async () => {
        for (let waited = 0; waited < 1000 && dialog.open; waited += 50) await new Promise((r) => setTimeout(r, 50));
        return dialog.open
          ? 'The page kept its dialog open (it cancelled the close).'
          : `Closed the dialog ${label(dialog)} (the page closed it itself, after cancelling the instant close).`;
      })();
    }
    if (dialog.open) dialog.close();
    return `Closed the dialog ${label(dialog)}.`;
  }

  /* Default actions a real key press would have performed (synthetic events do not trigger them). */
  function defaultKeyAction(target, key, mods) {
    const doc = target.ownerDocument;
    const editable = isEditable(target);
    const ctrl = mods.ctrlKey || mods.metaKey;
    const scroller = doc.scrollingElement || doc.documentElement;
    const page = () => doc.defaultView.innerHeight * 0.875;
    if (ctrl) {
      const k = key.toLowerCase();
      if (k === 'a') {
        if (isTextField(target)) target.select(); else doc.execCommand('selectAll');
        return 'Selected all.';
      }
      if (k === 'z' && editable) { doc.execCommand(mods.shiftKey ? 'redo' : 'undo'); return mods.shiftKey ? 'Redo.' : 'Undo.'; }
      if (k === 'y' && editable) { doc.execCommand('redo'); return 'Redo.'; }
      if (['c', 'x', 'v'].includes(k)) return 'Sent the key events, but clipboard shortcuts cannot be performed by simulated input. Type the text instead.';
      if (key === 'Enter') return null; // apps handle ctrl+Enter themselves
      if (key === 'Backspace' && editable) { doc.execCommand('delete'); try { doc.defaultView.getSelection().modify('extend', 'backward', 'word'); doc.execCommand('delete'); } catch { /* ignore */ } return 'Deleted the previous word.'; }
      if (key === 'Home') { scroller.scrollTo({ top: 0, behavior: 'instant' }); return 'Scrolled to the top.'; }
      if (key === 'End') { scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' }); return 'Scrolled to the bottom.'; }
      return null;
    }
    switch (key) {
      case 'Enter':
        if (target.tagName === 'TEXTAREA') { insertText(target, '\n'); return 'Inserted a newline.'; }
        if (target.isContentEditable) { if (!doc.execCommand(mods.shiftKey ? 'insertLineBreak' : 'insertParagraph')) insertText(target, '\n'); return 'Inserted a new line.'; }
        if (isTextField(target) || (target.tagName === 'INPUT' && ['checkbox', 'radio'].includes(target.type))) {
          return submitFrom(target) ? 'Submitted the form.' : 'Pressed Enter (no form to submit).';
        }
        if (target.matches?.('button, a[href], summary, [role=button], [role=link], [role=menuitem], [role=tab], [role=option]') || target.tagName === 'INPUT') {
          target.click(); return `Activated ${label(target)}.`;
        }
        return null;
      case ' ':
        if (editable) { insertText(target, ' '); return null; }
        if (target.matches?.('button, summary, input[type=checkbox], input[type=radio], [role=button], [role=checkbox], [role=switch], [role=tab], [role=menuitem]')) { target.click(); return `Activated ${label(target)}.`; }
        scroller.scrollBy({ top: mods.shiftKey ? -page() : page(), behavior: 'instant' });
        return 'Scrolled the page.';
      case 'Tab': {
        const list = tabbables(doc);
        if (!list.length) return 'Nothing focusable on the page.';
        const i = list.indexOf(target);
        const next = mods.shiftKey ? list[(i <= 0 ? list.length : i) - 1] : list[(i + 1) % list.length];
        next.focus();
        if (isTextField(next)) { try { next.select(); } catch { /* ignore */ } }
        return `Focus moved to ${label(next)}.`;
      }
      case 'Backspace':
        if (editable && !doc.execCommand('delete') && isTextField(target)) deleteFromField(target, -1);
        return null;
      case 'Delete':
        if (editable && !doc.execCommand('forwardDelete') && isTextField(target)) deleteFromField(target, 1);
        return null;
      case 'Escape':
        return closeRequest(target);
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
        const vertical = key === 'ArrowUp' || key === 'ArrowDown';
        const delta = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
        if (target.tagName === 'SELECT') {
          const idx = Math.min(target.options.length - 1, Math.max(0, target.selectedIndex + delta));
          if (idx !== target.selectedIndex) {
            target.selectedIndex = idx;
            fireInputAndChange(target);
          }
          return `Selected "${norm(target.options[idx]?.textContent)}".`;
        }
        if (target.tagName === 'INPUT' && target.type === 'radio' && target.name) {
          const group = [...doc.querySelectorAll(`input[type=radio][name="${CSS.escape(target.name)}"]`)].filter((r) => !r.disabled);
          const next = group[(group.indexOf(target) + delta + group.length) % group.length];
          next.focus(); next.click();
          return `Selected ${label(next)}.`;
        }
        // Up/Down in a single-line input jump to its start/end.
        if (isTextField(target) && (!vertical || target.tagName === 'INPUT')) {
          try {
            const len = target.value.length;
            let pos;
            if (key === 'ArrowLeft') pos = (target.selectionStart ?? 0) - 1;
            else if (key === 'ArrowRight') pos = (target.selectionEnd ?? 0) + 1;
            else pos = key === 'ArrowUp' ? 0 : len;
            pos = Math.min(len, Math.max(0, pos));
            if (mods.shiftKey) {
              const anchor = target.selectionDirection === 'backward' ? target.selectionEnd : target.selectionStart;
              target.setSelectionRange(Math.min(anchor, pos), Math.max(anchor, pos), pos < anchor ? 'backward' : 'forward');
            } else target.setSelectionRange(pos, pos);
          } catch { /* type without selection API */ }
          return null;
        }
        if (target.isContentEditable || target.tagName === 'TEXTAREA') {
          try {
            doc.defaultView.getSelection().modify(mods.shiftKey ? 'extend' : 'move', delta > 0 ? 'forward' : 'backward', vertical ? 'line' : 'character');
          } catch { /* ignore */ }
          return null;
        }
        const px = 40 * delta;
        const sc = scrollableAncestor(target === doc.body ? doc.documentElement : target, vertical);
        sc.scrollBy({ left: vertical ? 0 : px, top: vertical ? px : 0, behavior: 'instant' });
        return null;
      }
      case 'Home': case 'End':
        if (isTextField(target)) { try { const p = key === 'Home' ? 0 : target.value.length; target.setSelectionRange(p, p); } catch { /* ignore */ } return null; }
        if (target.isContentEditable) { try { doc.defaultView.getSelection().modify(mods.shiftKey ? 'extend' : 'move', key === 'Home' ? 'backward' : 'forward', 'lineboundary'); } catch { /* ignore */ } return null; }
        scroller.scrollTo({ top: key === 'Home' ? 0 : scroller.scrollHeight, behavior: 'instant' });
        return key === 'Home' ? 'Scrolled to the top.' : 'Scrolled to the bottom.';
      case 'PageUp': case 'PageDown':
        scrollableAncestor(target === doc.body ? doc.documentElement : target, true).scrollBy({ top: key === 'PageUp' ? -page() : page(), behavior: 'instant' });
        return 'Scrolled by a page.';
      default:
        if (key.length === 1 && editable) insertText(target, key);
        return null;
    }
  }

  function deleteFromField(el, dir) {
    try {
      let s = el.selectionStart; let e = el.selectionEnd;
      if (s === e) { if (dir < 0) s = Math.max(0, s - 1); else e = Math.min(el.value.length, e + 1); }
      el.setRangeText('', s, e, 'end');
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: dir < 0 ? 'deleteContentBackward' : 'deleteContentForward' }));
      return true;
    } catch { return false; }
  }

  function keyTarget() {
    const a = deepActive();
    return a && a !== document.documentElement ? a : document.body || document.documentElement;
  }

  async function pressKey({ combo }) {
    const { key, mods } = parseCombo(combo);
    const target = keyTarget();
    const down = fireKey(target, 'keydown', key, mods);
    let note = null;
    if (down) {
      if (key.length === 1 && !mods.ctrlKey && !mods.metaKey && !mods.altKey) fireKey(target, 'keypress', key, mods);
      else if (key === 'Enter') fireKey(target, 'keypress', 'Enter', mods);
      note = defaultKeyAction(target, key, mods);
    }
    fireKey(keyTarget(), 'keyup', key, mods);
    note = await note; // closeRequest may wait to see whether the page closes its dialog itself
    if (!down) return { message: `Pressed ${combo} on ${label(target)}; the page handled it (default action prevented).` };
    return { message: `Pressed ${combo} on ${label(target)}.${note ? ` ${note}` : ''}` };
  }

  function typeText({ text }) {
    let target = keyTarget();
    const editable = isEditable(target);
    if (text.length > 200 && editable) {
      // Long text: one insertion instead of per-character events.
      insertText(target, text);
      return { message: `Typed ${text.length} characters into ${label(target)}.` };
    }
    let typed = 0;
    for (const ch of text) {
      target = keyTarget();
      if (ch === '\n') { pressKey({ combo: 'Enter' }); typed++; continue; }
      const mods = { ctrlKey: false, altKey: false, metaKey: false, shiftKey: ch !== ch.toLowerCase() };
      const down = fireKey(target, 'keydown', ch, mods);
      if (down) {
        const press = fireKey(target, 'keypress', ch, mods);
        if (press && isEditable(target)) insertText(target, ch);
      }
      fireKey(target, 'keyup', ch, mods);
      typed++;
    }
    if (!editable) {
      return { message: `Sent ${typed} key presses to ${label(target)}, but no text field had focus, so no text was inserted. Click the field first.` };
    }
    const after = keyTarget();
    const v = isTextField(after) ? ` Field value is now ${JSON.stringify(clip(after.type === 'password' ? '•'.repeat(after.value.length) : after.value, 200))}.` : '';
    return { message: `Typed ${JSON.stringify(clip(text, 80))} into ${label(after)}.${v}` };
  }

  /* ================================================================ form_input */

  function fireInputAndChange(el) {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setNativeValue(el, value) {
    // Through the Xray wrapper this calls the browser's own setter, bypassing framework overrides,
    // so React/Vue see a changed value when the input event fires.
    el.value = value;
  }

  function formInput({ ref, value }) {
    const el = byRef(ref);
    const tag = el.tagName;
    if (tag === 'SELECT') {
      const want = String(value).trim().toLowerCase();
      const opt = [...el.options].find((o) => o.value.toLowerCase() === want) ||
        [...el.options].find((o) => norm(o.textContent).toLowerCase() === want) ||
        [...el.options].find((o) => norm(o.textContent).toLowerCase().includes(want));
      if (!opt) throw new Error(`No option matching "${value}". Options: ${[...el.options].slice(0, 30).map((o) => JSON.stringify(norm(o.textContent))).join(', ')}`);
      el.focus();
      if (el.multiple) opt.selected = true; else el.value = opt.value;
      fireInputAndChange(el);
      return { message: `Selected "${norm(opt.textContent)}" in ${label(el)}.` };
    }
    if (tag === 'OPTION') {
      const sel = el.closest('select');
      if (!sel) throw new Error('Option is not inside a select.');
      sel.value = el.value;
      fireInputAndChange(sel);
      return { message: `Selected "${norm(el.textContent)}".` };
    }
    if (tag === 'INPUT' && ['checkbox', 'radio'].includes(el.type)) {
      const want = typeof value === 'boolean' ? value : !['false', '0', 'off', 'no', 'unchecked', ''].includes(String(value).toLowerCase());
      if (el.checked !== want) {
        if (el.type === 'radio' && !want) throw new Error('A radio button cannot be unchecked directly; select another option in its group.');
        el.click();
        if (el.checked !== want) { el.checked = want; fireInputAndChange(el); }
      }
      return { message: `${label(el)} is now ${el.checked ? 'checked' : 'unchecked'}.` };
    }
    if (tag === 'INPUT' && el.type === 'file') throw new Error('Use file_upload for file inputs.');
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (el.disabled) throw new Error(`${label(el)} is disabled.`);
      el.focus();
      setNativeValue(el, String(value));
      fireInputAndChange(el);
      el.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
      el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      const actual = el.type === 'password' ? '(hidden)' : JSON.stringify(clip(el.value, 200));
      const warn = String(value) !== el.value ? ` (the field rejected or reformatted the value; it now holds ${actual})` : '';
      return { message: `Set ${label(el)} to ${el.type === 'password' ? '(hidden)' : JSON.stringify(clip(String(value), 200))}.${warn}` };
    }
    if (el.isContentEditable) {
      el.focus();
      const doc = el.ownerDocument;
      const range = doc.createRange();
      range.selectNodeContents(el);
      const sel = doc.defaultView.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
      insertText(el, String(value));
      return { message: `Replaced the content of ${label(el)}.` };
    }
    const role = roleOf(el);
    if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      const want = typeof value === 'boolean' ? value : String(value).toLowerCase() === 'true';
      const cur = el.getAttribute('aria-checked') === 'true';
      if (cur !== want) {
        const c = centerOf(el);
        clickSequence(el, c.x, c.y, parseMods(''));
      }
      return { message: `${label(el)} is now ${el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked'}.` };
    }
    throw new Error(`${label(el)} is not a form field. Click it and use the type action, or find the underlying input.`);
  }

  /* ================================================================ file upload */

  function fileUpload({ ref, files }) {
    const el = byRef(ref);
    const input = el.tagName === 'INPUT' && el.type === 'file' ? el : el.querySelector?.('input[type=file]');
    if (!input) throw new Error(`${label(el)} is not a file input. Use read_page or find to locate the <input type=file> (it is often hidden behind a styled button).`);
    if (files.length > 1 && !input.multiple) throw new Error('This file input accepts only one file.');
    const dt = new DataTransfer();
    for (const f of files) {
      const bin = atob(f.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.mime || 'application/octet-stream' }));
    }
    input.files = dt.files;
    fireInputAndChange(input);
    return { message: `Attached ${files.map((f) => f.name).join(', ')} to ${label(input)}.` };
  }

  /* ================================================================ page text */

  function pageText({ maxChars = 50000 }) {
    const articles = [...document.querySelectorAll('article')].filter((a) => isVisible(a) && (a.innerText || '').length > 500);
    const root = (articles.length === 1 && articles[0]) || document.querySelector('main, [role=main]') || document.body;
    let text = (root ? root.innerText : '') || '';
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const head = `Title: ${document.title}\nURL: ${location.href}\n${root && root !== document.body ? `(Main content area: <${root.tagName.toLowerCase()}>)\n` : ''}\n`;
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n… (truncated; ${text.length} characters in total)`;
    return { text: head + (text || '(no text content)') };
  }

  /* ================================================================ console capture */

  const consoleLog = [];
  const CONSOLE_CAP = 1000;

  function fmtArg(v) {
    try {
      if (v === null) return 'null';
      if (v === undefined) return 'undefined';
      const t = typeof v;
      if (t === 'string') return v;
      if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return String(v);
      if (t === 'function') return `[Function ${v.name || 'anonymous'}]`;
      if (v.stack && v.message !== undefined) return `${v.name || 'Error'}: ${v.message}\n${v.stack}`;
      if (v.nodeType === 1) return `<${String(v.tagName).toLowerCase()}${v.id ? `#${v.id}` : ''}>`;
      const s = JSON.stringify(v);
      return s === undefined ? String(v) : clip(s, 2000);
    } catch {
      try { return String(v); } catch { return '[object]'; }
    }
  }

  function record(level, args, source) {
    consoleLog.push({ t: Date.now(), level, text: clip(Array.from(args, fmtArg).join(' '), 5000), source });
    if (consoleLog.length > CONSOLE_CAP) consoleLog.shift();
  }

  function hookConsole() {
    // early.js (document_start) may already be recording this page: take over its buffer and hooks.
    const early = window.__ffclaudeEarly;
    if (early && early.active) {
      early.claimed = true;
      consoleLog.push(...early.log);
      early.log = consoleLog;
      early.record = record;
      return;
    }
    try {
      const pc = PAGE.console;
      for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
        const orig = pc[level];
        if (typeof orig !== 'function') continue;
        exportFunction(function (...args) {
          try { record(level, args); } catch { /* never break the page */ }
          // `args` lives in the extension's compartment; the page may not read it, so rebuild the
          // argument list as a page-side array before handing it back to the page's console.
          const pageArgs = new PAGE.Array();
          for (const a of args) pageArgs.push(a);
          return orig.apply(pc, pageArgs);
        }, pc, { defineAs: level });
      }
    } catch { /* page console not reachable */ }
    window.addEventListener('error', (e) => {
      record('error', [`Uncaught ${e.message}`], e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined);
    });
    window.addEventListener('unhandledrejection', (e) => {
      let reason;
      try { reason = fmtArg(e.reason); } catch { reason = 'unknown reason'; }
      record('error', [`Unhandled promise rejection: ${reason}`]);
    });
  }

  function readConsole({ pattern, onlyErrors, clear, limit = 100 }) {
    const re = pattern ? new RegExp(pattern, 'i') : null;
    let items = consoleLog.filter((m) => (!onlyErrors || m.level === 'error') && (!re || re.test(m.text)));
    const total = items.length;
    items = items.slice(-limit);
    if (clear) consoleLog.length = 0;
    if (!items.length) return { text: `No console messages${pattern ? ` matching /${pattern}/` : ''}${onlyErrors ? ' (errors only)' : ''} since capture started on this page (${location.href}).` };
    const lines = items.map((m) => `[${new Date(m.t).toISOString().slice(11, 23)}] ${m.level.toUpperCase()}: ${m.text}${m.source ? ` (${m.source})` : ''}`);
    return { text: `${items.length}${total > items.length ? ` of ${total}` : ''} console message(s) from ${location.href}:\n${lines.join('\n')}` };
  }

  /* ================================================================ JavaScript evaluation */

  const SERIALIZER = `function (v, isErr) {
    try {
      if (isErr) {
        var msg = (v && typeof v === 'object' && 'message' in v) ? (String(v.name || 'Error') + ': ' + String(v.message)) : String(v);
        var stack = v && v.stack ? String(v.stack).split('\\n').slice(0, 6).join('\\n') : '';
        return JSON.stringify({ ok: false, error: stack && stack.indexOf(msg) === -1 ? msg + '\\n' + stack : (stack || msg) });
      }
      let out;
      if (v === undefined) out = 'undefined';
      else if (typeof v === 'string') out = v;
      else if (typeof v === 'function') out = String(v).slice(0, 2000);
      else if (typeof v === 'symbol' || typeof v === 'bigint') out = String(v);
      else if (typeof Element !== 'undefined' && v instanceof Element) out = v.outerHTML.length > 20000 ? v.outerHTML.slice(0, 20000) + '…' : v.outerHTML;
      else if (typeof Node !== 'undefined' && v instanceof Node) out = String(v.textContent);
      else {
        const seen = new WeakSet();
        out = JSON.stringify(v, function (k, x) {
          if (typeof x === 'bigint') return x.toString();
          if (typeof x === 'function') return '[Function]';
          if (x && typeof x === 'object') {
            if (seen.has(x)) return '[Circular]';
            seen.add(x);
            if (typeof Element !== 'undefined' && x instanceof Element) return '<' + x.tagName.toLowerCase() + (x.id ? '#' + x.id : '') + '>';
            if (x instanceof Map) return Object.fromEntries(x);
            if (x instanceof Set) return Array.from(x);
            if (x instanceof Error) return String(x);
          }
          return x;
        }, 2);
        if (out === undefined) out = String(v);
      }
      return JSON.stringify({ ok: true, value: out });
    } catch (e) {
      try { return JSON.stringify({ ok: true, value: String(v) }); } catch (e2) { return JSON.stringify({ ok: false, error: 'Result could not be serialized' }); }
    }
  }`;

  const isCspError = (e) => {
    try { return e && (e.name === 'EvalError' || /CSP|Content Security Policy|unsafe-eval/i.test(String(e.message))); } catch { return false; }
  };
  const isSyntaxError = (e) => { try { return e && e.name === 'SyntaxError'; } catch { return false; } };

  function wrapperSource(body) {
    return `(function () { var __ser = ${SERIALIZER}; return (async function () {\n${body}\n})().then(function (v) { return __ser(v, false); }, function (e) { return __ser(e, true); }); })`;
  }

  // The code only ever runs in the page's own context, with the page's privileges. If the page's Content Security
  // Policy forbids eval, the code doesn't run at all. It must never run in this content script instead: here it
  // would have the extension's privileges (extension storage, messaging, cross-origin requests), and a page can make
  // eval fail on purpose (its own CSP, or a replaced window.eval) to get a prompt-injected snippet run here.
  async function runJs({ bodies, timeoutMs = 30000 }) {
    let fn = null;
    let lastSyntax = null;
    for (let i = 0; i < bodies.length; i++) {
      const src = wrapperSource(bodies[i]);
      try {
        fn = PAGE.eval(src);
        break;
      } catch (e) {
        // Not `error`: content() would turn that into a plain tool error before javascriptTool can explain it.
        if (isCspError(e)) return { ok: false, cspError: String(e && e.message ? e.message : e) };
        if (isSyntaxError(e)) { lastSyntax = e; continue; }
        return { ok: false, error: String(e && e.message ? e.message : e) };
      }
    }
    if (typeof fn !== 'function') {
      return { ok: false, error: lastSyntax ? `SyntaxError: ${lastSyntax.message}` : 'The page did not run the code.' };
    }
    const resultJson = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(JSON.stringify({ ok: false, error: `Timed out after ${timeoutMs / 1000} s (the code is still running in the page).` })), timeoutMs);
      const done = (s) => { clearTimeout(timer); resolve(String(s)); };
      try {
        fn().then(exportFunction(done, window), exportFunction((e) => done(JSON.stringify({ ok: false, error: String(e) })), window));
      } catch (e) {
        done(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
      }
    });
    try {
      const parsed = JSON.parse(resultJson);
      if (parsed && typeof parsed === 'object') return { ok: !!parsed.ok, value: String(parsed.value ?? ''), error: parsed.error == null ? undefined : String(parsed.error) };
    } catch { /* fall through */ }
    return { ok: false, error: 'The page returned a result that could not be read.' };
  }

  /* ================================================================ messaging */

  function viewport() {
    return {
      vw: window.innerWidth, vh: window.innerHeight,
      scrollX: window.scrollX, scrollY: window.scrollY,
      dpr: window.devicePixelRatio,
    };
  }

  const OPS = {
    ping: () => ({ ok: true }),
    viewport,
    prepareCapture: () => { hideOverlayTemporarily(); return viewport(); },
    afterCapture: () => { restoreOverlay(); return { ok: true }; },
    readPage,
    find,
    mouse,
    drag,
    scroll,
    scrollTo,
    key: pressKey,
    type: typeText,
    formInput,
    fileUpload,
    pageText,
    console: readConsole,
    js: runJs,
    stopped: ({ stopped: s }) => {
      stopped = !!s;
      clearTimeout(hideTimer);
      const show = () => { if (stopped) renderOverlay(); else if (ov) setOverlayShown(false); };
      // Sent as a stopped tab's new page starts loading, when there may be no <html> element to add the pill to yet.
      if (document.documentElement) show();
      else document.addEventListener('DOMContentLoaded', show, { once: true });
      return { ok: true };
    },
  };

  // Ops that change the page: refused once the user has pressed Stop here (the background checks too, but a call may
  // have passed its check just before the Stop).
  const ACTIVITY_OPS = new Set(['mouse', 'drag', 'scroll', 'scrollTo', 'key', 'type', 'formInput', 'fileUpload', 'js']);
  const READ_OPS = new Set(['readPage', 'find', 'pageText', 'console']);

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || !OPS[msg.op]) return undefined;
    // The background names the site it checked (and, for the sidebar, got the user's permission for). If this
    // document is on another site, the page navigated after that check: don't act on it.
    if (typeof msg.expectHost === 'string' && msg.expectHost !== location.host) {
      return Promise.resolve({ error: 'The page navigated to another site after it was checked, so this action was not done. Call the tool again.' });
    }
    if (stopped && ACTIVITY_OPS.has(msg.op)) {
      return Promise.resolve({ error: 'The user pressed Stop in this tab. Do not continue acting in it unless the user asks you to. Tell the user what you were doing and what is left.' });
    }
    if (ACTIVITY_OPS.has(msg.op) || READ_OPS.has(msg.op)) {
      const text = msg.summary || (READ_OPS.has(msg.op) ? 'reading the page' : '');
      try { showActivity(text); } catch { /* the page broke the indicator; still do the action */ }
    }
    return (async () => {
      try {
        return await OPS[msg.op](msg);
      } catch (e) {
        return { error: e && e.message ? e.message : String(e) };
      }
    })();
  });

  hookConsole();
})();
