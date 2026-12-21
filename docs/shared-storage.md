# 使用共享存储与共享服务

登录后，从首页打开「共享存储」。文件名从项目开始，例如 `小说/草稿/第一章.md`。项目按文件夹展示，可以筛选、上传、移动、下载、常驻、移入回收站或恢复。写入旧版本会另存冲突副本。把工作文件放进所选目录的项目子目录即可双向同步，根层文件不上传。更换目录只接受空目录，原目录完整保留。已绑定磁盘消失时暂停同步，不自动建空盘。

自动同步小文件，默认上限 1 MiB。大文件在文件页按需获取，选中项目常驻或单文件常驻后才要求工作目录一直有内容。缓存目标默认 2 GiB。唯一副本与常驻内容优先保留，可能超过目标。默认方案只有在需要时才向桥接桶传单个对象，切换付费持久云盘或自带桶会同步现有本机副本。向 Muse 开放时在「项目授权」选择具体目录、有效期、读写与总字节上限，结束后可以撤销。

## 本机接入

本机应用从灵栖私有目录的 `storage/<账号目录>/local.json` 读取当前的 `base` 和 `token`，每次启动重新读取。Windows 服务版的个人副本在 LocalAppData 下的 linxiq 目录。只允许同机可信应用使用，禁止发布该文件或把令牌写入网页或日志。外部 Agent 使用项目授权，不分发本机凭据。

| 接口 | 作用 |
| --- | --- |
| GET /storage/tree | 完整逻辑树、当前序列、同步状态、目录与配额 |
| GET /storage/events | SSE 推送变化路径与版本，重连后读取最新树 |
| GET /storage/file/项目/路径 | 支持单一区间 Range、版本 If-Match，响应带 ETag、摘要和来源 |
| PUT /storage/file/项目/路径 | 正文为文件，X-Base-Rev 必填，新建为 0，以返回路径为准 |
| DELETE /storage/file/项目/路径 | 携带 X-Base-Rev 软删除 |
| POST /storage/edit | JSON 携带 action、path、baseRev，move 和 copy 还要提供 to |

每段路径单独 URL 编码，所有请求用 Authorization Bearer。服务端仅监听 127.0.0.1，并检查 Host 和 Origin。管理页拥有一小时本机管理会话，过期后从客户端重新打开。本机应用凭据不能签发项目令牌或更换目录。

Agent 使用 `link_storage`，受文件开关和 Agent 文件权限约束。用 `link_services` 发布本机应用。客户端打开同账号服务时优先为服务创建独立回环端口，路径为 `/s/<serviceId>/`，支持根路径资源、HTTP、SSE 和 WebSocket。程序也可用 `linxiq service connect <服务名>` 固定本机端口。外部访问、没有合适直连的设备及旧版使用原 HTTPS 入口。直连绕过服务域名解析和边缘数据转发，仍需 Remote 确认身份、协商和同步服务权限。

## 路由与原生占位

P0 校验本机对象，P1 优先局域网，P2 选择加密对等直连。使用 Remote 已有的出口地区判断国内外，跨区且已开通云端时优先 P3 已有云副本或 P4 单对象桥接。中继连接不传文件块。首次下载以流方式写入校验缓存，校验后提供 Range。多个请求共用同一个下载。未开通云端且来源离线时等待来源恢复。

Windows 安装包构建需 Windows SDK 和 MSVC。CFAPI 在用户配置目录下提供独立的只读占位视图，写入使用同步目录或 HTTP。服务进程的目录只给系统账户，个人同步目录在本人会话进程中访问。macOS 安装包包含 FileProvider 扩展与域辅助程序。正式签名需应用组 group.com.linxiq.desktop.storage 和对应的描述文件，构建时可用 LINXIQ_STORAGE_PROFILE 指定扩展描述文件。Finder 支持按需获取与现有文件内容写回，目录变更使用文件页或真实目录。原生组件不可用时用户态目录、文件页与 API 仍可用。

## 本地验证

先构建相邻的 linxiq-remote 仓库，再从本仓库运行下列命令。跨仓测试使用临时账号，外部云桶由测试替身提供。

```sh
pnpm check
pnpm build
LINXIQ_REMOTE_TEST_ROOT="$PWD/../linxiq-remote" LINXIQ_MUSE_TEST_ROOT="$PWD/../linxiq-muse" node --test tests/*.test.mjs
node scripts/storage-ui-smoke.mjs
```

跨机联调应分别验证同局域网、异地同区域、跨区、来源机离线、账号切换、撤权和系统重启。确认两端各自的占位符在资源管理器或 Finder 中可见，打开后内容与来源一致，常驻文件不回收，撤权后新请求被拒绝。
