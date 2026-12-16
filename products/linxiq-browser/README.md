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
- `src/human.js`: how a person's hand moves (pace `human`, the default): the pointer goes to a target along a curve,
  settles, presses for 45–180 ms at a point scattered inside the element; keys come with a person's rhythm, Shift
  for capitals and shifted symbols, Chinese through an input method's composition (key 229); scrolling turns the wheel.
  A fill takes a few seconds at most: a text that cannot be typed within about three (some 25 characters, or a dozen
  Chinese ones) is pasted in one piece, and typing that a page holds up goes in at once after five; only `perKey` types on
  however long it takes. Pace `fast` is the old instant input. Why: linxiq-remote docs/browser-bot-detection-2026-12-13.md.
  A page that takes one event slower than 600 ms gets the rest at once, and a human-pace fill that changed nothing is
  filled as fast does.
- What covers a target (a dialog just answered, fading out) gets 2.5 s to go before an action is refused; nothing is ever
  sent through it.
- A full-page screenshot of a page that scrolls in a box of its own (a fixed top bar and side bar around it) opens the box
  out: page.js scrolls it a screenful at a time (content.js areaStart, areaAt, areaEnd), joins the pictures with the bars
  once, and puts the page back as it was. At most 16000 pixels high; the answer's `note` says when the page is higher.
- `src/flow.js`: a flow of the account's 做法库 (link_flows; the library is products/linxiq-computer/flows.js): declarative
  steps (open, click, fill, wait, read ...) on named sites, elements by role and label (never refs), values as
  {{params}}. The tool's action `flow` replays one here: each target is found on the page as it is now, every step
  only on the flow's sites, and the first step that fails is answered with what it was to do and the page, for the
  Agent to fix. No step runs code in the page.
- `tools/detection-check.mjs`: before a release, runs a browser of the account through the public bot-detection pages
  (rebrowser, sannysoft, BrowserScan, deviceandbrowserinfo with its sign-in test, fingerprint-scan's behaviour test;
  the sign-ins get a made-up address) and says which pass: `node products/linxiq-browser/tools/detection-check.mjs
  MacBook/Edge --as <agent>`. Not part of the extension.
- `src/cdp.js`: `chrome.debugger` attached only while acting and detached 30 s after the last action, so the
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

读长页面不会被悄悄截断：`text` 默认最多 20000 字，超出时返回 `truncated`、`totalChars` 和 `nextOffset`，
用 `offset` 接着读（`maxChars` 最多 100000）；`snapshot` 超过 600 行时说明下一段的 `offset`，带 `ref` 只列这一块。
`click` 支持 `clickCount`（2 为双击）和 `button`（`right` 打开网页自己的菜单，浏览器自带的菜单不弹出）。
`fill`、`type` 加 `perKey` 逐键输入，给逐字校验的输入框用。`screenshot` 带 `ref` 只截这个元素，带 `marks`
在每个可见控件上画框并标出引用。写操作期间网页脚本的报错和失败请求（状态码 ≥ 400）放进结果的 `pageErrors`、
`failedRequests`：报错由页面里的监听器记录（`chrome.scripting` 注入到页面自己的环境），请求和浏览器的报错信息
由调试器挂接期间的 Network、Log 记录；始终不开 Runtime，网页察觉不到。地址去掉查询参数后再返回。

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
