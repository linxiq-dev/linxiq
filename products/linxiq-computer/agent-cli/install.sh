#!/bin/sh
# 灵栖（linxiq）1.0 统一安装脚本（兼容有界面与无界面服务器，支持自定义设备名、目录与开机自启开关）：
#
#   curl -fsSL __LINXIQ_SERVER__/install.sh | sh -s -- [--name <设备短名>] [--install-dir <DIR>] [--data-dir <DIR>] [--drive-dir <DIR>] [--autostart on|off]
#
# 提示：建议通过 --name 指定易分辨的短名（最多 7 个汉字或 16 个英文/数字字符，不含 /）；Agent 安装时请按自身身份定位或本机用途命名。
# 装了灵栖桌面客户端时，用它自带的 linxiq 命令；否则下载 Agent CLI 包（要 Node.js 24 LTS 或 22+），
# 核对 SHA-256 后放到自定义或默认安装目录，写入 ~/.config/linxiq/install.json，并建 ~/.local/bin/linxiq。
set -eu
SERVER='__LINXIQ_SERVER__'
SHIM="$HOME/.local/bin/linxiq"
MARK='# linxiq shim'
INSTALL_DIR=''
DATA_DIR=''
DRIVE_DIR=''
AUTOSTART='on'
CODE=''
NAME=''

say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
need_value() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 后面要写值"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --install-dir) need_value "$@"; INSTALL_DIR="$2"; shift 2 ;;
    --install-dir=*) INSTALL_DIR="${1#*=}"; shift ;;
    --data-dir) need_value "$@"; DATA_DIR="$2"; shift 2 ;;
    --data-dir=*) DATA_DIR="${1#*=}"; shift ;;
    --drive-dir) need_value "$@"; DRIVE_DIR="$2"; shift 2 ;;
    --drive-dir=*) DRIVE_DIR="${1#*=}"; shift ;;
    --autostart) need_value "$@"; AUTOSTART="$2"; shift 2 ;;
    --autostart=*) AUTOSTART="${1#*=}"; shift ;;
    --code) need_value "$@"; CODE="$2"; shift 2 ;;
    --code=*) CODE="${1#*=}"; shift ;;
    --name) need_value "$@"; NAME="$2"; shift 2 ;;
    --name=*) NAME="${1#*=}"; shift ;;
    --upgrade-only) break ;;
    *) die "不认识的参数：$1" ;;
  esac
done
case "$(printf '%s' "$AUTOSTART" | tr '[:upper:]' '[:lower:]')" in
  on|true|1) AUTOSTART='on' ;;
  off|false|0) AUTOSTART='off' ;;
  *) die "--autostart 只接受 on 或 off" ;;
esac

write_shim() { # <node> <linxiq.mjs>
  mkdir -p "$(dirname "$SHIM")"
  if [ -e "$SHIM" ] && ! grep -q "$MARK" "$SHIM" 2>/dev/null; then die "$SHIM 已经存在，不是灵栖的，没有覆盖"; fi
  printf '#!/bin/sh\n%s: the linxiq command, written by the linxiq installer\nexec %s %s "$@"\n' "$MARK" "$(quote "$1")" "$(quote "$2")" > "$SHIM.tmp"
  chmod 755 "$SHIM.tmp" && mv "$SHIM.tmp" "$SHIM"
}

# A restored Linux VM can still have a perfectly good launcher pointing to an
# older runtime. Only replace the runtime it actually launches. Never re-enrol.
if [ "${1:-}" = --upgrade-only ]; then
  [ "$(uname -s)" = Linux ] || die '仅适用于 Linux 云主机。'
  [ -f "$SHIM" ] && grep -q "$MARK" "$SHIM" || die '没有找到用户安装的灵栖启动器，未修改。'
  dest=''
  for candidate in "$HOME/.linxiq/cli" "$HOME/.linxiq/app/runtime"; do
    if grep -Fq "$candidate/linxiq.mjs" "$SHIM"; then dest=$candidate; fi
  done
  [ -n "$dest" ] && [ -f "$dest/linxiq.mjs" ] && [ ! -L "$dest" ] || die '启动器指向其他位置，未修改。'
  [ ! -e "$dest/settings.json" ] && [ ! -e "$dest/remote" ] || die '运行目录中有登录数据，已停止更新。'
  case "${LINXIQ_HOME:-}" in "$dest"|"$dest"/*) die '数据目录在运行程序目录内，未修改。' ;; esac
  node="$HOME/.linxiq/app/node/bin/node"
  [ -x "$node" ] || node=$(command -v node || true)
  [ -n "$node" ] || die '找不到 Node.js，原安装不变。'
  work=$(mktemp -d "$(dirname "$dest")/.upgrade-XXXXXX")
  trap 'if [ -d "$work/old" ] && [ ! -e "$dest" ]; then mv "$work/old" "$dest" || exit 1; fi; if [ ! -e "$work/old" ]; then rm -rf "$work"; fi' EXIT
  fetch_release() { curl -qfsS --retry 2 --connect-timeout 15 --max-time 150 --max-filesize 104857600 "$1" -o "$2"; }
  fetch_release "$SERVER/api/v1/site" "$work/site"
  file=$("$node" -e '
    const site = JSON.parse(require("node:fs").readFileSync(process.argv[1]))
    const file = site.downloads?.agent?.find(item => /^linxiq-agent-[a-zA-Z0-9.-]+\.tar\.gz$/.test(item.file))
    if (!file || !/^[a-zA-Z0-9.-]+$/.test(file.version) || file.file !== "linxiq-agent-"+file.version+".tar.gz") process.exit(2)
    console.log(file.version)
  ' "$work/site") || die '未取得 Linux 版本清单，原安装不变。'
  base="$SERVER/api/v1/resources/linxiq-agent/$file"
  archive="linxiq-agent-$file.tar.gz"
  for name in SHA256SUMS SHA256SUMS.sig "$archive"; do fetch_release "$base/$name" "$work/$name"; done
  "$node" -e '
    const fs=require("node:fs"), c=require("node:crypto")
    const keys=__LINXIQ_RELEASE_KEYS__
    const [dir,name]=process.argv.slice(1)
    const read=p=>fs.readFileSync(dir+"/"+p)
    const bytes=read("SHA256SUMS"), signature=JSON.parse(read("SHA256SUMS.sig"))
    const key=keys.find(k=>k.id===signature.key)
    if (!key || !c.verify(null,bytes,c.createPublicKey({key:Buffer.from(key.spki,"base64"),format:"der",type:"spki"}),Buffer.from(signature.ed25519,"base64"))) process.exit(2)
    const sha=c.createHash("sha256").update(read(name)).digest("hex")
    if (!bytes.toString().split("\n").some(l=>{const [sum,file]=l.trim().split(/\s+\*?/);return sha===sum && file===name})) process.exit(3)
    if (!JSON.parse(read("site")).downloads.agent.some(o=>o.file===name && o.sha256===sha)) process.exit(4)
  ' "$work" "$archive" || die '签名或文件校验失败，原安装不变。'
  tar -xmzf "$work/$archive" -C "$work" || die '解包失败，原安装不变。'
  [ -f "$work/linxiq-agent/linxiq.mjs" ] || die '安装包不完整，原安装不变。'
  "$node" --check "$work/linxiq-agent/linxiq.mjs"
  if cmp -s "$work/linxiq-agent/linxiq.mjs" "$dest/linxiq.mjs"; then
    say "已是 $file。未更改登录或设置。"; exit 0
  fi
  mv "$dest" "$work/old"
  mv "$work/linxiq-agent" "$dest"
  say "已验签并更新到 $file。请重启原灵栖服务和 MCP。旧程序保留在 $work/old，登录和设置未改动。"
  exit 0
fi

linxiq=''
# 1. 灵栖桌面客户端自带的命令（运行中的灵栖会维护 ~/.local/bin/linxiq）。
if [ -x "$SHIM" ] && grep -q "$MARK" "$SHIM" 2>/dev/null; then
  linxiq="$SHIM"
else
  for app in /Applications/linxiq.app "$HOME/Applications/linxiq.app"; do
    if [ -x "$app/Contents/Resources/node/bin/node" ] && [ -f "$app/Contents/Resources/linxiq.mjs" ] && [ -d "$app/Contents/Resources/skills" ]; then
      write_shim "$app/Contents/Resources/node/bin/node" "$app/Contents/Resources/linxiq.mjs"
      linxiq="$SHIM"
      break
    fi
  done
fi

# 2. 没有客户端：下载 Agent CLI 包。
if [ -z "$linxiq" ]; then
  node=$(command -v node || true)
  [ -n "$node" ] || die "没有找到灵栖桌面客户端，也没有 Node.js。请先安装灵栖（$SERVER），或安装 Node.js 22 或更新版本后再运行。"
  major=$("$node" -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge 22 ] || die "Node.js 版本太旧（$("$node" -v)），需要 22 或更新版本。"
  info=$("$node" -e '
    const [server] = process.argv.slice(1)
    fetch(new URL("/api/v1/site", server)).then(r => r.json()).then(site => {
      const file = (site.downloads?.agent ?? []).find(item => /\.tar\.gz$/.test(item.file))
      if (!file) process.exit(3)
      console.log([new URL(file.mirror ?? file.url, server).href, file.sha256, file.version].join(" "))
    }).catch(error => { console.error(error.message); process.exit(2) })' "$SERVER") || die "这个站点还没有发布 Agent 包（$SERVER），请先安装灵栖桌面客户端。"
  set -- $info
  url=$1 sum=$2 version=$3
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  say "下载灵栖 Agent CLI $version…"
  curl -fsSL "$url" -o "$work/agent.tar.gz"
  got=$("$node" -e 'const c=require("node:crypto"),f=require("node:fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$work/agent.tar.gz")
  [ "$got" = "$sum" ] || die "下载的文件 SHA-256 不符，已停止。"
  mkdir -p "$work/x" && tar -xzf "$work/agent.tar.gz" -C "$work/x"
  runtime=$(find "$work/x" -name linxiq.mjs -type f | head -n 1)
  [ -n "$runtime" ] || die "Agent 包里没有 linxiq.mjs"
  dest="${INSTALL_DIR:-$HOME/.linxiq/cli}"
  rm -rf "$dest.new" && mkdir -p "$(dirname "$dest")" && cp -R "$(dirname "$runtime")" "$dest.new"
  rm -rf "$dest" && mv "$dest.new" "$dest"
  # 写入 1.0 轻量安装指针（~/.config/linxiq/install.json）
  if [ -n "$INSTALL_DIR" ] || [ -n "$DATA_DIR" ] || [ -n "$DRIVE_DIR" ]; then
    cfg_dir="${XDG_CONFIG_HOME:-$HOME/.config}/linxiq"
    mkdir -p "$cfg_dir"
    "$node" -e '
      const fs = require("node:fs"), path = require("node:path")
      const [file, installDir, dataDir, driveDir] = process.argv.slice(1)
      const ptr = {
        installDir: installDir || undefined,
        dataDir: dataDir || undefined,
        driveDir: driveDir || undefined,
        mode: "user",
        updatedAt: new Date().toISOString(),
      }
      fs.writeFileSync(file, JSON.stringify(ptr, null, 2) + "\n", { mode: 0o600 })
    ' "$cfg_dir/install.json" "$dest" "$DATA_DIR" "$DRIVE_DIR"
  fi
  write_shim "$node" "$dest/linxiq.mjs"
  linxiq="$SHIM"
fi

# 3. 加入账号。已登录的机器重装时保留原身份，加入码不会再次使用。
if "$linxiq" status 2>/dev/null | grep -q '"device": {'; then
  [ -z "$CODE" ] || say '这台电脑已经登录，加入码没有用到。'
else
  set -- login --server "$SERVER"
  if [ -n "$CODE" ]; then set -- "$@" --code "$CODE"; else set -- "$@" --auth url; fi
  if [ -n "$NAME" ]; then set -- "$@" --name "$NAME"; fi
  "$linxiq" "$@" </dev/null
fi

# 4. 同一套常驻逻辑：有用户 systemd 就安装并启动单元，否则在当前安装结束后后台运行。
STATE_DIR="${DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/share}/linxiq}"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true
started=''
if [ "$AUTOSTART" = 'on' ] && [ "$(uname -s)" = 'Linux' ] && command -v systemctl >/dev/null 2>&1; then
  unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$unit_dir"
  "$linxiq" systemd-unit > "$unit_dir/linxiq.service.tmp"
  chmod 644 "$unit_dir/linxiq.service.tmp"
  mv "$unit_dir/linxiq.service.tmp" "$unit_dir/linxiq.service"
  if systemctl --user daemon-reload && systemctl --user enable --now linxiq.service; then
    started=systemd
    loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
  else
    say '用户 systemd 暂时不可用，先让灵栖在后台运行；下次登录后可再运行这条安装命令。'
  fi
elif [ "$AUTOSTART" = 'off' ] && [ "$(uname -s)" = 'Linux' ] && command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable linxiq.service >/dev/null 2>&1 || true
fi
if [ "$started" != systemd ] && ! "$linxiq" control status >/dev/null 2>&1; then
  mkdir -p "$STATE_DIR/logs"
  nohup "$linxiq" daemon </dev/null >>"$STATE_DIR/logs/daemon.log" 2>&1 &
fi

"$linxiq" agent setup
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) say "提示：把 ~/.local/bin 加进 PATH，就能直接运行 linxiq。" ;; esac
say "完成。请在各个 Agent 里重新加载 MCP 服务（或重启它们），然后让它调用 link_devices。"
say "提示：随时可用 linxiq rename <新名称> 修改设备名（≤7 汉字 / 16 英文）；无 systemd 云环境可用 linxiq ensure-running 保活。"
