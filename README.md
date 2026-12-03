# firefox-bridge

Lets a local Claude Code session read and drive **your own Firefox Developer Edition** without
Marionette. Marionette and the remote agent make Firefox report itself as automated
(`navigator.webdriver`), and bot protection on live sites blocks that browser. This uses an
ordinary extension instead, so to a site it's just you.

```
Claude Code ⇄ (stdio) server/index.js ⇄ ws://127.0.0.1:47615 ⇄ extension (background.js)
```

The server accepts a connection only from a `moz-extension://` origin. Any web page can open a
WebSocket to localhost, but a page can't forge its Origin.

## Install

1. **Allow an unsigned extension.** In Firefox Developer Edition, open `about:config` and set
   `xpinstall.signatures.required` to `false`. Release Firefox doesn't allow this.
2. **Build and install it.** Run `npm install && npm run build`, then in `about:addons` use
   ⚙ → *Install Add-on From File…* and pick `dist/firefox-bridge.xpi`.
3. **Register the server** (once per machine):
   ```bash
   claude mcp add firefox-bridge --scope user -- node ~/Projects/firefox-bridge/server/index.js
   ```

A Claude Code session started after step 3 has the tools. The extension retries its connection
every 3 seconds, so the order Firefox and Claude start in doesn't matter.

After changing the extension, bump `version` in `extension/manifest.json`, rebuild and reinstall.

## Tools

`list_tabs`, `open_tab`, `select_tab`, `navigate`, `reload`, `close_tab`, `eval`, `click`,
`type`, `screenshot`, `console`, `network`.

- `eval` runs in the content-script world. The DOM is shared, and page globals are on
  `window.wrappedJSObject`. Async functions are awaited, and results must be JSON.
- `console` and `network` hold what a tab did since its last page load, up to 500 entries each.
  Both reset on navigation, like DevTools.

## Limits

- Clicks and typing are synthetic (`isTrusted` is false). The odd site that checks won't accept
  them.
- `screenshot` captures only the visible area, and brings the tab to the front first.
- No logpoints, profiler or debugger. For those, use the headless `firefox-solo` server.
- One Claude session at a time: the second one finds the port taken and says so. The server exits
  with its session, which frees the port.

## Testing

`npm run build`, then run a headless Developer Edition on a throwaway profile, with the `.xpi` in
`<profile>/extensions/firefox-bridge@augustash.xpi` and these lines in `user.js`:

```
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.autoDisableScopes", 0);
user_pref("toolkit.startup.max_resumed_crashes", -1);
```

The last line matters if you kill the browser between runs. Firefox counts each kill as a startup
crash, and after three it restarts into Safe Mode: extensions off, so the bridge never connects.

That restart is also how a test leaves a stuck browser behind (wac, 2026-12-03). Firefox relaunches
itself with the profile in environment variables and **none of the original arguments**, so
`pkill -f <profile>` no longer matches it. Headless, its Safe Mode prompt is a 0×0 window nobody can
answer, so it spins at full CPU forever. And because it runs from the same app as your default
browser, macOS sends every `open` to it, and they all fail with error -1712. So:

- Launch with `MOZ_DISABLE_AUTO_SAFE_MODE=1` in the environment as well as the pref above.
- Stop the browser by the PID you spawned (`child.kill()`), never with `pkill -f`.
- After the last run, check that nothing survived:
  `ps eww -ax | grep '[X]RE_PROFILE_PATH=<profile>'` should print nothing.
