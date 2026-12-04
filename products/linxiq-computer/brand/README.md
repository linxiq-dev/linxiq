# 灵栖 linxiq 的标志

一个粗圆角的 L，上面栖着一个圆点。L 是 linxiq 的首字母，也是一根枝、一个座位；圆点是“灵”，栖在上面，就是“灵栖”。主色从品牌蓝过渡到青色（`#3D6BFF` → `#15B8D4`，左上到右下）。

## 几何

标志画在 16 格的网格上，16 像素的托盘图标正好落在整像素上，放大后比例不变：

- 竖笔：x 2–6，从 y 1 到底，顶端半圆；
- 底笔：y 11–15，到 x 15，右端半圆；外角圆角半径 2，内角倒圆 1.2；
- 圆点：圆心 (11, 6.5)，半径 2.75，离底笔和竖笔各留出一点空隙。

标志自己的方框是 x 1.5–15.5、y 1–15（14 × 14）。应用图标里，标志占底板宽度的 58%，居中。

## 文件

| 文件 | 用途 |
|---|---|
| `mark.svg` | 标志，品牌渐变，透明底 |
| `mark-mono.svg`、`mark-white.svg` | 单色：黑（模板、印刷）、白（深色底） |
| `app-icon-macos.svg` | macOS 应用图标母版：1024 画布，824 底板，带系统规范的留白和阴影 |
| `app-icon.svg` | 满版圆角方块（圆角 22%）：Windows、网页 |
| `generated/AppIcon.icns` | linxiq.app 和 linxiq-view.app 的图标（`macos/bundle.sh`） |
| `generated/linxiq.ico` | 16–256 像素，嵌进 linxiq-tray.exe、linxiq-view.exe（各自的 `build.rs`），安装包和卸载程序（`windows/installer.nsi`） |
| `generated/app-64.png` | linxiq-view 窗口的标题栏和任务栏图标（`view/src/gfx.rs`） |
| `generated/app-96/180/192/512.png`、`favicon.svg` | 网页：favicon、主屏幕图标 |

改了几何或颜色后，在 Mac 上重新生成（要 `rsvg-convert` 和 `iconutil`），连同 `generated/` 一起提交（Windows 构建机上没有这两个工具）：

```bash
python3 make-icons.py
```

## 托盘

托盘不用图片，按状态现画（`tray/src/mark.rs`，同一套几何，用距离场算边缘，任何尺寸都平滑）。macOS 菜单栏是 18 点（Retina 上 36 像素），Windows 通知区按系统缩放取 16、20、24、32 像素。圆点兼做状态灯：

| 状态 | 什么时候 | 样子 |
|---|---|---|
| 在线 | 已连上，没人在看也没人在操作 | 品牌渐变；macOS 是模板图（跟随菜单栏黑白） |
| 离线 | 正在启动、离线重连、暂停接入 | 灰色，圆点变成空心圆环；macOS 是模板图 |
| 有人在看 | 有主控在看画面、有人在远程协助 | 品牌色 L，橙色圆点 |
| 正在被操作 | 有人或 Agent 在操作这台电脑 | 整个变成橙色 |
| 需要处理 | 未登录、要重新登录、后台没运行 | 灰色 L，红色圆点 |

“正在被操作”和“有人在看”在 macOS 上也带颜色，不用模板图：这两种状态关系到安全，不能被菜单栏的单色淡化。
