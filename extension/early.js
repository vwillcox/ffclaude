'use strict';
/*
 * ffclaude early console capture. While Claude has at least one tab, the background registers this script
 * (contentScripts.register) to run at document_start in top-level pages, before page scripts, so console output
 * and errors from page load are captured in Claude's tabs. With no Claude tabs it isn't registered, so it doesn't
 * run at all. In a tab that isn't Claude's it asks the background, then removes its hooks and discards what it
 * buffered (within milliseconds of the page starting). When content.js is injected it takes over the buffer and
 * sets `claimed`, which keeps the hooks in place.
 */
(() => {
  if (window !== window.top || window.__ffclaudeEarly) return;
  const PAGE = window.wrappedJSObject;
  const early = { log: [], hooks: [], active: true, claimed: false };
  window.__ffclaudeEarly = early;

  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  function fmtArg(v) {
    try {
      if (v === null) return 'null';
      if (v === undefined) return 'undefined';
      const t = typeof v;
      if (t === 'string') return v;
      if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return String(v);
      if (t === 'function') return `[Function ${v.name || 'anonymous'}]`;
      if (v.stack !== undefined && v.message !== undefined) return `${v.name || 'Error'}: ${v.message}\n${v.stack}`;
      if (v.nodeType === 1) return `<${String(v.tagName).toLowerCase()}${v.id ? `#${v.id}` : ''}>`;
      const s = JSON.stringify(v);
      return s === undefined ? String(v) : clip(s, 2000);
    } catch {
      try { return String(v); } catch { return '[object]'; }
    }
  }
  early.record = (level, args, source) => {
    if (!early.active) return;
    early.log.push({ t: Date.now(), level, text: clip(Array.from(args, fmtArg).join(' '), 5000), source });
    if (early.log.length > 1000) early.log.shift();
  };

  try {
    const pc = PAGE.console;
    for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
      const orig = pc[level];
      if (typeof orig !== 'function') continue;
      const hook = exportFunction(function (...args) {
        try { early.record(level, args); } catch { /* never break the page */ }
        // `args` lives in the extension's compartment; rebuild it as a page array for the page's console.
        const pageArgs = new PAGE.Array();
        for (const a of args) pageArgs.push(a);
        return orig.apply(pc, pageArgs);
      }, pc, { defineAs: level });
      early.hooks.push({ level, orig, hook });
    }
  } catch { /* page console not reachable */ }

  const onError = (e) => early.record('error', [`Uncaught ${e.message}`], e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined);
  const onRejection = (e) => {
    let reason;
    try { reason = fmtArg(e.reason); } catch { reason = 'unknown reason'; }
    early.record('error', [`Unhandled promise rejection: ${reason}`]);
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  early.uninstall = () => {
    early.active = false;
    early.log.length = 0;
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
    try {
      const pc = PAGE.console;
      for (const { level, orig, hook } of early.hooks) {
        // Only put the original back if the page hasn't wrapped our hook with its own (e.g. an error
        // tracker); otherwise our hook stays as a pass-through that records nothing.
        if (pc[level] === hook) pc[level] = orig;
      }
    } catch { /* ignore */ }
  };

  browser.runtime.sendMessage({ type: 'is_tracked' }).then((tracked) => {
    if (!tracked && !early.claimed) early.uninstall();
  }, () => { if (!early.claimed) early.uninstall(); });
})();
