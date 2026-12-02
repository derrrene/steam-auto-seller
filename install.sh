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

escape_desktop_exec_arg() {
  local s="$1" out='"' i c
  # Per XDG Desktop Entry Spec: desktop string unescapes \\ first, then Exec quoted arg unescapes \, ", $, `, and %%
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      '\') out+='\\\\' ;;
      '"') out+='\\"' ;;
      '$') out+='\\$' ;;
      '`') out+='\\`' ;;
      '%') out+='%%' ;;
      *)   out+="$c" ;;
    esac
  done
  printf '%s"' "$out"
}

escape_desktop_string() {
  local s="$1" out='' i c
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      '\') out+='\\' ;;
      *)   out+="$c" ;;
    esac
  done
  printf '%s' "$out"
}

copy_tree_preserving_user_data() {
  local src_dir="$1"
  local dst_dir="$2"
  mkdir -p "$dst_dir"
  local entry base
  shopt -s dotglob nullglob
  for entry in "$src_dir"/*; do
    base="$(basename "$entry")"
    if [[ ("$base" == "data" || "$base" == "logs") && -e "$dst_dir/$base" ]]; then
      continue
    fi
    cp -a "$entry" "$dst_dir/"
  done
  shopt -u dotglob nullglob
}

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
  TARGET_DIR="$(pwd -P)"
  echo "==> Using local folder: $TARGET_DIR"
else
  TARGET_DIR="$INSTALL_DIR"
  echo "==> Installing to: $TARGET_DIR"
  if command -v git >/dev/null 2>&1; then
    if [[ -d "$TARGET_DIR/.git" ]]; then
      echo "Updating existing repo..."
      git -C "$TARGET_DIR" pull --ff-only
    elif [[ -d "$TARGET_DIR" ]] && [[ -n "$(ls -A "$TARGET_DIR" 2>/dev/null || true)" ]]; then
      echo "Existing non-git folder detected; updating files while preserving data/..."
      TMP_CLONE="$(mktemp -d /tmp/steam-auto-seller-clone.XXXXXX)"
      trap 'rm -rf "$TMP_CLONE"' EXIT
      git clone "https://github.com/$REPO_SLUG.git" "$TMP_CLONE"
      copy_tree_preserving_user_data "$TMP_CLONE" "$TARGET_DIR"
      rm -rf "$TMP_CLONE"
      trap - EXIT
    else
      mkdir -p "$(dirname "$TARGET_DIR")"
      git clone "https://github.com/$REPO_SLUG.git" "$TARGET_DIR"
    fi
  else
    if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
      echo "ERROR: Neither git, curl, nor wget is installed. Please install curl or git and re-run." >&2
      exit 1
    fi
    # No suffix after XXXXXX so BusyBox/Alpine/BSD mktemp works cleanly
    TMP_TAR="$(mktemp /tmp/steam-auto-seller.XXXXXX)"
    TMP_DIR="$(mktemp -d /tmp/steam-auto-seller-extract.XXXXXX)"
    trap 'rm -rf "$TMP_TAR" "$TMP_DIR"' EXIT
    echo "Downloading archive from GitHub..."
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL "https://github.com/$REPO_SLUG/archive/refs/heads/main.tar.gz" -o "$TMP_TAR"
    else
      wget -qO "$TMP_TAR" "https://github.com/$REPO_SLUG/archive/refs/heads/main.tar.gz"
    fi
    tar -xzf "$TMP_TAR" -C "$TMP_DIR"
    INNER_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    if [[ -z "$INNER_DIR" || ! -d "$INNER_DIR" ]]; then
      echo "ERROR: Downloaded archive did not contain an application folder." >&2
      exit 1
    fi
    copy_tree_preserving_user_data "$INNER_DIR" "$TARGET_DIR"

    # Record installed commit SHA so the in-app updater works on non-Git archive installs too
    LATEST_SHA=""
    if command -v curl >/dev/null 2>&1; then
      LATEST_SHA="$(curl -fsSL -H 'User-Agent: steam-auto-seller' "https://api.github.com/repos/$REPO_SLUG/commits/main" 2>/dev/null | sed -n 's/.*"sha"[[:space:]]*:[[:space:]]*"\([a-f0-9]\{7\}\).*/\1/p' | head -n 1 || true)"
    fi
    if [[ -n "$LATEST_SHA" ]]; then
      mkdir -p "$TARGET_DIR/data"
      chmod 700 "$TARGET_DIR/data"
      printf '%s' "$LATEST_SHA" > "$TARGET_DIR/data/.installed-commit"
      chmod 600 "$TARGET_DIR/data/.installed-commit"
    fi
    rm -rf "$TMP_TAR" "$TMP_DIR"
    trap - EXIT
  fi
fi

# Ensure private permissions on data/ and logs/
mkdir -p "$TARGET_DIR/data" "$TARGET_DIR/logs"
chmod 700 "$TARGET_DIR/data" "$TARGET_DIR/logs"

# 1b. Atomic auto-restore of backed-up settings & encrypted vault/accounts from a prior uninstall
if [[ -d "$BACKUP_DIR" ]]; then
  RESTORED=0
  RESTORE_INCOMPLETE=0
  DATA_DIR="$TARGET_DIR/data"

  copy_verified_restore() {
    local src="$1"
    local dst="$2"
    cp -f "$src" "$dst"
    chmod 600 "$dst"
    cmp -s "$src" "$dst"
  }

  if [[ -f "$BACKUP_DIR/vault.json" ]]; then
    if [[ ! -f "$DATA_DIR/vault.json" ]]; then
      copy_verified_restore "$BACKUP_DIR/vault.json" "$DATA_DIR/vault.json"
      RESTORED=$((RESTORED + 1))
    else
      RESTORE_INCOMPLETE=1
    fi
  elif [[ -f "$BACKUP_DIR/secrets.json" && -f "$BACKUP_DIR/.key" ]]; then
    # Legacy (secrets.json, .key) MUST ONLY be restored as an atomic pair when neither exists in data/
    if [[ ! -f "$DATA_DIR/vault.json" && ! -f "$DATA_DIR/secrets.json" && ! -f "$DATA_DIR/.key" ]]; then
      if copy_verified_restore "$BACKUP_DIR/secrets.json" "$DATA_DIR/secrets.json" && \
         copy_verified_restore "$BACKUP_DIR/.key" "$DATA_DIR/.key"; then
        RESTORED=$((RESTORED + 2))
      else
        rm -f "$DATA_DIR/secrets.json" "$DATA_DIR/.key"
        echo "ERROR: Failed atomic restore of legacy secrets.json/.key pair; backup preserved at $BACKUP_DIR." >&2
        exit 1
      fi
    else
      RESTORE_INCOMPLETE=1
    fi
  elif [[ -f "$BACKUP_DIR/secrets.json" || -f "$BACKUP_DIR/.key" ]]; then
    RESTORE_INCOMPLETE=1
  fi

  for fname in config.json history.json sda-unlink-index.json; do
    if [[ -f "$BACKUP_DIR/$fname" ]]; then
      if [[ ! -f "$DATA_DIR/$fname" ]]; then
        copy_verified_restore "$BACKUP_DIR/$fname" "$DATA_DIR/$fname"
        RESTORED=$((RESTORED + 1))
      else
        RESTORE_INCOMPLETE=1
      fi
    fi
  done

  ALL_PRESENT=1
  if [[ "$RESTORE_INCOMPLETE" -eq 1 ]]; then
    ALL_PRESENT=0
  else
    for fname in vault.json secrets.json .key config.json history.json sda-unlink-index.json; do
      if [[ -f "$BACKUP_DIR/$fname" ]]; then
        if [[ ! -f "$DATA_DIR/$fname" ]] || ! cmp -s "$BACKUP_DIR/$fname" "$DATA_DIR/$fname"; then
          ALL_PRESENT=0
          break
        fi
      fi
    done
  fi

  if [[ "$RESTORED" -gt 0 && "$ALL_PRESENT" -eq 1 ]]; then
    rm -rf "$BACKUP_DIR"
    echo "==> Restored $RESTORED saved settings/account file(s) from previous uninstall backup."
  elif [[ "$RESTORED" -gt 0 ]]; then
    echo "==> Restored $RESTORED file(s); kept backup at $BACKUP_DIR because existing files were already in data/."
  elif [[ "$RESTORE_INCOMPLETE" -eq 1 ]]; then
    echo "==> Existing data/ files kept; previous uninstall backup preserved at $BACKUP_DIR."
  fi
fi

# 2. Check Node.js (>= 18) using the package manager for the detected Linux distro
echo "==> Checking for Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found for $OS_PRETTY ($OS_ID)."
  SUDO=""
  if [[ "$(id -u)" -ne 0 ]]; then
    if command -v sudo >/dev/null 2>&1; then
      SUDO="sudo"
    else
      echo "ERROR: Root privileges or sudo are required to install Node.js automatically." >&2
      echo "Please install Node.js 18+ manually (https://nodejs.org/ or nvm) and re-run." >&2
      exit 1
    fi
  fi

  if [[ "$OS_ID" == "alpine" ]] && command -v apk >/dev/null 2>&1; then
    echo "Installing Node.js via apk..."
    $SUDO apk add --no-cache nodejs npm
  elif command -v apt-get >/dev/null 2>&1; then
    echo "Installing Node.js via apt-get..."
    echo "Note: Older Debian/Ubuntu repos may ship Node.js < 18. If so, install Node 20 LTS via NodeSource or nvm."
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
if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ || "$NODE_MAJOR" -lt 18 ]]; then
  echo "ERROR: Node.js 18+ is required (found $(node -v) on $OS_PRETTY)." >&2
  echo "Your distro's default repository provided Node.js < 18." >&2
  echo "Install Node.js 20 LTS via NodeSource (https://deb.nodesource.com/) or nvm (https://github.com/nvm-sh/nvm), then re-run this installer." >&2
  exit 1
fi
echo "Found Node.js $(node -v)"

# 3. Install npm dependencies
echo "==> Installing npm dependencies..."
cd "$TARGET_DIR"
if [[ -f "$TARGET_DIR/package-lock.json" ]]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi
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

  EXEC_START="$(escape_desktop_exec_arg "$TARGET_DIR/start.sh")"
  EXEC_UNINSTALL="$(escape_desktop_exec_arg "$TARGET_DIR/uninstall.sh")"
  PATH_ESCAPED="$(escape_desktop_string "$TARGET_DIR")"

  UNINSTALL_TERMINAL="true"
  if command -v zenity >/dev/null 2>&1 || command -v kdialog >/dev/null 2>&1; then
    UNINSTALL_TERMINAL="false"
  fi

  DESKTOP_ENTRY="[Desktop Entry]
Type=Application
Name=Steam Auto-Seller
Comment=Local Steam Community Market Auto-Seller & Inventory Viewer
Exec=$EXEC_START
Path=$PATH_ESCAPED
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
Exec=$EXEC_UNINSTALL
Path=/tmp
Icon=user-trash
Terminal=$UNINSTALL_TERMINAL
Categories=Utility;
"
  printf '%s' "$UNINSTALL_ENTRY" > "$APP_DIR/steam-auto-seller-uninstall.desktop"
  chmod +x "$APP_DIR/steam-auto-seller-uninstall.desktop"

  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
  fi
else
  echo "==> Headless Linux detected - skipping GUI desktop icons (use $TARGET_DIR/start.sh --no-browser)."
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
