#!/bin/sh
# 灵栖（linxiq）：把这台电脑上的 Agent 接入灵栖——为它们写好 linxiq 的 MCP 服务和 linxiq skill。
#
#   curl -fsSL __LINXIQ_SERVER__/install/agent.sh | sh
#
# 装了灵栖桌面客户端时，用它自带的 linxiq 命令；否则下载 Agent CLI 包（要 Node.js 22 或更新版本），
# 核对 SHA-256 后放到 ~/.linxiq/cli，并建 ~/.local/bin/linxiq。最后运行 `linxiq agent setup`：
# 只改 linxiq 自己的条目，改动前会备份 Agent 的配置文件。
set -eu
SERVER='__LINXIQ_SERVER__'
SHIM="$HOME/.local/bin/linxiq"
MARK='# linxiq shim'

say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

write_shim() { # <node> <linxiq.mjs>
  mkdir -p "$(dirname "$SHIM")"
  if [ -e "$SHIM" ] && ! grep -q "$MARK" "$SHIM" 2>/dev/null; then die "$SHIM 已经存在，不是灵栖的，没有覆盖"; fi
  printf '#!/bin/sh\n%s: the linxiq command, written by the linxiq installer\nexec %s %s "$@"\n' "$MARK" "$(quote "$1")" "$(quote "$2")" > "$SHIM.tmp"
  chmod 755 "$SHIM.tmp" && mv "$SHIM.tmp" "$SHIM"
}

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
  dest="$HOME/.linxiq/cli"
  rm -rf "$dest.new" && mkdir -p "$(dirname "$dest")" && cp -R "$(dirname "$runtime")" "$dest.new"
  rm -rf "$dest" && mv "$dest.new" "$dest"
  write_shim "$node" "$dest/linxiq.mjs"
  linxiq="$SHIM"
fi

"$linxiq" agent setup
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) say "提示：把 ~/.local/bin 加进 PATH，就能直接运行 linxiq。" ;; esac
say "完成。请在各个 Agent 里重新加载 MCP 服务（或重启它们），然后让它调用 link_devices。"
say "还没登录灵栖时，Agent 会提示你在灵栖里登录。"
