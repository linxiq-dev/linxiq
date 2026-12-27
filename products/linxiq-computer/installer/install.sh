#!/usr/bin/env sh
# Linxiq 1.0 Unified macOS / Linux Installer (headed or headless).
# Supports: --mode headed|headless --install-dir <dir> --data-dir <dir> --drive-dir <dir> --autostart true|false --scope user|machine
set -eu

MODE="headless"
SCOPE="user"
INSTALL_DIR=""
DATA_DIR=""
DRIVE_DIR=""
AUTOSTART="true"
SOURCE_DIR=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --mode=*) MODE="${1#*=}"; shift ;;
    --scope) SCOPE="$2"; shift 2 ;;
    --scope=*) SCOPE="${1#*=}"; shift ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --install-dir=*) INSTALL_DIR="${1#*=}"; shift ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --data-dir=*) DATA_DIR="${1#*=}"; shift ;;
    --drive-dir) DRIVE_DIR="$2"; shift 2 ;;
    --drive-dir=*) DRIVE_DIR="${1#*=}"; shift ;;
    --autostart) AUTOSTART="$2"; shift 2 ;;
    --autostart=*) AUTOSTART="${1#*=}"; shift ;;
    --source-dir) SOURCE_DIR="$2"; shift 2 ;;
    --source-dir=*) SOURCE_DIR="${1#*=}"; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$MODE" in
  headed|headless) ;;
  *) echo "Invalid --mode '$MODE' (expected headed or headless)" >&2; exit 2 ;;
esac

case "$(echo "$AUTOSTART" | tr '[:upper:]' '[:lower:]')" in
  false|0|off|no) ENABLE_AUTOSTART="false" ;;
  *) ENABLE_AUTOSTART="true" ;;
esac

OS="$(uname -s)"
if [ -z "$INSTALL_DIR" ]; then
  if [ "$OS" = "Darwin" ] && [ "$MODE" = "headed" ]; then
    INSTALL_DIR="/Applications/Linxiq.app/Contents/Resources"
  elif [ "$SCOPE" = "machine" ]; then
    INSTALL_DIR="/opt/linxiq"
  else
    INSTALL_DIR="${HOME}/.local/lib/linxiq"
  fi
fi

if [ -z "$DATA_DIR" ]; then
  DATA_DIR="${XDG_STATE_HOME:-${HOME}/.local/share}/linxiq"
fi

if [ -z "$DRIVE_DIR" ]; then
  DRIVE_DIR="${HOME}/LinxiqDrive"
fi

POINTER_MODE="$MODE"
if [ "$MODE" = "headed" ] && [ "$SCOPE" = "user" ]; then
  POINTER_MODE="user"
elif [ "$SCOPE" = "machine" ]; then
  POINTER_MODE="service"
fi

mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$DRIVE_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

if [ -n "$SOURCE_DIR" ] && [ -d "$SOURCE_DIR" ]; then
  cp -R "${SOURCE_DIR}/." "$INSTALL_DIR/"
fi

if [ "$SCOPE" = "machine" ]; then
  POINTER_FILE="/etc/linxiq/install.json"
else
  POINTER_FILE="${XDG_CONFIG_HOME:-${HOME}/.config}/linxiq/install.json"
fi
mkdir -p "$(dirname "$POINTER_FILE")"

POINTER_JSON=$(cat <<EOF
{
  "version": 1,
  "installDir": "${INSTALL_DIR}",
  "dataDir": "${DATA_DIR}",
  "driveDir": "${DRIVE_DIR}",
  "mode": "${POINTER_MODE}",
  "autostart": ${ENABLE_AUTOSTART}
}
EOF
)

printf '%s\n' "$POINTER_JSON" > "$POINTER_FILE"
printf '%s\n' "$POINTER_JSON" > "${INSTALL_DIR}/install.json"

# Configure Linux systemd user service when available
if [ "$OS" = "Linux" ] && command -v systemctl >/dev/null 2>&1; then
  if [ "$ENABLE_AUTOSTART" = "true" ]; then
    if [ "$SCOPE" = "machine" ]; then systemctl enable linxiq.service 2>/dev/null || true
    else systemctl --user enable linxiq.service 2>/dev/null || true; fi
  else
    if [ "$SCOPE" = "machine" ]; then systemctl disable linxiq.service 2>/dev/null || true
    else systemctl --user disable linxiq.service 2>/dev/null || true; fi
  fi
fi

echo "Linxiq 1.0 installed (${MODE} / ${POINTER_MODE})"
echo "  InstallDir : ${INSTALL_DIR}"
echo "  DataDir    : ${DATA_DIR}"
echo "  DriveDir   : ${DRIVE_DIR}"
echo "  Autostart  : ${ENABLE_AUTOSTART}"
echo "  Pointer    : ${POINTER_FILE}"
