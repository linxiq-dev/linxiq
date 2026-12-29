# 灵栖构建与发布

三个仓库分别维护产品（`linxiq`）、Remote 服务和共享源码（`linxiq-remote`）、DSH 集成（`linxiq-dsh`）。

## 分支与环境

- 日常开发在 `develop`。测试版发到香港测试开发服务器 `dev.linxiq.com`，一律用 linxiq-dev/linxiq-release 仓库（见该仓库的 `AGENTS.md`）：`node scripts/run.mjs all --domain dev.linxiq.com`（`--domain dev.linxiq.com` 默认即它），可点名 `server windows mac agent extension wechat` 或 `client` 只发几样，支持 `--preflight` / `--dry-run`。流水线拉 `develop` 编译、测试、签名。签名钥匙和上传方式不在本仓库。
- `main` 是正式版分支。香港测试服验收通过后，审查并合入 `main`。正式版发新加坡正式服务器 `linxiq.com`：在 linxiq-release 跑 `node scripts/run.mjs all --domain linxiq.com`（拉 `main`，仅允许正式 semver `x.y.z`）。杭州旧线 `linxiq.cn` 只保留旧线上服务，严禁 1.0 发布流指向 `linxiq.cn`。
- 正式安装包、扩展和套件发布到对应仓库的 GitHub Release。官网提供指向具体正式 tag 附件的链接。正式下载与更新只采用已定版的下载清单，清单记录版本、下载地址与 SHA-256。香港测试服（`dev.linxiq.com`）与新加坡正式服（`linxiq.com`）分别配置服务地址、账号及设备数据、发布凭据和更新入口。

## 构建与验收

- 从各仓库固定的 Git 提交构建。两个下游用各自的 SDK 锁固定 Remote 提交 SHA，并按 SDK 文件清单准备共享源码。独立 SDK npm 发布或预打包不作为正式产品构建的前置步骤。
- 改动共享源码后，从干净检出构建受影响的产品并核对锁定的 Remote 提交。候选版在香港测试服 `dev.linxiq.com` 验证首装、升级、远控及现有客户端兼容，再推进新加坡正式服发布。
- 正式发布记录注明各仓库 tag 或提交、锁定的 Remote 提交和产物校验值。切换更新入口前核对正式 Release 附件可下载、校验值匹配，保留可回滚的版本。

## 仓库职责

本仓库负责客户端、浏览器扩展、Agent 插件，以及客户端自动更新和安装产物。
