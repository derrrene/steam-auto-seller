#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="derrrene/steam-auto-seller"
INSTALL_DIR="${INSTALL_DIR:-$HOME/Steam-Auto-Seller}"
BACKUP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/steam-auto-seller-backup"
NO_LAUNCH=0

for arg in "$@"; do
  case "$arg" in
    --no-launch) NO_LAUNCH=1 ;;
  esac
done

echo "===================================================="
echo "   Steam Community Market Auto-Seller (Linux)       "
echo "===================================================="

# 0. Detect Linux distro, OS version, GUI, and Task Scheduler backend
OS_PRETTY="Linux"
OS_ID="linux"
OS_VERSION_ID=""
IS_WSL=0
HAS_GUI=0
SCHEDULER_LABEL="in-app only"

if [[ -f /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_PRETTY="${PRETTY_NAME:-${NAME:-Linux}}"
  OS_ID="${ID:-linux}"
  OS_VERSION_ID="${VERSION_ID:-}"
fi

if grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null || [[ -n "${WSL_DISTRO_NAME:-}" ]]; then
  IS_WSL=1
fi

if [[ -n "${DISPLAY:-}" || -n "${WAYLAND_DISPLAY:-}" || -n "${XDG_CURRENT_DESKTOP:-}" ]]; then
  HAS_GUI=1
fi

if [[ -d /run/systemd/system ]] && systemctl --user show-environment >/dev/null 2>&1; then
  SCHEDULER_LABEL="systemd --user timers"
elif command -v crontab >/dev/null 2>&1; then
  SCHEDULER_LABEL="cron (crontab)"
fi

echo "Detected OS : $OS_PRETTY ($(uname -m))$([[ $IS_WSL -eq 1 ]] && echo ' [WSL]')"
echo "Scheduler   : $SCHEDULER_LABEL"
echo "Environment : $([[ $HAS_GUI -eq 1 ]] && echo 'Desktop GUI' || echo 'Headless / Terminal')"

# 1. Use current folder if already inside the repo, otherwise download to $INSTALL_DIR
TARGET_DIR=""
if [[ -f "./package.json" ]] && grep -q '"name"[[:space:]]*:[[:space:]]*"steam-auto-seller"' ./package.json; then
  TARGET_DIR="$(pwd)"
  echo "==> Using local folder: $TARGET_DIR"
else
  TARGET_DIR="$INSTALL_DIR"
  echo "==> Installing to: $TARGET_DIR"
  if command -v git >/dev/null 2>&1; then
    if [[ -d "$TARGET_DIR/.git" ]]; then
      echo "Updating existing repo..."
      git -C "$TARGET_DIR" pull --ff-only
    else
      mkdir -p "$(dirname "$TARGET_DIR")"
      git clone "https://github.com/$REPO_SLUG.git" "$TARGET_DIR"
    fi
  else
    TMP_TAR="$(mktemp /tmp/steam-auto-seller.XXXXXX.tar.gz)"
    TMP_DIR="$(mktemp -d /tmp/steam-auto-seller-extract.XXXXXX)"
    trap 'rm -rf "$TMP_TAR" "$TMP_DIR"' EXIT
    echo "Downloading archive from GitHub..."
    curl -fsSL "https://github.com/$REPO_SLUG/archive/refs/heads/main.tar.gz" -o "$TMP_TAR"
    tar -xzf "$TMP_TAR" -C "$TMP_DIR"
    INNER_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    mkdir -p "$TARGET_DIR"
    cp -a "$INNER_DIR"/. "$TARGET_DIR"/

    # Record installed commit SHA so the in-app updater works on non-Git archive installs too
    LATEST_SHA="$(curl -fsSL -H 'User-Agent: steam-auto-seller' "https://api.github.com/repos/$REPO_SLUG/commits/main" 2>/dev/null | sed -n 's/.*"sha"[[:space:]]*:[[:space:]]*"\([a-f0-9]\{7\}\).*/\1/p' | head -n 1 || true)"
    if [[ -n "$LATEST_SHA" ]]; then
      mkdir -p "$TARGET_DIR/data"
      chmod 700 "$TARGET_DIR/data"
      printf '%s' "$LATEST_SHA" > "$TARGET_DIR/data/.installed-commit"
    fi
  fi
fi

# 1b. Auto-restore backed-up settings & encrypted accounts from a prior uninstall
if [[ -d "$BACKUP_DIR" ]]; then
  RESTORED=0
  mkdir -p "$TARGET_DIR/data"
  chmod 700 "$TARGET_DIR/data"
  for fname in config.json secrets.json .key history.json; do
    if [[ -f "$BACKUP_DIR/$fname" && ! -f "$TARGET_DIR/data/$fname" ]]; then
      cp -f "$BACKUP_DIR/$fname" "$TARGET_DIR/data/$fname"
      chmod 600 "$TARGET_DIR/data/$fname"
      RESTORED=$((RESTORED + 1))
    fi
  done
  if [[ "$RESTORED" -gt 0 ]]; then
    rm -rf "$BACKUP_DIR"
    echo "==> Restored $RESTORED saved settings/account file(s) from previous uninstall backup."
  fi
fi

# 2. Check Node.js (>= 18) using the package manager for the detected Linux distro
echo "==> Checking for Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found for $OS_PRETTY ($OS_ID)."
  SUDO=""
  if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi
  if [[ "$OS_ID" == "alpine" ]] && command -v apk >/dev/null 2>&1; then
    echo "Installing Node.js via apk..."
    $SUDO apk add --no-cache nodejs npm
  elif command -v apt-get >/dev/null 2>&1; then
    echo "Installing Node.js via apt-get..."
    $SUDO apt-get update && $SUDO apt-get install -y nodejs npm
  elif command -v dnf >/dev/null 2>&1; then
    echo "Installing Node.js via dnf..."
    $SUDO dnf install -y nodejs npm
  elif command -v yum >/dev/null 2>&1; then
    echo "Installing Node.js via yum..."
    $SUDO yum install -y nodejs npm
  elif command -v pacman >/dev/null 2>&1; then
    echo "Installing Node.js via pacman..."
    $SUDO pacman -Sy --noconfirm nodejs npm
  elif command -v zypper >/dev/null 2>&1; then
    echo "Installing Node.js via zypper..."
    $SUDO zypper --non-interactive install nodejs npm
  else
    echo "ERROR: Please install Node.js 18+ (https://nodejs.org/) and re-run this installer." >&2
    exit 1
  fi
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 18 ]]; then
  echo "ERROR: Node.js 18+ is required (found $(node -v) on $OS_PRETTY)." >&2
  echo "On older/legacy Linux distros, install Node.js 20 LTS via nvm: https://github.com/nvm-sh/nvm" >&2
  exit 1
fi
echo "Found Node.js $(node -v)"

# 3. Install npm dependencies
echo "==> Installing npm dependencies..."
cd "$TARGET_DIR"
npm install --no-audit --no-fund
chmod +x "$TARGET_DIR/start.sh" "$TARGET_DIR/install.sh" "$TARGET_DIR/uninstall.sh" 2>/dev/null || true

# 4. Install icon and .desktop launchers (skipped automatically on headless Linux servers)
if [[ "$HAS_GUI" -eq 1 || -d "${XDG_DATA_HOME:-$HOME/.local/share}/applications" ]]; then
  echo "==> Creating application menu & desktop icons..."
  ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/256x256/apps"
  APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$ICON_DIR" "$APP_DIR"

  if [[ -f "$TARGET_DIR/public/favicon.png" ]]; then
    cp -f "$TARGET_DIR/public/favicon.png" "$ICON_DIR/steam-auto-seller.png"
  fi

  DESKTOP_ENTRY="[Desktop Entry]
Type=Application
Name=Steam Auto-Seller
Comment=Local Steam Community Market Auto-Seller & Inventory Viewer
Exec=$TARGET_DIR/start.sh
Path=$TARGET_DIR
Icon=steam-auto-seller
Terminal=false
Categories=Utility;Game;
"

  printf '%s' "$DESKTOP_ENTRY" > "$APP_DIR/steam-auto-seller.desktop"
  chmod +x "$APP_DIR/steam-auto-seller.desktop"

  if [[ -d "$HOME/Desktop" ]]; then
    printf '%s' "$DESKTOP_ENTRY" > "$HOME/Desktop/steam-auto-seller.desktop"
    chmod +x "$HOME/Desktop/steam-auto-seller.desktop"
  fi

  UNINSTALL_ENTRY="[Desktop Entry]
Type=Application
Name=Uninstall Steam Auto-Seller
Comment=Remove Steam Auto-Seller and optionally keep settings & accounts
Exec=$TARGET_DIR/uninstall.sh
Path=/tmp
Icon=user-trash
Terminal=false
Categories=Utility;
"
  printf '%s' "$UNINSTALL_ENTRY" > "$APP_DIR/steam-auto-seller-uninstall.desktop"
  chmod +x "$APP_DIR/steam-auto-seller-uninstall.desktop"

  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
  fi
else
  echo "==> Headless Linux detected — skipping GUI desktop icons (use $TARGET_DIR/start.sh --no-browser)."
fi

echo ""
echo "===================================================="
echo "   Installation Complete                            "
echo "===================================================="
echo "Location : $TARGET_DIR"
echo "Launcher : $TARGET_DIR/start.sh (also in Applications menu)"
echo "Uninstall: $TARGET_DIR/uninstall.sh"
echo "Dashboard: http://127.0.0.1:3456"
echo ""

if [[ "$NO_LAUNCH" -eq 0 && -t 0 ]]; then
  read -r -p "Launch Steam Auto-Seller now? [Y/n] " ans
  if [[ -z "$ans" || "$ans" =~ ^[Yy]$ ]]; then
    "$TARGET_DIR/start.sh"
  fi
fi
