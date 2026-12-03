// Connects to the local firefox-bridge MCP server and runs its commands.

const URL = 'ws://127.0.0.1:47615';
const LIMIT = 500;
const consoleLog = new Map();
const networkLog = new Map();
const started = new Map();

const push = (map, tabId, entry) => {
  const list = map.get(tabId) || [];
  list.push(entry);
  if (list.length > LIMIT) list.shift();
  map.set(tabId, list);
};

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'console' && sender.tab) {
    push(consoleLog, sender.tab.id, { level: msg.level, text: msg.text, ts: msg.ts });
  }
});

// A new top-level page starts both logs afresh, like DevTools does.
browser.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) { consoleLog.delete(tabId); networkLog.delete(tabId); }
});
browser.tabs.onRemoved.addListener((tabId) => { consoleLog.delete(tabId); networkLog.delete(tabId); });

const filter = { urls: ['<all_urls>'] };
browser.webRequest.onBeforeRequest.addListener((d) => { started.set(d.requestId, d.timeStamp); }, filter);
const finish = (d, status) => {
  const t0 = started.get(d.requestId);
  started.delete(d.requestId);
  if (d.tabId < 0) return;
  push(networkLog, d.tabId, {
    method: d.method, status, type: d.type, url: d.url,
    ms: t0 ? Math.round(d.timeStamp - t0) : null,
  });
};
browser.webRequest.onCompleted.addListener((d) => finish(d, d.statusCode), filter);
browser.webRequest.onErrorOccurred.addListener((d) => finish(d, d.error), filter);

const waitForLoad = (tabId) => new Promise((resolve) => {
  const done = (id, info, tab) => {
    if (id === tabId && info.status === 'complete') {
      browser.tabs.onUpdated.removeListener(done);
      clearTimeout(timer);
      resolve({ tabId, title: tab.title, url: tab.url });
    }
  };
  // Resolve anyway on a slow page, with whatever has loaded by then.
  const timer = setTimeout(async () => {
    browser.tabs.onUpdated.removeListener(done);
    const tab = await browser.tabs.get(tabId);
    resolve({ tabId, title: tab.title, url: tab.url, status: tab.status });
  }, 12000);
  browser.tabs.onUpdated.addListener(done);
});

const run = async (tabId, code) => {
  const [result] = await browser.tabs.executeScript(tabId, { code });
  return result === undefined || result === null ? null : JSON.parse(result);
};

const commands = {
  async list_tabs() {
    const tabs = await browser.tabs.query({});
    return tabs.map((t) => ({ id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url }));
  },
  async open_tab({ url, active = false }) {
    const tab = await browser.tabs.create({ url, active });
    return waitForLoad(tab.id);
  },
  async select_tab({ tabId }) {
    const tab = await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    return { tabId, title: tab.title, url: tab.url };
  },
  async navigate({ tabId, url }) {
    const loaded = waitForLoad(tabId);
    await browser.tabs.update(tabId, { url });
    return loaded;
  },
  async reload({ tabId, bypassCache = false }) {
    const loaded = waitForLoad(tabId);
    await browser.tabs.reload(tabId, { bypassCache });
    return loaded;
  },
  async close_tab({ tabId }) {
    await browser.tabs.remove(tabId);
    return { closed: tabId };
  },
  eval({ tabId, function: fn }) {
    return run(tabId, `Promise.resolve((${fn})()).then((v) => JSON.stringify(v === undefined ? null : v))`);
  },
  click({ tabId, selector }) {
    return run(tabId, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('No element matches ' + ${JSON.stringify(selector)});
      el.scrollIntoView({ block: 'center' });
      el.click();
      return JSON.stringify({ clicked: el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''), text: (el.innerText || el.value || '').trim().slice(0, 80) });
    })()`);
  },
  type({ tabId, selector, value }) {
    return run(tabId, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('No element matches ' + ${JSON.stringify(selector)});
      el.focus();
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return JSON.stringify({ value: el.value });
    })()`);
  },
  async screenshot({ tabId }) {
    const tab = await browser.tabs.update(tabId, { active: true });
    // Give the newly active tab a frame to paint before capturing it.
    await new Promise((r) => setTimeout(r, 200));
    return browser.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  },
  console({ tabId, clear = false }) {
    const list = consoleLog.get(tabId) || [];
    if (clear) consoleLog.delete(tabId);
    return list;
  },
  network({ tabId, filter: needle, clear = false }) {
    const list = networkLog.get(tabId) || [];
    if (clear) networkLog.delete(tabId);
    return needle ? list.filter((r) => r.url.includes(needle)) : list;
  },
};

function connect() {
  const ws = new WebSocket(URL);
  ws.onmessage = async (event) => {
    const { id, method, params } = JSON.parse(event.data);
    try {
      if (!commands[method]) throw new Error(`Unknown command ${method}`);
      ws.send(JSON.stringify({ id, result: await commands[method](params || {}) }));
    } catch (err) {
      ws.send(JSON.stringify({ id, error: err && err.message ? err.message : String(err) }));
    }
  };
  // The server lives only while a Claude session runs, so keep knocking.
  ws.onclose = () => setTimeout(connect, 3000);
}
connect();
