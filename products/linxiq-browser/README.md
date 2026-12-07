# linxiq browser extension (灵栖)

Part of its computer's linxiq (docs/device-connectors.md 5.3, 2026-11-27): no sign-in or Remote identity of its own.
linxiq installs it into each browser profile on the computer (its tray's 浏览器 window) and the browser becomes a
connector of that computer, `browser:<id>`; controllers reach it through the computer (named "<computer>/<browser>",
example-pc/Edge), under the computer's owner switches, pause, record and screen arbitration.

- `src/link.js`: the local connection to linxiq (WebSocket on loopback, products/linxiq-computer/browsers.js), with the
  token from the link.json linxiq wrote next to the extension; calls in, answers and screen events out.
- `src/cookies.js`: sign-ins of sites (cookies), once for linxiq's 登录同步 (removed in linxiq 0.10.21); nothing calls it now: remove it and the `cookies` permission with the next extension version.
- `src/device.js`: the methods controllers call (`link.mcp`, `deviceTools/capabilities`, `link.status`).
- `src/tool.js`: the `browser` tool, with `device_browser`'s actions and `@e` references; sessions are
  tabs. Each operator (an Agent session, named by linxiq's scheduler with each call) has a tab group of
  its own, titled with its name and in its colour; a call without one uses the "linxiq" group. The
  groups are in the person's current window by default or, with the popup's "separate window" setting, in
  an unfocused window of their own (`src/tabs.js`; an existing group is moved when the setting changes, on
  the next tab a session opens). In an Agent browser (a profile linxiq keeps for Agents, link.json `agent: true`,
  products/linxiq-computer/agent-browsers.js) a window of its own per operator is the default. A session cannot switch onto another operator's tab, and `tabs` marks
  those tabs with their operator. The groups are remembered across updates of the extension.
- `src/page.js`: the page through CDP: snapshot (interactive controls and headings from the
  accessibility tree, plus clickable elements that declare no role), `find`, and real mouse and
  keyboard input. Secret fields (passwords, one-time codes, card numbers) are never read back.
- `src/cdp.js`: `chrome.debugger` attached only while acting and detached a few seconds later, so the
  "started debugging this browser" bar shows only then. A policy-installed (store) build shows none.

Build: `node products/linxiq-browser/build.mjs [--out <dir>]` → `.artifacts/linxiq-browser/extension`; the published public
key in `public-key.txt` keeps its ID (mfacepnecfamadkniiklkokeihlijbba, browser-install.js EXTENSION_ID) on any machine, so the
Mac and Windows builds ship the same extension. Unpacked extensions need no private key.

SVG 文本和可见图形的快照带有引用与视口位置（`bounds=x:y:width:height`，单位为 CSS 像素）。
重绘后重新读取快照，使用新引用。拖拽使用 `drag`，传入同时可见的 `ref` 和 `toRef`。

画布等没有可用引用的目标可以先调用 `screenshot`，传入 `forInput: true`。按图像宽高把坐标换算为
0 到 1 之间的比例（上限不包含 1），用返回的 `frame.captureId` 和 `point: {x, y}` 点击，
拖拽再传 `toPoint`。每张截图凭据只供当前标签页执行一次手势，有效期为 30 秒。页面导航、滚动
或视口变化后重新截图。

日期、时间和数字输入使用字段的原生格式。多选列表通过 `steps` 内的 `select` 一次传入完整
`values`。快照标有 `scrollable` 的控件可用 `scroll` 的 `ref` 和 `amount` 按 CSS 像素单独滚动。
主控端的 Jev 浏览器目标可用 `expect` 指定可独立核对的文本、地址或选择器。

Installing and updating: by linxiq (products/linxiq-computer/browser-install.js): developer mode, "Load unpacked" of the
folder it prepared; a new linxiq version refreshes the folder and reloads the extension. The popup only shows the
connection.

- `src/screen.js`, `src/cast.js`: a session's screen for controllers (DSH's remote browser page and its side panel
  tab): frames, takeover and input (click, drag, scroll, keys, text, back/forward/reload, navigate), a person's own
  session (`screenStart`) and the session list (`screenSessions`). Looking never brings a tab forward (two sessions in
  one window used to flip back and forth); a view opened with `reveal` (the remote browser page) shows its tab and
  gets frames as a screencast, or, when none comes (a window covered by others is not painted on Windows), a capture
  that makes the page draw.

Not yet: iframes, reading through content scripts (no debugger for reads), handoff and takeover, the
stop switch, intents (Jev) on extension devices.
