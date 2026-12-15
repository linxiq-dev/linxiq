# 插件中心

灵栖主窗口 → 设置 → 「插件中心」。Windows 托盘菜单和 `linxiq plugin ui` 打开的是同一页。
它是原生界面，不启动 HTTP 服务，也不显示插件提供的代码。

## 插件列表

- **可用插件**：随客户端提供的，以及灵栖服务器目录里的。点「一键安装」下载、核对并安装，然后点「启用」。
  读不到在线目录时会说明，仍可使用上次读到的和随客户端提供的。
- **本地安装**：选择 `.lxp` 文件或已签名的目录。发布者要先受信任（`linxiq plugin trust`）。
- **已安装**：状态、版本、「设置」「停用」。有新版本时显示版本号和「更新」，点一下就更新。
- **更多管理**：
  - 「运行日志」显示插件写到标准错误的内容，以及灵栖记录的启动、退出和重试。只保存在这台电脑上。
  - 「回滚版本」「移除插件」。移除后插件自己的数据保留。

## 插件的设置

每个插件都有「设置」，要先启用并就绪。页面由两部分组成。

**插件自己的部分**有三种来源：

| 插件 | 页面 |
| --- | --- |
| 有自己的设置页（清单 `settings:true`） | 插件返回页面内容，灵栖显示。选哪些内容、事件交给谁由插件决定，结果同步给灵栖 |
| 没有设置页，但内容分账号和资源（`resources:true`） | 灵栖列出插件检测到的内容，每项一个开关。打开后可以选择「事件交给」哪个 Agent，以及是否「连同正文一起交出去」 |
| 都没有 | 不用设置，启用后直接可用 |

选中过的内容暂时检测不到时仍然列出，并标明「当前未检测到」，可以关掉。目标应用的窗口被隐藏时，会出现「唤醒窗口并检测」。

**灵栖的部分**在页面最后：「可以执行写操作的 Agent」列出本人同意过的 Agent 和日期，每个都能「收回」。收回时正在执行的插件调用会中断，这个 Agent 下次写操作重新询问。

灵栖自己的控件用 `linxiq:` 开头的标识，插件页面里出现这种标识的控件会被丢掉，所以插件不能冒充灵栖的控件。

## 本机通信

窗口通过桌面窗口协议发送 `page` 和 `panel-action`，宿主执行固定的几个动作：
`refresh`、`install`、`installCatalog`、`enable`、`disable`、`remove`、`rollback`、`settingsGet`、`settingsSet`、`logs`。
其余管理动作只有本机命令行能用。返回的状态经过筛选，不含接收方的地址、凭据变量名和插件的原始错误。

切换页面后旧面板停止推送。登录账号变化时清空当前设置和未完成的操作，上一个账号的结果不会显示出来。

## 验证

```sh
node --test tests/plugin-console.test.mjs tests/plugin-cli.test.mjs tests/plugin-desktop-window.test.mjs
cargo test --locked --manifest-path products/linxiq-computer/view/Cargo.toml
```

设置 `LINXIQ_UI_PREVIEW` 为已有的输出目录后，执行
`cargo test --locked --manifest-path products/linxiq-computer/view/Cargo.toml native_plugins_preview -- --ignored`
可以把各个状态画成图片检查。
