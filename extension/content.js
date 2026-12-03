// Records the page's console, uncaught errors and unhandled rejections for the
// bridge. Runs at document_start, so it is in place before any page script.

const send = (level, args) => {
  const text = args.map((a) => {
    if (a === null || typeof a !== 'object') return String(a);
    try { return JSON.stringify(a); } catch { return Object.prototype.toString.call(a); }
  }).join(' ');
  browser.runtime.sendMessage({ type: 'console', level, text: text.slice(0, 2000), ts: Date.now() }).catch(() => {});
};

// Content scripts see the page through an Xray wrapper, so the page's own
// console is replaced via wrappedJSObject and exportFunction. Injecting a
// <script> tag would be refused by any site with a strict CSP.
const pageConsole = window.wrappedJSObject.console;
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  const original = pageConsole[level];
  exportFunction(function (...args) {
    // Recording must never break the page, so it can't throw into it.
    try { send(level, args); } catch {}
    // Spread rather than apply: an array made in this script's world is off
    // limits to the page, and handing it over makes the page's console throw.
    return original.call(pageConsole, ...args);
  }, pageConsole, { defineAs: level });
}

window.addEventListener('error', (e) => {
  send('error', [`Uncaught ${e.message} (${e.filename}:${e.lineno}:${e.colno})`]);
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  send('error', [`Unhandled rejection: ${r && r.message ? r.message : String(r)}`]);
});
