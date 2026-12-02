#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TARGET_DIR=""
BACKUP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/steam-auto-seller-backup"
KEEP_SETTINGS=""
UNLINK_AUTH=""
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
    --unlink-auth)
      UNLINK_AUTH="yes"
      shift
      ;;
    --keep-auth)
      UNLINK_AUTH="no"
      shift
      ;;
    --yes|-y)
      AUTO_YES=1
      shift
      ;;
    --install-dir)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
        echo "ERROR: --install-dir requires a directory path." >&2
        exit 1
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    --install-dir=*)
      TARGET_DIR="${1#--install-dir=}"
      if [[ -z "$TARGET_DIR" ]]; then
        echo "ERROR: --install-dir requires a directory path." >&2
        exit 1
      fi
      shift
      ;;
    *)
      shift
      ;;
  esac
done

canonicalize_dir() {
  local d="$1"
  [[ -n "$d" && -d "$d" ]] || return 1
  if command -v realpath >/dev/null 2>&1; then
    realpath "$d" 2>/dev/null && return 0
  fi
  (cd -P "$d" 2>/dev/null && pwd -P)
}

if [[ -z "$TARGET_DIR" ]]; then
  if [[ -f "$SCRIPT_DIR/package.json" ]] && grep -q '"name"[[:space:]]*:[[:space:]]*"steam-auto-seller"' "$SCRIPT_DIR/package.json"; then
    TARGET_DIR="$SCRIPT_DIR"
  elif [[ -d "$HOME/Steam-Auto-Seller" ]]; then
    TARGET_DIR="$HOME/Steam-Auto-Seller"
  else
    TARGET_DIR="$SCRIPT_DIR"
  fi
fi

if [[ -d "$TARGET_DIR" ]]; then
  TARGET_DIR="$(canonicalize_dir "$TARGET_DIR" || printf '%s' "$TARGET_DIR")"
fi

is_safe_dir() {
  local raw="$1"
  [[ -n "$raw" && -d "$raw" ]] || return 1

  local d
  d="$(canonicalize_dir "$raw")" || return 1
  [[ "$d" == /* ]] || return 1
  d="${d%/}"
  [[ -n "$d" ]] || return 1

  local home_canon
  home_canon="$(canonicalize_dir "${HOME:-/}" 2>/dev/null || printf '%s' "${HOME%/}")"

  local blocked=(
    "/"
    "$home_canon"
    "$home_canon/Desktop"
    "$home_canon/Downloads"
    "$home_canon/Documents"
    "/tmp"
    "/var/tmp"
    "/usr"
    "/etc"
    "/var"
    "/bin"
    "/sbin"
    "/lib"
    "/lib64"
    "/opt"
    "/root"
    "/home"
    "/boot"
    "/dev"
    "/proc"
    "/sys"
    "/run"
  )

  local b b_canon
  for b in "${blocked[@]}"; do
    [[ -n "$b" ]] || continue
    if [[ "$d" == "$b" ]]; then
      return 1
    fi
    if [[ -d "$b" ]]; then
      b_canon="$(canonicalize_dir "$b" 2>/dev/null || true)"
      if [[ -n "$b_canon" && "$d" == "$b_canon" ]]; then
        return 1
      fi
    fi
  done

  # Require BOTH package.json (matching steam-auto-seller) AND src/server.js
  [[ -f "$d/package.json" && -f "$d/src/server.js" ]] || return 1
  grep -q '"name"[[:space:]]*:[[:space:]]*"steam-auto-seller"' "$d/package.json"
}

is_sas_node_pid() {
  local pid="$1"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  local cmdline
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  [[ "$cmdline" == *node* && "$cmdline" == *server.js* ]] || return 1
  if [[ -n "$TARGET_DIR" && -L "/proc/$pid/cwd" ]]; then
    local pcwd
    pcwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
    if [[ -n "$pcwd" && "$pcwd" != "$TARGET_DIR" && "$cmdline" != *"$TARGET_DIR"* ]]; then
      return 1
    fi
  fi
  return 0
}

stop_sas_processes() {
  local pids_to_stop=()
  local pid

  # 1. Check .server.pid safely (numeric + verified node/server.js)
  if [[ -f "$TARGET_DIR/data/.server.pid" ]]; then
    pid="$(head -n 1 "$TARGET_DIR/data/.server.pid" 2>/dev/null | tr -d '[:space:]' || true)"
    if is_sas_node_pid "$pid"; then
      pids_to_stop+=("$pid")
    fi
  fi

  # 2. Scan /proc for any node process running server.js from $TARGET_DIR (handles relative paths)
  if [[ -d /proc ]]; then
    local proc_dir
    for proc_dir in /proc/[0-9]*; do
      [[ -d "$proc_dir" ]] || continue
      pid="${proc_dir#/proc/}"
      if is_sas_node_pid "$pid"; then
        pids_to_stop+=("$pid")
      fi
    done
  fi

  # 3. Also check verified node/server.js processes listening on TCP 3456 (never blind fuser -k)
  if command -v ss >/dev/null 2>&1; then
    while IFS= read -r pid; do
      if is_sas_node_pid "$pid"; then
        pids_to_stop+=("$pid")
      fi
    done < <(ss -tlnp 'sport = :3456' 2>/dev/null | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' || true)
  fi

  # Deduplicate and gracefully terminate verified PIDs
  local unique_pids=()
  local existing found
  for pid in "${pids_to_stop[@]+"${pids_to_stop[@]}"}"; do
    found=0
    for existing in "${unique_pids[@]+"${unique_pids[@]}"}"; do
      if [[ "$existing" == "$pid" ]]; then
        found=1
        break
      fi
    done
    if [[ "$found" -eq 0 ]]; then
      unique_pids+=("$pid")
    fi
  done

  for pid in "${unique_pids[@]+"${unique_pids[@]}"}"; do
    kill -TERM "$pid" 2>/dev/null || true
  done

  if [[ "${#unique_pids[@]}" -gt 0 ]]; then
    sleep 1
    for pid in "${unique_pids[@]}"; do
      if is_sas_node_pid "$pid"; then
        kill -KILL "$pid" 2>/dev/null || true
      fi
    done
  fi
}

backup_user_data_atomic() {
  local data_dir="$TARGET_DIR/data"
  BACKED_UP=0
  [[ -d "$data_dir" ]] || return 0

  local files_to_backup=()
  local f
  for f in config.json history.json; do
    if [[ -f "$data_dir/$f" ]]; then
      files_to_backup+=("$f")
    fi
  done

  # Support BOTH Vault v3 (vault.json) AND legacy atomic pair (secrets.json + .key).
  # Never back up runner-*.dpapi or price-cache.json.
  if [[ -f "$data_dir/vault.json" ]]; then
    files_to_backup+=("vault.json")
  elif [[ -f "$data_dir/secrets.json" && -f "$data_dir/.key" ]]; then
    files_to_backup+=("secrets.json" ".key")
  fi

  if [[ -f "$data_dir/sda-unlink-index.json" ]]; then
    files_to_backup+=("sda-unlink-index.json")
  fi

  if [[ "${#files_to_backup[@]}" -eq 0 ]]; then
    return 0
  fi

  umask 077
  local backup_parent
  backup_parent="$(dirname "$BACKUP_DIR")"
  mkdir -p "$backup_parent"

  local staging_dir
  staging_dir="$(mktemp -d "$backup_parent/.sas-backup-staging.XXXXXX")"
  chmod 700 "$staging_dir"

  local src dst
  for f in "${files_to_backup[@]}"; do
    src="$data_dir/$f"
    dst="$staging_dir/$f"
    if ! cp -f "$src" "$dst" || ! chmod 600 "$dst" || ! cmp -s "$src" "$dst"; then
      rm -rf "$staging_dir"
      return 1
    fi
  done

  local old_backup=""
  if [[ -e "$BACKUP_DIR" ]]; then
    old_backup="${BACKUP_DIR}.old.$$"
    rm -rf "$old_backup"
    if ! mv "$BACKUP_DIR" "$old_backup"; then
      rm -rf "$staging_dir"
      return 1
    fi
  fi

  if ! mv "$staging_dir" "$BACKUP_DIR"; then
    rm -rf "$staging_dir"
    if [[ -n "$old_backup" && -e "$old_backup" && ! -e "$BACKUP_DIR" ]]; then
      mv "$old_backup" "$BACKUP_DIR" 2>/dev/null || true
    fi
    return 1
  fi

  # Verify every backed-up file in final location before deleting old backup or allowing app removal
  for f in "${files_to_backup[@]}"; do
    if ! cmp -s "$data_dir/$f" "$BACKUP_DIR/$f"; then
      return 1
    fi
  done

  if [[ -n "$old_backup" && -e "$old_backup" ]]; then
    rm -rf "$old_backup"
  fi

  BACKED_UP="${#files_to_backup[@]}"
  return 0
}

detect_enrolled_sda_count() {
  SDA_COUNT=0
  if command -v node >/dev/null 2>&1 && [[ -f "$TARGET_DIR/scripts/unlink-sda.mjs" ]]; then
    local out
    out="$(node "$TARGET_DIR/scripts/unlink-sda.mjs" --list 2>/dev/null || true)"
    SDA_COUNT="$(printf '%s\n' "$out" | node -e "const fs=require('fs');const txt=fs.readFileSync(0,'utf8').trim().split('\n').pop()||'';try{const j=JSON.parse(txt);console.log(Number(j.count||0));}catch{console.log(0);}" 2>/dev/null || echo 0)"
  fi
}

detect_enrolled_sda_count

USE_GUI=0
if [[ "$AUTO_YES" -eq 0 && ! -t 0 ]]; then
  if command -v zenity >/dev/null 2>&1 || command -v kdialog >/dev/null 2>&1; then
    USE_GUI=1
  fi
fi

if [[ "$AUTO_YES" -eq 0 ]]; then
  if [[ "$USE_GUI" -eq 1 ]]; then
    # Single explicit 3-outcome dialog: Cancel, Escape, or Window Close (X) ALWAYS exits 0 without deleting anything.
    if command -v zenity >/dev/null 2>&1; then
      CHOICE="$(zenity --list --radiolist \
        --title="Uninstall Steam Auto-Seller" \
        --text="Choose how to uninstall Steam Auto-Seller:\nFolder: $TARGET_DIR\n\nClosing this window or clicking Cancel will NOT delete anything." \
        --width=600 --height=290 \
        --column="Select" --column="Action" --column="Details" \
        TRUE  "keep"   "Uninstall & KEEP settings + encrypted vault/accounts (auto-restored on reinstall)" \
        FALSE "delete" "Uninstall & PERMANENTLY DELETE everything (accounts, vault, settings, logs)" \
        --ok-label="Uninstall" --cancel-label="Cancel")" || exit 0
      case "$CHOICE" in
        keep)   KEEP_SETTINGS="yes" ;;
        delete) KEEP_SETTINGS="no" ;;
        *)      exit 0 ;;
      esac
    elif command -v kdialog >/dev/null 2>&1; then
      CHOICE="$(kdialog --title "Uninstall Steam Auto-Seller" \
        --radiolist "Choose how to uninstall Steam Auto-Seller:\nFolder: $TARGET_DIR\n\nClosing this window or clicking Cancel will NOT delete anything." \
        keep   "Uninstall & KEEP settings + encrypted vault/accounts (auto-restored on reinstall)" on \
        delete "Uninstall & PERMANENTLY DELETE everything (accounts, vault, settings, logs)" off)" || exit 0
      case "$CHOICE" in
        keep)   KEEP_SETTINGS="yes" ;;
        delete) KEEP_SETTINGS="no" ;;
        *)      exit 0 ;;
      esac
    fi

    # Ask about removing Built-in Steam Authenticator if detected (default: Yes on delete, No on keep)
    if [[ "$SDA_COUNT" -gt 0 && -z "$UNLINK_AUTH" ]]; then
      SDA_PROMPT="Steam Auto-Seller is currently acting as the Built-in Steam Authenticator for $SDA_COUNT account(s).\n\nRemove the authenticator from Steam now so you can switch back to your phone app?\n(No password needed; Steam applies a 15-day trade/market hold. If removal fails, your vault will NOT be deleted.)"
      if command -v zenity >/dev/null 2>&1; then
        if zenity --question --title="Remove Built-in Steam Authenticator?" --text="$SDA_PROMPT" --ok-label="Yes, Remove From Steam" --cancel-label="No, Keep Authenticator"; then
          UNLINK_AUTH="yes"
        else
          UNLINK_AUTH="no"
        fi
      elif command -v kdialog >/dev/null 2>&1; then
        if kdialog --title "Remove Built-in Steam Authenticator?" --yesno "$SDA_PROMPT"; then
          UNLINK_AUTH="yes"
        else
          UNLINK_AUTH="no"
        fi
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
    echo "Choose an option:"
    echo "  1) Uninstall and KEEP settings & encrypted vault/accounts (recommended)"
    echo "  2) Uninstall and PERMANENTLY DELETE everything"
    echo "  3) Cancel (do nothing)"
    echo ""
    read -r -p "Enter choice [1/2/3] (default: 3 - Cancel): " choice || exit 0
    case "$choice" in
      1) KEEP_SETTINGS="yes" ;;
      2) KEEP_SETTINGS="no" ;;
      *)
        echo "Cancelled."
        exit 0
        ;;
    esac

    if [[ "$SDA_COUNT" -gt 0 && -z "$UNLINK_AUTH" ]]; then
      echo ""
      echo "Detected Built-in Steam Authenticator active for $SDA_COUNT account(s)."
      if [[ "$KEEP_SETTINGS" == "no" ]]; then
        read -r -p "Remove Built-in Steam Authenticator from Steam so you can use your phone instead? [Y/n]: " uchoice || uchoice="y"
        case "${uchoice,,}" in
          n|no) UNLINK_AUTH="no" ;;
          *)    UNLINK_AUTH="yes" ;;
        esac
      else
        read -r -p "Remove Built-in Steam Authenticator from Steam now? (Usually No if reinstalling) [y/N]: " uchoice || uchoice="n"
        case "${uchoice,,}" in
          y|yes) UNLINK_AUTH="yes" ;;
          *)     UNLINK_AUTH="no" ;;
        esac
      fi
    fi
  fi
fi

KEEP_SETTINGS="${KEEP_SETTINGS:-no}"
if [[ -z "$UNLINK_AUTH" ]]; then
  if [[ "$KEEP_SETTINGS" == "no" && "$SDA_COUNT" -gt 0 ]]; then
    UNLINK_AUTH="yes"
  else
    UNLINK_AUTH="no"
  fi
fi

# 1. Stop running server processes safely
stop_sas_processes

# 1b. Remove Built-in Steam Authenticators from Steam BEFORE touching vault/data!
SDA_UNLINK_NOTE=""
FORCED_VAULT_BACKUP=0
if [[ "$UNLINK_AUTH" == "yes" && "$SDA_COUNT" -gt 0 ]]; then
  if command -v node >/dev/null 2>&1 && [[ -f "$TARGET_DIR/scripts/unlink-sda.mjs" ]]; then
    if UNLINK_OUT="$(node "$TARGET_DIR/scripts/unlink-sda.mjs" --unlink-all 2>/dev/null)"; then
      SDA_UNLINK_NOTE="Removed Built-in Steam Authenticator from Steam ($SDA_COUNT account(s)). You can now attach your Steam Mobile App on your phone."
    else
      SDA_UNLINK_NOTE="WARNING: Could not remove Built-in Steam Authenticator from Steam."
      if [[ "$KEEP_SETTINGS" == "no" ]]; then
        # SAFETY BLOCK: Never delete the user's vault if Steam unlink failed!
        KEEP_SETTINGS="yes"
        FORCED_VAULT_BACKUP=1
        SDA_UNLINK_NOTE="$SDA_UNLINK_NOTE To prevent Steam account lockout, your encrypted vault was BACKED UP instead of deleted."
      fi
    fi
  else
    SDA_UNLINK_NOTE="WARNING: Node.js or scripts/unlink-sda.mjs was unavailable to unlink Steam Authenticator."
    if [[ "$KEEP_SETTINGS" == "no" ]]; then
      KEEP_SETTINGS="yes"
      FORCED_VAULT_BACKUP=1
      SDA_UNLINK_NOTE="$SDA_UNLINK_NOTE To prevent Steam account lockout, your encrypted vault was BACKED UP instead of deleted."
    fi
  fi
fi

# 2. Backup settings & encrypted accounts atomically OR wipe backup & keyring tokens completely
BACKED_UP=0
if [[ "$KEEP_SETTINGS" == "yes" ]]; then
  if ! backup_user_data_atomic; then
    ERR_MSG="ERROR: Failed to back up settings/accounts to $BACKUP_DIR. Uninstall aborted; no app files were deleted."
    if [[ "$USE_GUI" -eq 1 ]]; then
      if command -v zenity >/dev/null 2>&1; then
        zenity --error --title="Uninstall Aborted" --text="$ERR_MSG" || true
      elif command -v kdialog >/dev/null 2>&1; then
        kdialog --title "Uninstall Aborted" --error "$ERR_MSG" || true
      fi
    else
      echo "$ERR_MSG" >&2
    fi
    exit 1
  fi
else
  rm -rf "$BACKUP_DIR"
  if command -v secret-tool >/dev/null 2>&1; then
    secret-tool clear application steam-auto-seller >/dev/null 2>&1 || true
  fi
fi

# 3. Stop and remove all systemd --user timed-sell timers and services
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
    sname="$(basename "$svc")"
    systemctl --user stop "$sname" >/dev/null 2>&1 || true
    rm -f "$svc"
  done
  shopt -u nullglob
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi

# 3b. Remove any crontab timed-sell entries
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

# 5. Notify user then schedule clean removal of canonicalized install folder
SAFE_TO_DELETE=0
SAFE_TARGET_DIR=""
if is_safe_dir "$TARGET_DIR"; then
  SAFE_TO_DELETE=1
  SAFE_TARGET_DIR="$(canonicalize_dir "$TARGET_DIR")"
fi

if [[ "$SAFE_TO_DELETE" -eq 1 ]]; then
  MSG="Steam Auto-Seller has been uninstalled (removed $REMOVED_TASKS scheduled task(s), shortcuts, and app files)."
else
  MSG="Steam Auto-Seller shortcuts and $REMOVED_TASKS scheduled task(s) were removed.\n\nApp folder was NOT deleted (safety guard skipped: $TARGET_DIR)."
fi

if [[ -n "$SDA_UNLINK_NOTE" ]]; then
  MSG="$MSG\n\n$SDA_UNLINK_NOTE"
fi

if [[ "$KEEP_SETTINGS" == "yes" && "$BACKED_UP" -gt 0 ]]; then
  MSG="$MSG\n\nSaved $BACKED_UP settings/account file(s) to:\n$BACKUP_DIR\nReinstalling later will restore them automatically."
elif [[ "$KEEP_SETTINGS" == "no" && "$SAFE_TO_DELETE" -eq 1 ]]; then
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

if [[ "$SAFE_TO_DELETE" -eq 1 && -n "$SAFE_TARGET_DIR" && "$SAFE_TARGET_DIR" == /* ]]; then
  cd /tmp
  nohup sh -c 'sleep 2; rm -rf -- "$1"' _ "$SAFE_TARGET_DIR" >/dev/null 2>&1 &
fi
