#!/bin/sh
# 灵栖（linxiq）无头版：给没有桌面的 Linux 电脑用——服务器、WSL、云端电脑。用你自己的账号运行，开机自启，自动升级。
#
#   curl -fsSL __LINXIQ_SERVER__/install/host.sh | sh -s -- --code <加入码>
#       加入码在灵栖设备窗口的「添加电脑」里，十分钟内有效、用一次就作废；带上它就直接加入账号，不用再确认。
#   curl -fsSL __LINXIQ_SERVER__/install/host.sh | sh
#       不带加入码：显示确认码，在任意一台已登录的灵栖或浏览器里批准。再运行一次就是升级。
#   ... | sh -s -- --name <在灵栖里显示的名称>
#   ... | sh -s -- --share-with mine --access full   接入并申请本人设备与公司使用，首次扩大范围需邮件确认
#   ... | sh -s -- --uninstall [--purge]        停止并移除；加 --purge 连同这台电脑的登录一起删除
#
# 装到 ~/.linxiq/app（灵栖自带的 Node.js 和程序），登录和设置在 ~/.local/share/linxiq，命令是 linxiq。
# 有管理员权限时写一个系统服务（开机就起，用你的账号跑）；没有时写你自己的用户服务；连 systemd 都没有的沙箱里在后台常驻。
# 用 sudo 运行也行：照样装给原来登录的那个账号。直接用 root 登录的服务器，就用 root。
# 以前用专用账号 linxiq 装的（/opt/linxiq）：再运行一次就换成你的账号，名称、登录、发布的服务都带过来，原来的留一份备份。
set -eu
SERVER='__LINXIQ_SERVER__'
NODE_VERSION=22.23.5
UNIT=/etc/systemd/system/linxiq.service
OLD_PREFIX=/opt/linxiq OLD_STATE=/var/lib/linxiq OLD_ACCOUNT=linxiq
MARK='# linxiq shim'

say() { printf '%s\n' "$*"; }
die() { printf '灵栖：%s\n' "$*" >&2; exit 1; }

name='' code='' uninstall='' purge='' update='' agent_share='' agent_access='full'
while [ $# -gt 0 ]; do
  case "$1" in
    --code) [ $# -ge 2 ] || die '--code 后面要写加入码'; code=$2; shift 2 ;;
    --name) [ $# -ge 2 ] || die '--name 后面要写名称'; name=$2; shift 2 ;;
    --share-with) case ${2:-} in mine|devices|companies|off) agent_share=$2 ;; *) die '请选择 mine、devices、companies 或 off' ;; esac; shift 2 ;;
    --access) case ${2:-} in read|folder|full) agent_access=$2 ;; *) die '请选择 read、folder 或 full' ;; esac; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    --update) update=1; shift ;;
    *) die "不认识的参数：$1" ;;
  esac
done
[ "$(uname -s)" = Linux ] || die '这个脚本只用于 Linux。Mac 和 Windows 请到站点首页下载灵栖。'

# 装给谁：用 sudo 运行时是原来登录的那个人。
me=$(id -un) who=$(id -un)
if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then who=$SUDO_USER; fi
home=$(getent passwd "$who" 2>/dev/null | cut -d: -f6 || true)
[ -n "$home" ] || home=$HOME
APP="$home/.linxiq/app" STATE="$home/.local/share/linxiq" SHIM="$home/.local/bin/linxiq"
USER_UNIT="$home/.config/systemd/user/linxiq.service"
node="$APP/node/bin/node"

systemd=''
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemd=1; fi
root='' # 怎么得到管理员权限：no（没有）| self（就是 root）| sudo
as_root() { case "$root" in self) "$@" ;; sudo) sudo "$@" ;; *) return 1 ;; esac; }
# 以那个人的身份运行，文件也都是那个人的。
as_who() { if [ "$me" = "$who" ]; then HOME="$home" "$@"; else runuser -u "$who" -- env HOME="$home" "$@"; fi; }
linxiq() { as_who env LINXIQ_HOME="$STATE" "$node" "$APP/runtime/linxiq.mjs" "$@"; }
need_root() { # <做什么用>
  [ -z "$root" ] || { [ "$root" != no ]; return; }
  root=no
  if [ "$(id -u)" -eq 0 ]; then root=self
  elif command -v sudo >/dev/null 2>&1; then
    if sudo -n true 2>/dev/null; then root=sudo
    elif (: < /dev/tty) 2>/dev/null; then
      say "$1，需要一次管理员权限（输入这台电脑的密码；没有就按 Ctrl+D 跳过）："
      if sudo -v < /dev/tty; then root=sudo; fi
    fi
  fi
  [ "$root" != no ]
}
old_install() { [ -f "$UNIT" ] && grep -q "^User=$OLD_ACCOUNT\$" "$UNIT"; }

if [ -n "$uninstall" ]; then
  if [ -f "$UNIT" ]; then
    need_root '停止并移除系统服务' || die '移除系统服务要管理员权限，请用 sudo 再运行一次。'
    as_root systemctl disable --now linxiq-update.timer >/dev/null 2>&1 || true
    as_root systemctl disable --now linxiq >/dev/null 2>&1 || true
    as_root rm -f "$UNIT" /etc/systemd/system/linxiq-update.service /etc/systemd/system/linxiq-update.timer /usr/local/bin/linxiq-host
    if [ -L /usr/local/bin/linxiq ]; then as_root rm -f /usr/local/bin/linxiq; fi
    as_root systemctl daemon-reload
    as_root rm -rf "$OLD_PREFIX"
    if [ -n "$purge" ]; then as_root rm -rf "$OLD_STATE"; as_root userdel "$OLD_ACCOUNT" >/dev/null 2>&1 || true; fi
  fi
  if [ -f "$USER_UNIT" ]; then as_who systemctl --user disable --now linxiq >/dev/null 2>&1 || true; as_who rm -f "$USER_UNIT"; fi
  if [ -x "$node" ] && [ -f "$APP/runtime/linxiq.mjs" ]; then
    if [ -n "$purge" ]; then linxiq logout >/dev/null 2>&1 || true; fi
    linxiq control quit >/dev/null 2>&1 || true
  fi
  if grep -q "$MARK" "$SHIM" 2>/dev/null; then as_who rm -f "$SHIM"; fi
  as_who rm -rf "$APP"
  if [ -n "$purge" ]; then as_who rm -rf "$STATE"; say '已移除灵栖和这台电脑的登录。请在灵栖「设备与客户端」里删除这台设备。'
  else say "已移除灵栖。登录还在 $STATE（重新安装会沿用；加 --purge 一并删除）。"; fi
  exit 0
fi

case "$(uname -m)" in
  x86_64|amd64) arch=x64; node_sum=c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1 ;;
  aarch64|arm64) arch=arm64; node_sum=8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3 ;;
  *) die "暂不支持这种处理器：$(uname -m)（支持 x86_64 和 ARM64）" ;;
esac
if ls /lib/ld-musl-* >/dev/null 2>&1 && ! ls /lib64/ld-linux-* /lib/ld-linux-* >/dev/null 2>&1; then die '暂不支持 Alpine 这类用 musl 的系统，请换 Debian、Ubuntu 等。'; fi
for tool in curl tar sha256sum; do command -v "$tool" >/dev/null 2>&1 || die "缺少命令 $tool，请先安装后再运行。"; done

# 程序来自哪里：这个站点发布的包，按站点给的 SHA-256 核对。
ask_site() { # <node>：地址、SHA-256、版本
  "$1" -e '
  const [server] = process.argv.slice(1)
  fetch(new URL("/api/v1/site", server)).then(r => r.json()).then(site => {
    const file = (site.downloads?.agent ?? []).find(item => /\.tar\.gz$/.test(item.file))
    if (!file) process.exit(3)
    console.log([new URL(file.mirror ?? file.url, server).href, file.sha256, file.version].join(" "))
  }).catch(error => { console.error(error.message); process.exit(2) })' "$SERVER"
}
fetch_runtime() { # <放到哪个文件夹>：里面的 linxiq.mjs 所在的文件夹写进 $runtime
  say "下载灵栖 $version…"
  curl -fsSL --retry 2 "$url" -o "$1/linxiq.tar.gz"
  [ "$(sha256sum "$1/linxiq.tar.gz" | cut -d' ' -f1)" = "$sum" ] || die '下载的灵栖校验不符，已停止。'
  mkdir -p "$1/x" && tar -xzf "$1/linxiq.tar.gz" -C "$1/x"
  runtime=$(find "$1/x" -name linxiq.mjs -type f | head -n 1)
  [ -n "$runtime" ] || die '下载的包里没有 linxiq.mjs'
  runtime=$(dirname "$runtime")
}
# 不用 /tmp：有的服务器不许在那里运行程序。
if [ -n "$update" ]; then work=$(mktemp -d "$OLD_PREFIX/.work.XXXXXX" 2>/dev/null) || exit 0
else as_who mkdir -p "$home/.linxiq"; work=$(as_who mktemp -d "$home/.linxiq/.work.XXXXXX"); fi
trap 'rm -rf "$work"' EXIT

# --update 只来自旧装法的定时器（root 运行）：照原来的样子升级，不换账号，那要本人自己运行一次。新装法由灵栖自己升级。
if [ -n "$update" ]; then
  old_install && [ -f "$OLD_PREFIX/runtime/linxiq.mjs" ] && [ "$(id -u)" -eq 0 ] || exit 0
  info=$(ask_site "$OLD_PREFIX/node/bin/node") || die "这个站点还没有发布灵栖（$SERVER）。"
  # shellcheck disable=SC2086 # three words: address, SHA-256, version
  set -- $info
  url=$1 sum=$2 version=$3
  [ "$(cat "$OLD_PREFIX/runtime/.version" 2>/dev/null || true)" != "$version" ] || exit 0
  busy=$(runuser -u "$OLD_ACCOUNT" -- env LINXIQ_HOME="$OLD_STATE" HOME="$OLD_STATE" "$OLD_PREFIX/node/bin/node" "$OLD_PREFIX/runtime/linxiq.mjs" control status 2>/dev/null \
    | "$OLD_PREFIX/node/bin/node" -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{try{const s=JSON.parse(t);console.log(s.active||s.taskCount>0||s.terminals>0||s.desktop?.agentActive||s.screen?.holder==="human"||(s.views??[]).length>0?"yes":"no")}catch{console.log("no")}})' || echo no)
  [ "$busy" != yes ] || { say "有人正在用这台电脑，$version 下次再装。"; exit 0; }
  fetch_runtime "$work"
  systemctl stop linxiq
  rm -rf "$OLD_PREFIX/runtime.new" && cp -R "$runtime" "$OLD_PREFIX/runtime.new" && chmod -R a+rX "$OLD_PREFIX/runtime.new"
  rm -rf "$OLD_PREFIX/runtime" && mv "$OLD_PREFIX/runtime.new" "$OLD_PREFIX/runtime"
  printf '%s\n' "$version" > "$OLD_PREFIX/runtime/.version"
  systemctl start linxiq
  say "已升级到灵栖 $version。"
  exit 0
fi

# 1. Node.js（灵栖自己的一份，不动系统里的）：官方站点，连不上时用国内镜像；都按写在这里的 SHA-256 核对。
as_who mkdir -p "$APP" "$STATE" "$(dirname "$SHIM")"
as_who chmod 700 "$STATE"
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
  mkdir -p "$work/node" && tar -xzf "$work/node.tar.gz" -C "$work/node" --strip-components=1
  fresh_node=1
fi
[ -n "${fresh_node:-}" ] && with="$work/node/bin/node" || with="$node"
info=$(ask_site "$with") || die "这个站点还没有发布灵栖（$SERVER）。"
# shellcheck disable=SC2086 # three words: address, SHA-256, version
set -- $info
url=$1 sum=$2 version=$3
fetch_runtime "$work"
[ "$me" = "$who" ] || chown -R "$who:" "$work"
chmod 755 "$work"

# 2. 怎么常驻，以及原来是不是用专用账号装的。
how=process
if [ -n "$systemd" ]; then
  if need_root '把灵栖设成开机自启'; then how=system; else how=user; fi
fi
backup=''
if old_install; then
  [ "$how" = system ] || die '这台电脑上的灵栖是以前用管理员权限装的，换成你的账号也要一次管理员权限，请重新运行并输入密码。'
  [ "$who" != "$OLD_ACCOUNT" ] || die '请用你平时登录的账号运行。'
  say "这台电脑上的灵栖原来用专用账号 $OLD_ACCOUNT 运行，现在换成用 $who 运行。名称、登录和发布的服务都带过来。"
  as_root systemctl disable --now linxiq-update.timer >/dev/null 2>&1 || true
  as_root systemctl stop linxiq || true
  backup="/var/lib/linxiq-backup-$(date +%Y%m%d-%H%M%S)"
  as_root mkdir -p "$backup" && as_root chmod 700 "$backup"
  as_root cp -a "$OLD_STATE/." "$backup/" && as_root cp -p "$UNIT" "$backup/linxiq.service"
  if [ ! -f "$STATE/settings.json" ]; then
    as_root cp -a "$OLD_STATE/." "$STATE/"
    as_root chown -R "$who:" "$STATE"
    as_root chmod 700 "$STATE"
  fi
fi
back() { # 新的没起来：原来的照旧。
  [ -n "$backup" ] || return 0
  as_root cp -p "$backup/linxiq.service" "$UNIT" && as_root systemctl daemon-reload && as_root systemctl restart linxiq && as_root systemctl enable --now linxiq-update.timer >/dev/null 2>&1 || true
  say '已换回原来的装法，照旧在运行。'
}

# 3. 程序和 linxiq 命令。
running() { linxiq control status >/dev/null 2>&1; }
if [ "$how" = system ]; then as_root systemctl stop linxiq >/dev/null 2>&1 || true
elif [ "$how" = user ]; then as_who systemctl --user stop linxiq >/dev/null 2>&1 || true
elif [ -f "$APP/runtime/linxiq.mjs" ] && running; then linxiq control quit >/dev/null 2>&1 || true; sleep 2; fi
if [ -n "${fresh_node:-}" ]; then as_who rm -rf "$APP/node.new" && as_who cp -R "$work/node" "$APP/node.new" && as_who rm -rf "$APP/node" && as_who mv "$APP/node.new" "$APP/node"; fi
as_who rm -rf "$APP/runtime.new" && as_who cp -R "$runtime" "$APP/runtime.new" && as_who rm -rf "$APP/runtime" && as_who mv "$APP/runtime.new" "$APP/runtime"
if [ ! -e "$SHIM" ] || grep -q "$MARK" "$SHIM" 2>/dev/null; then
  printf '#!/bin/sh\n%s: the linxiq command, written by the linxiq installer\nexec "%s" "%s" "$@"\n' "$MARK" "$node" "$APP/runtime/linxiq.mjs" > "$work/shim"
  chmod 755 "$work/shim" && as_who cp "$work/shim" "$SHIM"
  if [ "$how" = system ] && { [ ! -e /usr/local/bin/linxiq ] || [ -L /usr/local/bin/linxiq ]; }; then as_root ln -sfn "$SHIM" /usr/local/bin/linxiq; fi
fi

# 4. 加入账号。
signed_in() { as_who "$node" -e 'try { process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).server ? 0 : 1) } catch { process.exit(1) }' "$STATE/settings.json"; }
if ! signed_in; then
  set -- --server "$SERVER"
  [ -z "$name" ] || set -- "$@" --name "$name"
  if [ -n "$code" ]; then set -- --code "$code" "$@"
  else say ''; say '把这台电脑加入你的灵栖账号：'; set -- --auth url "$@"; fi
  linxiq login "$@" < /dev/null || true
  if ! signed_in; then
    back
    if [ -n "$code" ]; then die '没有加入账号：加入码十分钟内有效，只能用一次。在灵栖设备窗口的「添加电脑」里重新复制一条命令再运行。'; fi
    die '没有加入账号（确认码十分钟内有效）。重新运行这条命令即可再试。'
  fi
elif [ -n "$code" ]; then say '这台电脑已经在账号里了，加入码没有用到。'; fi

# 5. 常驻。
unit() { # <User= 那一行> <WantedBy>
  cat <<EOF
[Unit]
Description=linxiq
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
$1
Environment=LINXIQ_HOME=$STATE
Environment=HOME=$home
WorkingDirectory=$home
ExecStart=$node $APP/runtime/linxiq.mjs start
Restart=on-failure
RestartSec=3
RestartPreventExitStatus=73

[Install]
WantedBy=$2
EOF
}
if [ "$how" = system ]; then
  unit "User=$who" multi-user.target > "$work/unit"
  as_root cp "$work/unit" "$UNIT" && as_root chmod 644 "$UNIT"
  as_root systemctl daemon-reload && as_root systemctl enable linxiq >/dev/null 2>&1
  as_root systemctl restart linxiq || true
elif [ "$how" = user ]; then
  as_who mkdir -p "$(dirname "$USER_UNIT")"
  unit '' default.target | grep -v '^$' > "$work/unit" && chmod 644 "$work/unit" && as_who cp "$work/unit" "$USER_UNIT"
  as_who systemctl --user daemon-reload && as_who systemctl --user enable linxiq >/dev/null 2>&1
  as_who systemctl --user restart linxiq || true
  as_who loginctl enable-linger "$who" >/dev/null 2>&1 || true
else
  # 在这个脚本结束后接着跑，和打开它的终端无关。
  as_who env LINXIQ_HOME="$STATE" sh -c 'if command -v setsid >/dev/null 2>&1; then setsid "$@" < /dev/null > /dev/null 2>&1 & else nohup "$@" < /dev/null > /dev/null 2>&1 & fi' sh "$node" "$APP/runtime/linxiq.mjs" daemon
fi
up=''
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do sleep 1; if running; then up=1; break; fi; done
if [ -z "$up" ]; then back; die "灵栖没能启动。日志：$([ "$how" = system ] && echo 'journalctl -u linxiq' || echo "$STATE/logs")"; fi

# 换账号成功：旧的程序收掉，登录和设置的备份留着。
if [ -n "$backup" ]; then
  as_root rm -rf "$OLD_PREFIX" /etc/systemd/system/linxiq-update.service /etc/systemd/system/linxiq-update.timer
  # 旧的管理命令照样能用：它习惯加 sudo 运行，那时也要回到这个账号，不然找的是 root 的灵栖。
  cat > "$work/host" <<EOF
#!/bin/sh
[ "\$(id -un)" = "$who" ] || exec sudo -u "$who" -H "$SHIM" "\$@"
exec "$SHIM" "\$@"
EOF
  chmod 755 "$work/host" && as_root cp "$work/host" /usr/local/bin/linxiq-host
  as_root systemctl daemon-reload
fi

# 6. 只有明确指定时，才提交本机的默认使用范围。
if [ -n "$agent_share" ]; then
  if [ "$agent_share" != off ]; then linxiq agent setup </dev/null; fi
  linxiq agent policy --share-with "$agent_share" --access "$agent_access" </dev/null
elif as_who "$node" -e 'try { process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).access?.control ? 0 : 1) } catch { process.exit(1) }' "$STATE/settings.json"; then
  linxiq agent setup < /dev/null || true
fi

say ''
say "完成：灵栖 $version 正在用 $who 的账号运行。"
case "$how" in
  system) say '开机自动启动，有新版本会自己升级。' ;;
  user) say '登录后自动启动，有新版本会自己升级。' ;;
  *) say '这台电脑没有 systemd：灵栖在后台运行，电脑重启后再运行一次这条命令（或 linxiq daemon）。' ;;
esac
[ -z "$backup" ] || say "原来的登录和设置备份在 $backup，用几天没问题就可以删掉。"
case ":$PATH:" in *":$home/.local/bin:"*) ;; *) [ -L /usr/local/bin/linxiq ] || say "管理命令：$SHIM（把 ~/.local/bin 加进 PATH 就能直接用 linxiq）" ;; esac
