#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR=""
BACKUP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/steam-auto-seller-backup"
KEEP_SETTINGS=""
AUTO_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --keep-settings)
      KEEP_SETTINGS="yes"
      AUTO_YES=1
      shift
      ;;
    --remove-all)
      KEEP_SETTINGS="no"
      AUTO_YES=1
      shift
      ;;
    --yes|-y)
      AUTO_YES=1
      shift
      ;;
    --install-dir)
      TARGET_DIR="${2:-}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

if [[ -z "$TARGET_DIR" ]]; then
  if [[ -f "$SCRIPT_DIR/package.json" ]] && grep -q '"name"[[:space:]]*:[[:space:]]*"steam-auto-seller"' "$SCRIPT_DIR/package.json"; then
    TARGET_DIR="$SCRIPT_DIR"
  elif [[ -d "$HOME/Steam-Auto-Seller" ]]; then
    TARGET_DIR="$HOME/Steam-Auto-Seller"
  else
    TARGET_DIR="$SCRIPT_DIR"
  fi
fi

is_safe_dir() {
  local d="$1"
  [[ -n "$d" && -d "$d" && "$d" != "/" && "$d" != "$HOME" ]] || return 1
  [[ -f "$d/package.json" ]] && grep -q '"name"[[:space:]]*:[[:space:]]*"steam-auto-seller"' "$d/package.json"
}

USE_GUI=0
if [[ "$AUTO_YES" -eq 0 && ! -t 0 ]]; then
  if command -v zenity >/dev/null 2>&1 || command -v kdialog >/dev/null 2>&1; then
    USE_GUI=1
  fi
fi

if [[ "$AUTO_YES" -eq 0 ]]; then
  if [[ "$USE_GUI" -eq 1 ]]; then
    if command -v zenity >/dev/null 2>&1; then
      zenity --question --title="Uninstall Steam Auto-Seller" \
        --text="Remove Steam Auto-Seller (server, scheduled tasks, desktop icons, and app files)?\n\nFolder: $TARGET_DIR" \
        --ok-label="Uninstall" --cancel-label="Cancel" || exit 0
      if zenity --question --title="Keep Settings & Accounts?" \
        --text="Do you want to KEEP your settings and saved Steam accounts?\n\nYes: backs them up to $BACKUP_DIR so reinstalling restores them automatically.\nNo: permanently deletes everything." \
        --ok-label="Keep Settings & Accounts" --cancel-label="Delete Everything"; then
        KEEP_SETTINGS="yes"
      else
        KEEP_SETTINGS="no"
      fi
    elif command -v kdialog >/dev/null 2>&1; then
      kdialog --title "Uninstall Steam Auto-Seller" --yesno \
        "Remove Steam Auto-Seller (server, scheduled tasks, desktop icons, and app files)?\n\nFolder: $TARGET_DIR" || exit 0
      if kdialog --title "Keep Settings & Accounts?" --yesno \
        "Keep your settings and saved Steam accounts (backed up so reinstalling restores them automatically)?"; then
        KEEP_SETTINGS="yes"
      else
        KEEP_SETTINGS="no"
      fi
    fi
  else
    echo "===================================================="
    echo "   Uninstall Steam Auto-Seller (Linux)              "
    echo "===================================================="
    echo "This will remove:"
    echo "  - Running Steam Auto-Seller server"
    echo "  - Linux systemd user timers and cron timed-sell jobs"
    echo "  - Desktop & Applications menu icons"
    echo "  - App folder ($TARGET_DIR), node_modules, logs, and price cache"
    echo ""
    read -r -p "Continue uninstall? [y/N] " confirm
    if [[ ! "$confirm" =~ ^[Yy]$ ]]; then
      echo "Cancelled."
      exit 0
    fi
    read -r -p "Keep your settings and saved Steam accounts for future reinstall? [Y/n] " keep_ans
    if [[ -z "$keep_ans" || "$keep_ans" =~ ^[Yy]$ ]]; then
      KEEP_SETTINGS="yes"
    else
      KEEP_SETTINGS="no"
    fi
  fi
fi

KEEP_SETTINGS="${KEEP_SETTINGS:-no}"

# 1. Stop running server processes
if [[ -f "$TARGET_DIR/data/.server.pid" ]]; then
  PID="$(cat "$TARGET_DIR/data/.server.pid" 2>/dev/null || true)"
  if [[ -n "$PID" ]]; then
    kill "$PID" 2>/dev/null || true
  fi
fi
pkill -f "$TARGET_DIR/src/server.js" 2>/dev/null || true
if command -v fuser >/dev/null 2>&1; then
  fuser -k 3456/tcp >/dev/null 2>&1 || true
fi
sleep 0.5

# 2. Remove all systemd --user timed-sell timers and services
REMOVED_TASKS=0
SYSTEMD_DIR="$HOME/.config/systemd/user"
if [[ -d "$SYSTEMD_DIR" ]]; then
  shopt -s nullglob
  for timer in "$SYSTEMD_DIR"/steam-auto-seller-job-*.timer; do
    tname="$(basename "$timer")"
    systemctl --user disable --now "$tname" >/dev/null 2>&1 || true
    rm -f "$timer"
    REMOVED_TASKS=$((REMOVED_TASKS + 1))
  done
  for svc in "$SYSTEMD_DIR"/steam-auto-seller-job-*.service; do
    rm -f "$svc"
  done
  shopt -u nullglob
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi

# 2b. Remove any crontab timed-sell entries
if command -v crontab >/dev/null 2>&1; then
  EXISTING_CRON="$(crontab -l 2>/dev/null || true)"
  if printf '%s\n' "$EXISTING_CRON" | grep -q '# SteamAutoSeller_Job_'; then
    FILTERED_CRON="$(printf '%s\n' "$EXISTING_CRON" | grep -v '# SteamAutoSeller_Job_' || true)"
    if [[ -n "$FILTERED_CRON" ]]; then
      printf '%s\n' "$FILTERED_CRON" | crontab -
    else
      crontab -r 2>/dev/null || true
    fi
    REMOVED_TASKS=$((REMOVED_TASKS + 1))
  fi
fi

# 3. Backup settings & encrypted accounts OR wipe backup completely
BACKED_UP=0
if [[ "$KEEP_SETTINGS" == "yes" ]]; then
  if [[ -d "$TARGET_DIR/data" ]]; then
    mkdir -p "$BACKUP_DIR"
    chmod 700 "$BACKUP_DIR"
    for fname in config.json secrets.json .key history.json; do
      if [[ -f "$TARGET_DIR/data/$fname" ]]; then
        cp -f "$TARGET_DIR/data/$fname" "$BACKUP_DIR/$fname"
        chmod 600 "$BACKUP_DIR/$fname"
        BACKED_UP=$((BACKED_UP + 1))
      fi
    done
  fi
else
  rm -rf "$BACKUP_DIR"
fi

# 4. Remove desktop entries and icon
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_PATH="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/256x256/apps/steam-auto-seller.png"
rm -f "$APP_DIR/steam-auto-seller.desktop" \
      "$APP_DIR/steam-auto-seller-uninstall.desktop" \
      "$HOME/Desktop/steam-auto-seller.desktop" \
      "$ICON_PATH"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
fi

# 5. Notify user then schedule clean removal of install folder
MSG="Steam Auto-Seller has been uninstalled (removed $REMOVED_TASKS scheduled task(s), shortcuts, and app files)."
if [[ "$KEEP_SETTINGS" == "yes" && "$BACKED_UP" -gt 0 ]]; then
  MSG="$MSG\n\nSaved $BACKED_UP settings/account file(s) to:\n$BACKUP_DIR\nReinstalling later will restore them automatically."
elif [[ "$KEEP_SETTINGS" == "no" ]]; then
  MSG="$MSG\n\nAll settings, accounts, logs, and cached prices were permanently deleted."
fi

if [[ "$USE_GUI" -eq 1 ]]; then
  if command -v zenity >/dev/null 2>&1; then
    zenity --info --title="Steam Auto-Seller Uninstalled" --text="$MSG" || true
  elif command -v kdialog >/dev/null 2>&1; then
    kdialog --title "Steam Auto-Seller Uninstalled" --msgbox "$MSG" || true
  fi
else
  printf '%b\n' "$MSG"
fi

if is_safe_dir "$TARGET_DIR"; then
  cd /tmp
  nohup sh -c 'sleep 2; rm -rf "$1"' _ "$TARGET_DIR" >/dev/null 2>&1 &
fi
