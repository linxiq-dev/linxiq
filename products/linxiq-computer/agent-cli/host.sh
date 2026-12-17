#!/bin/sh
# 灵栖（linxiq）：把这台 Linux 服务器接入灵栖，常驻运行——可被控，也能把本机的网页服务发布到灵栖（服务托管）。
#
#   curl -fsSL __LINXIQ_SERVER__/install/host.sh | sudo sh
#   curl -fsSL __LINXIQ_SERVER__/install/host.sh | sudo sh -s -- --name <在灵栖里显示的名称>
#   curl -fsSL __LINXIQ_SERVER__/install/host.sh | sudo sh -s -- --uninstall [--purge]
#
# 装到 /opt/linxiq：灵栖自带的 Node.js（不动系统里的 Node）和灵栖运行时；建无登录权限的系统用户 linxiq（状态在
# /var/lib/linxiq），装 systemd 服务 linxiq 和管理命令 linxiq-host。还没加入账号时显示确认码：在任意一台已登录的灵栖
# 客户端「设备与客户端 → 批准设备加入」输入，或打开显示的链接批准，之后开机自启。再运行一次就是升级到站点上的新版本。
# --uninstall 停止并移除程序，保留登录状态；加 --purge 连同登录状态和 linxiq 用户一起删除（账号里的这台设备请在
# 灵栖「设备与客户端」里删除）。
# 装好后有定时器 linxiq-update.timer（大约每 6 小时，以 root 运行 /opt/linxiq/host.sh --update）：站点发布了新版本、
# 而且没有人在用这台电脑时自动升级。--update 只做升级，不显示确认码。
set -eu
SERVER='__LINXIQ_SERVER__'
NODE_VERSION=22.23.5
PREFIX=/opt/linxiq
STATE=/var/lib/linxiq
UNIT=/etc/systemd/system/linxiq.service
UPDATE_UNIT=/etc/systemd/system/linxiq-update.service
UPDATE_TIMER=/etc/systemd/system/linxiq-update.timer
COMMAND=/usr/local/bin/linxiq-host
ACCOUNT=linxiq

say() { printf '%s\n' "$*"; }
die() { printf '灵栖：%s\n' "$*" >&2; exit 1; }

name='' uninstall='' purge='' update=''
while [ $# -gt 0 ]; do
  case "$1" in
    --name) [ $# -ge 2 ] || die '--name 后面要写名称'; name=$2; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    --update) update=1; shift ;;
    *) die "不认识的参数：$1" ;;
  esac
done

[ "$(uname -s)" = Linux ] || die '这个脚本只用于 Linux。Mac 和 Windows 请到站点首页下载灵栖。'
[ "$(id -u)" -eq 0 ] || die "需要管理员权限，请这样运行：curl -fsSL $SERVER/install/host.sh | sudo sh"
command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] || die '这台机器没有在用 systemd，暂不支持。'

if [ -n "$uninstall" ]; then
  systemctl disable --now linxiq-update.timer >/dev/null 2>&1 || true
  systemctl disable --now linxiq >/dev/null 2>&1 || true
  rm -f "$UNIT" "$COMMAND" "$UPDATE_UNIT" "$UPDATE_TIMER"
  systemctl daemon-reload
  rm -rf "$PREFIX"
  if [ -n "$purge" ]; then
    rm -rf "$STATE"
    userdel "$ACCOUNT" >/dev/null 2>&1 || true
    say '已移除灵栖和这台服务器的登录状态。请在灵栖「设备与客户端」里删除这台设备。'
  else
    say "已移除灵栖。登录状态还在 $STATE（重新安装会沿用；加 --purge 一并删除）。"
  fi
  exit 0
fi

# --update（定时器）：没装过就什么都不做。
if [ -n "$update" ] && [ ! -f "$PREFIX/runtime/linxiq.mjs" ]; then exit 0; fi

case "$(uname -m)" in
  x86_64|amd64) arch=x64; node_sum=c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1 ;;
  aarch64|arm64) arch=arm64; node_sum=8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3 ;;
  *) die "暂不支持这种处理器：$(uname -m)（支持 x86_64 和 ARM64）" ;;
esac
for tool in curl tar sha256sum runuser useradd; do
  command -v "$tool" >/dev/null 2>&1 || die "缺少命令 $tool，请先安装后再运行。"
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
node="$PREFIX/node/bin/node"

# 1. Node.js（灵栖自己的一份）：官方站点，连不上时用国内镜像；都按写在这里的 SHA-256 核对。
if [ "$("$node" -v 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
  file="node-v$NODE_VERSION-linux-$arch.tar.gz"
  say "下载 Node.js $NODE_VERSION…"
  got=''
  for base in https://nodejs.org/dist https://npmmirror.com/mirrors/node; do
    if curl -fsSL --connect-timeout 15 --retry 2 "$base/v$NODE_VERSION/$file" -o "$work/node.tar.gz"; then
      got=$(sha256sum "$work/node.tar.gz" | cut -d' ' -f1)
      [ "$got" = "$node_sum" ] && break
      say "从 $base 下载的 Node.js 校验不符，换一个来源…"
    fi
    got=''
  done
  [ -n "$got" ] || die '下载 Node.js 失败（或校验不符），已停止。'
  rm -rf "$work/node" && mkdir -p "$work/node" && tar -xzf "$work/node.tar.gz" -C "$work/node" --strip-components=1
  mkdir -p "$PREFIX"
  rm -rf "$PREFIX/node.new" && mv "$work/node" "$PREFIX/node.new"
  rm -rf "$PREFIX/node" && mv "$PREFIX/node.new" "$PREFIX/node"
fi

# 2. 灵栖运行时：这个站点发布的 Agent 包（同一个运行时），按站点给的 SHA-256 核对。
info=$("$node" -e '
  const [server] = process.argv.slice(1)
  fetch(new URL("/api/v1/site", server)).then(r => r.json()).then(site => {
    const file = (site.downloads?.agent ?? []).find(item => /\.tar\.gz$/.test(item.file))
    if (!file) process.exit(3)
    console.log([new URL(file.mirror ?? file.url, server).href, file.sha256, file.version].join(" "))
  }).catch(error => { console.error(error.message); process.exit(2) })' "$SERVER") || die "这个站点还没有发布灵栖运行时（$SERVER）。"
# shellcheck disable=SC2086 # three words: address, SHA-256, version
set -- $info
url=$1 sum=$2 version=$3
if [ -n "$update" ]; then
  # 已是站点上的版本；或者有人正在用这台电脑（正在操作、Agent 在操作桌面、有人看着或拿着屏幕、有任务在跑；只是连着的
  # 主控不算，Agent 一直连着）：这次不升级，等下一次。
  [ "$(cat "$PREFIX/runtime/.version" 2>/dev/null || true)" != "$version" ] || exit 0
  busy=$(runuser -u "$ACCOUNT" -- env LINXIQ_HOME="$STATE" HOME="$STATE" "$node" "$PREFIX/runtime/linxiq.mjs" control status 2>/dev/null \
    | "$node" -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{try{const s=JSON.parse(t);console.log(s.active||s.taskCount>0||s.terminals>0||s.desktop?.agentActive||s.screen?.holder==="human"||(s.views??[]).length>0?"yes":"no")}catch{console.log("no")}})' || echo no)
  [ "$busy" != yes ] || { say "有人正在用这台电脑，$version 下次再装。"; exit 0; }
fi
say "下载灵栖 $version…"
curl -fsSL --retry 2 "$url" -o "$work/linxiq.tar.gz"
[ "$(sha256sum "$work/linxiq.tar.gz" | cut -d' ' -f1)" = "$sum" ] || die '下载的灵栖运行时校验不符，已停止。'
mkdir -p "$work/x" && tar -xzf "$work/linxiq.tar.gz" -C "$work/x"
runtime=$(find "$work/x" -name linxiq.mjs -type f | head -n 1)
[ -n "$runtime" ] || die '运行时包里没有 linxiq.mjs'

# 3. 系统用户、程序、服务和管理命令。
if ! id "$ACCOUNT" >/dev/null 2>&1; then
  shell=$(command -v nologin || echo /bin/false)
  useradd --system --home-dir "$STATE" --shell "$shell" "$ACCOUNT"
fi
install -d -o "$ACCOUNT" -g "$ACCOUNT" -m 700 "$STATE"
running=''
systemctl is-active --quiet linxiq 2>/dev/null && running=1
[ -z "$running" ] || systemctl stop linxiq
mkdir -p "$PREFIX" && chmod 755 "$PREFIX"
rm -rf "$PREFIX/runtime.new" && cp -R "$(dirname "$runtime")" "$PREFIX/runtime.new"
chmod -R a+rX "$PREFIX/runtime.new" "$PREFIX/node"
rm -rf "$PREFIX/runtime" && mv "$PREFIX/runtime.new" "$PREFIX/runtime"
printf '%s\n' "$version" > "$PREFIX/runtime/.version"
cat > "$UNIT" <<EOF
[Unit]
Description=linxiq background service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$ACCOUNT
Group=$ACCOUNT
Environment=LINXIQ_HOME=$STATE
Environment=HOME=$STATE
Environment=LINXIQ_MANAGEMENT_PORT=17783
ExecStart=$node $PREFIX/runtime/linxiq.mjs start
Restart=on-failure
RestartSec=3
RestartPreventExitStatus=73
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
cat > "$COMMAND" <<EOF
#!/bin/sh
# 灵栖的管理命令：以服务账号 $ACCOUNT 运行（例如 sudo linxiq-host service publish 名称 --url http://127.0.0.1:3000）。
[ "\$(id -u)" -eq 0 ] || exec sudo "\$0" "\$@"
exec runuser -u $ACCOUNT -- env LINXIQ_HOME=$STATE HOME=$STATE $node $PREFIX/runtime/linxiq.mjs "\$@"
EOF
chmod 755 "$COMMAND"
# 自动升级：一份安装脚本（从站点取，和运行时同一来源）和每 6 小时左右跑一次的定时器。
curl -fsSL --retry 2 "$SERVER/install/host.sh" -o "$PREFIX/host.sh.new" && mv "$PREFIX/host.sh.new" "$PREFIX/host.sh" && chmod 700 "$PREFIX/host.sh" || say '没取到升级用的安装脚本，自动升级先不开。'
if [ -f "$PREFIX/host.sh" ]; then
  cat > "$UPDATE_UNIT" <<EOF
[Unit]
Description=linxiq: update to the release on the homepage when nobody uses this computer
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/bin/sh $PREFIX/host.sh --update
EOF
  cat > "$UPDATE_TIMER" <<EOF
[Unit]
Description=linxiq: look for an update now and then

[Timer]
OnBootSec=15min
OnUnitActiveSec=6h
RandomizedDelaySec=20min
Persistent=true

[Install]
WantedBy=timers.target
EOF
fi
systemctl daemon-reload
[ ! -f "$UPDATE_TIMER" ] || systemctl enable --now linxiq-update.timer >/dev/null 2>&1 || true

# --update：装好新版本、照原样运行，到此为止。
if [ -n "$update" ]; then
  [ -z "$running" ] || systemctl restart linxiq
  say "已升级到灵栖 $version。"
  exit 0
fi

# 4. 还没加入账号：显示确认码，等本人批准。
signed_in() { runuser -u "$ACCOUNT" -- "$node" -e 'try { process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).server ? 0 : 1) } catch { process.exit(1) }' "$STATE/settings.json"; }
if ! signed_in; then
  say ''
  say '把这台服务器加入你的灵栖账号：'
  set -- --auth url --server "$SERVER"
  [ -z "$name" ] || set -- "$@" --name "$name"
  runuser -u "$ACCOUNT" -- env LINXIQ_HOME="$STATE" HOME="$STATE" "$node" "$PREFIX/runtime/linxiq.mjs" login "$@" < /dev/null || true
  signed_in || die '没有加入账号（确认码 10 分钟内有效）。重新运行这条命令即可再试。'
fi

systemctl enable linxiq >/dev/null 2>&1
systemctl restart linxiq
sleep 3
systemctl is-active --quiet linxiq || die "灵栖服务没能启动，请看 journalctl -u linxiq"
say ''
say "完成：灵栖 $version 正在运行，开机自启。"
say '发布本机的网页服务：sudo linxiq-host service publish <名称> --url http://127.0.0.1:<端口>'
say '查看服务：sudo linxiq-host service list    日志：journalctl -u linxiq'
say "允许远程执行命令、读写文件（false 是关）：sudo linxiq-host control switches '{\"exec\":true,\"files\":true}'"
say "升级：会自动进行（定时器 linxiq-update.timer）；想马上升级就再运行一次 curl -fsSL $SERVER/install/host.sh | sudo sh"
