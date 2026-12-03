#!/usr/bin/env node
// MCP server that relays Claude Code's tool calls to the firefox-bridge
// extension over a localhost WebSocket. No Marionette, no remote agent: the
// browser never reports itself as automated, so sites treat it as a person's.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { writeFileSync } from 'node:fs';
import { z } from 'zod';

const PORT = Number(process.env.FIREFOX_BRIDGE_PORT || 47615);
const TIMEOUT_MS = 15000;

let socket = null;
let seq = 0;
const pending = new Map();

const wss = new WebSocketServer({
  host: '127.0.0.1',
  port: PORT,
  // Any web page can open a WebSocket to localhost, and the browser sets its
  // real Origin, which a page cannot forge. Only the extension may connect.
  verifyClient: ({ origin }) => typeof origin === 'string' && origin.startsWith('moz-extension://'),
});

let listenError = null;
wss.on('error', (err) => {
  listenError = err.code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use, most likely by another Claude session's firefox-bridge: only one session can drive the browser at a time. Check with: lsof -nP -iTCP:${PORT} -sTCP:LISTEN`
    : String(err);
});

wss.on('connection', (ws) => {
  // A reconnect replaces the old socket; its in-flight calls fail cleanly.
  if (socket && socket !== ws) socket.close();
  socket = ws;
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const call = pending.get(msg.id);
    if (!call) return;
    pending.delete(msg.id);
    clearTimeout(call.timer);
    msg.error ? call.reject(new Error(msg.error)) : call.resolve(msg.result);
  });
  ws.on('close', () => {
    if (socket === ws) socket = null;
    for (const [id, call] of pending) {
      clearTimeout(call.timer);
      call.reject(new Error('The extension disconnected.'));
      pending.delete(id);
    }
  });
});

function send(method, params = {}) {
  if (listenError) return Promise.reject(new Error(listenError));
  if (!socket) {
    return Promise.reject(new Error(
      'No browser connected. Is Firefox running with the firefox-bridge extension enabled? It reconnects every few seconds.'));
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out after ${TIMEOUT_MS / 1000}s.`));
    }, TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const text = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

// Every tool is a thin relay, so failures come back as tool errors, not crashes.
const relay = (method, shape = (r) => text(r)) => async (params) => {
  try {
    return shape(await send(method, params), params);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.message }] };
  }
};

const server = new McpServer({ name: 'firefox-bridge', version: '0.1.0' });
const tabId = z.number().int().describe('Tab id from list_tabs or open_tab');

server.registerTool('list_tabs', {
  description: 'List open tabs in every window: id, window, active, title, url.',
  inputSchema: {},
}, relay('list_tabs'));

server.registerTool('open_tab', {
  description: 'Open a URL in a new background tab and return its id. Use this for your own work rather than navigating a tab the user is reading.',
  inputSchema: { url: z.string(), active: z.boolean().optional().describe('Bring it to the front (default false)') },
}, relay('open_tab'));

server.registerTool('select_tab', {
  description: 'Bring a tab and its window to the front.',
  inputSchema: { tabId },
}, relay('select_tab'));

server.registerTool('navigate', {
  description: 'Load a URL in a tab and wait for it to finish loading.',
  inputSchema: { tabId, url: z.string() },
}, relay('navigate'));

server.registerTool('reload', {
  description: 'Reload a tab and wait for it to finish loading. Use this after editing a file the user has open.',
  inputSchema: { tabId, bypassCache: z.boolean().optional() },
}, relay('reload'));

server.registerTool('close_tab', {
  description: 'Close a tab. Only close tabs you opened, unless the user asks.',
  inputSchema: { tabId },
}, relay('close_tab'));

server.registerTool('eval', {
  description: 'Run a JS function in the tab and return its JSON result, e.g. "() => document.title". Runs in an isolated content-script world: the DOM is shared, but page globals need window.wrappedJSObject. Async functions are awaited.',
  inputSchema: { tabId, function: z.string() },
}, relay('eval'));

server.registerTool('click', {
  description: 'Click the first element matching a CSS selector. The event is synthetic (isTrusted false).',
  inputSchema: { tabId, selector: z.string() },
}, relay('click'));

server.registerTool('type', {
  description: 'Set the value of an input, textarea or select matching a selector, firing input and change events.',
  inputSchema: { tabId, selector: z.string(), value: z.string() },
}, relay('type'));

server.registerTool('screenshot', {
  description: 'Capture the visible part of a tab as PNG. The tab is brought to the front first, since only a visible tab can be captured. Pass saveTo to write the file instead of returning the image.',
  inputSchema: { tabId, saveTo: z.string().optional().describe('Absolute path for the PNG') },
}, relay('screenshot', (dataUrl, { saveTo }) => {
  const data = String(dataUrl).replace(/^data:image\/png;base64,/, '');
  if (saveTo) {
    writeFileSync(saveTo, Buffer.from(data, 'base64'));
    return text(`Saved ${saveTo}`);
  }
  return { content: [{ type: 'image', data, mimeType: 'image/png' }] };
}));

server.registerTool('console', {
  description: 'Console messages, uncaught errors and unhandled rejections recorded in a tab since its last page load (up to 500).',
  inputSchema: { tabId, clear: z.boolean().optional().describe('Empty the buffer after reading') },
}, relay('console'));

server.registerTool('network', {
  description: 'Requests the tab made since its last page load (up to 500): method, status, type, url, ms.',
  inputSchema: {
    tabId,
    filter: z.string().optional().describe('Only URLs containing this text'),
    clear: z.boolean().optional(),
  },
}, relay('network'));

const transport = new StdioServerTransport();
// The WebSocket listener would keep this process alive after Claude Code exits,
// holding the port so no later session could connect. Leave with the client.
transport.onclose = () => process.exit(0);
process.stdin.on('end', () => process.exit(0));
await server.connect(transport);
