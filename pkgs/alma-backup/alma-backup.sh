#!/usr/bin/env bash
set -euo pipefail
umask 077

# ---------------------------------------------------------------------------
# Constants & Whitelist
# ---------------------------------------------------------------------------
SUBDIR="alma"

# Explicit whitelist keeps logs, caches, cookies, WAL/SHM, and MEMORY.md out.
# mcp.json is handled separately according to ALMA_BACKUP_MCP_MODE.
CORE_FILES=(
  USER.md
  SOUL.md
  HEARTBEAT.md
)

CORE_DIRS=(
  skills
  people
  plugins
  selfies
  cron
  personal
  groups
  chats
  attachments
)

# ---------------------------------------------------------------------------
# Runtime State (for cleanup & rollback)
# ---------------------------------------------------------------------------
TMP_FILES=()
RESTORE_IN_PROGRESS=0
PRE_RESTORE_DIR=""
ALMA_DIR_REAL=""
REPO_DIR_REAL=""
DEST_REAL=""

# SQLite stamp tracking across staging and push
DB_SNAPSHOT_RAN=0
PENDING_DB_SIG=""

# ---------------------------------------------------------------------------
# Helpers: Path Expansion, Logging, URL Redaction, Cleanup, Rollback
# ---------------------------------------------------------------------------
expand_home() {
  local p="$1"
  local tilde="~"
  if [[ "$p" == "$tilde" ]]; then
    printf '%s\n' "$HOME"
  elif [[ "$p" == "$tilde/"* ]]; then
    printf '%s\n' "$HOME/${p#"$tilde/"}"
  else
    printf '%s\n' "$p"
  fi
}

redact_url() {
  local url="$1"
  if [[ "$url" =~ ^([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@]+@(.*)$ ]]; then
    printf '%s<REDACTED>@%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
  else
    printf '%s\n' "$url"
  fi
}

redact_stream_urls() {
  local line
  local re='(.*://)[^/@[:space:]'\''"]+@(.*)'
  while IFS= read -r line || [[ -n "$line" ]]; do
    while [[ "$line" =~ $re ]]; do
      line="${BASH_REMATCH[1]}<REDACTED>@${BASH_REMATCH[2]}"
    done
    printf '%s\n' "$line"
  done
}

# Run a git command that may print REPO_URL to stderr, redacting any embedded
# credentials in stderr while preserving stdout and exit status.
LAST_GIT_STDERR=""
run_git_remote() {
  local err_file rc=0
  LAST_GIT_STDERR=""
  err_file="$(mktemp "${STATE_DIR:-/tmp}/git-err.XXXXXX")"
  TMP_FILES+=("$err_file")
  if git "$@" 2>"$err_file"; then
    rc=0
  else
    rc=$?
  fi
  if [[ -s "$err_file" ]]; then
    LAST_GIT_STDERR="$(redact_stream_urls <"$err_file")"
    printf '%s\n' "$LAST_GIT_STDERR" >&2
  fi
  rm -f -- "$err_file"
  return "$rc"
}

is_auth_or_network_error() {
  local msg="$1"
  grep -Eiq \
    'permission denied|publickey|authentication failed|host key verification failed|could not resolve host|connection timed out|connection refused|network is unreachable|no route to host|could not read from remote repository|unable to access|repository not found|access denied|ssl certificate|connection reset by peer' \
    <<<"$msg"
}

rollback_restore() {
  local f d
  if [[ -z "$PRE_RESTORE_DIR" || ! -d "$PRE_RESTORE_DIR" || -z "$ALMA_DIR" ]]; then
    return 0
  fi
  printf 'alma-backup: restore failed; rolling back %s from %s\n' "$ALMA_DIR" "$PRE_RESTORE_DIR" >&2

  for f in "${CORE_FILES[@]}" mcp.json chat_threads.db chat_threads.db-wal chat_threads.db-shm; do
    if [[ -f "$PRE_RESTORE_DIR/$f" && ! -L "$PRE_RESTORE_DIR/$f" ]]; then
      cp -f -- "$PRE_RESTORE_DIR/$f" "$ALMA_DIR/$f" || true
    else
      rm -f -- "$ALMA_DIR/$f" || true
    fi
  done

  for d in "${CORE_DIRS[@]}"; do
    if [[ -d "$PRE_RESTORE_DIR/$d" && ! -L "$PRE_RESTORE_DIR/$d" ]]; then
      mkdir -p -- "$ALMA_DIR/$d" || true
      rsync -a --delete --no-links -- "$PRE_RESTORE_DIR/$d/" "$ALMA_DIR/$d/" || true
    else
      rm -rf -- "${ALMA_DIR:?}/${d:?}" || true
    fi
  done
}

cleanup() {
  local f
  if (( RESTORE_IN_PROGRESS == 1 )); then
    rollback_restore
  fi
  if (( ${#TMP_FILES[@]} > 0 )); then
    for f in "${TMP_FILES[@]}"; do
      if [[ -n "$f" && -e "$f" ]]; then
        rm -f -- "$f"
      fi
    done
  fi
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Usage & Status
# ---------------------------------------------------------------------------
print_usage() {
  local default_cfg="${XDG_CONFIG_HOME:-$HOME/.config}/alma-backup/config.env"
  cat <<EOF
Usage: alma-backup [COMMAND] [OPTIONS]

Commands:
  backup              Back up Alma data to Git (default when omitted)
  verify              Fetch backup snapshot and verify integrity without modifying ALMA_DIR
  restore             Safely restore Alma data from Git into ALMA_DIR

Options:
  -h, --help          Show this help message and exit
  --status            Show resolved configuration and directory status without modifying anything
  --dry-run           Preview backup or restore changes without committing, pushing, or modifying ALMA_DIR
  --config <path>     Load configuration from <path> instead of the default XDG config file
  --ref <commit>      Target Git commit, tag, or ref for verify or restore

Configuration file (safe key=value, no shell evaluation):
  ${default_cfg}
  Override path via --config <path> or ALMA_BACKUP_CONFIG.

Environment variables (override config file values):
  ALMA_BACKUP_REPO      Git repository URL (required for backup/verify/restore)
  ALMA_BACKUP_BRANCH    Git branch name (default: main)
  ALMA_DIR              Alma data directory (default: \${XDG_CONFIG_HOME:-\$HOME/.config}/alma)
  ALMA_BACKUP_STATE     State directory (default: \${XDG_STATE_HOME:-\$HOME/.local/state}/alma-backup)
  ALMA_BACKUP_MCP_MODE  mcp.json handling: redacted (default), exclude, or raw
  ALMA_BACKUP_CONFIG    Path to config.env file
EOF
}

print_status() {
  local safe_repo="<unset>"
  if [[ -n "$REPO_URL" ]]; then
    safe_repo="$(redact_url "$REPO_URL")"
  fi
  local cfg_state="missing"
  if [[ -f "$CONFIG_FILE" ]]; then
    cfg_state="present"
  fi
  local alma_state="missing"
  if [[ -d "$ALMA_DIR" ]]; then
    alma_state="present"
  fi
  local repo_state="missing"
  if [[ -d "$REPO_DIR/.git" ]]; then
    repo_state="present"
  fi

  printf 'alma-backup status\n'
  printf '  config_file: %s (%s)\n' "$CONFIG_FILE" "$cfg_state"
  printf '  repo:        %s\n' "$safe_repo"
  printf '  branch:      %s\n' "$BRANCH"
  printf '  mcp_mode:    %s\n' "$MCP_MODE"
  printf '  alma_dir:    %s (%s)\n' "$ALMA_DIR" "$alma_state"
  printf '  state_dir:   %s\n' "$STATE_DIR"
  printf '  local_repo:  %s (%s)\n' "$REPO_DIR" "$repo_state"
}

# ---------------------------------------------------------------------------
# Safe XDG Config Loader (no source / no eval)
# ---------------------------------------------------------------------------
trim_whitespace() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

strip_matching_quotes() {
  local v="$1"
  if [[ ${#v} -ge 2 ]]; then
    if [[ "${v:0:1}" == '"' && "${v: -1}" == '"' ]]; then
      v="${v:1:${#v}-2}"
    elif [[ "${v:0:1}" == "'" && "${v: -1}" == "'" ]]; then
      v="${v:1:${#v}-2}"
    fi
  fi
  printf '%s' "$v"
}

load_config_file() {
  local path="$1"
  local line trimmed key val

  if [[ ! -f "$path" ]]; then
    return 0
  fi

  while IFS= read -r line || [[ -n "$line" ]]; do
    # Strip trailing CR for CRLF safety
    line="${line%$'\r'}"
    trimmed="$(trim_whitespace "$line")"
    if [[ -z "$trimmed" || "${trimmed:0:1}" == "#" ]]; then
      continue
    fi
    if [[ "$trimmed" != *=* ]]; then
      continue
    fi
    key="$(trim_whitespace "${trimmed%%=*}")"
    val="$(trim_whitespace "${trimmed#*=}")"
    val="$(strip_matching_quotes "$val")"

    case "$key" in
      ALMA_BACKUP_REPO)
        CFG_REPO_URL="$val"
        ;;
      ALMA_BACKUP_BRANCH)
        CFG_BRANCH="$val"
        ;;
      ALMA_DIR)
        CFG_ALMA_DIR="$val"
        ;;
      ALMA_BACKUP_STATE)
        CFG_STATE_DIR="$val"
        ;;
      ALMA_BACKUP_MCP_MODE)
        CFG_MCP_MODE="$val"
        ;;
      *)
        printf 'alma-backup: ignoring unsupported config key: %s\n' "$key" >&2
        ;;
    esac
  done <"$path"
}

# ---------------------------------------------------------------------------
# Validation & Path Containment
# ---------------------------------------------------------------------------
validate_inputs() {
  if [[ -z "$REPO_URL" ]]; then
    printf 'alma-backup: ALMA_BACKUP_REPO must be set (via environment variable or %s; run --help for usage)\n' "$CONFIG_FILE" >&2
    exit 1
  fi
  if [[ "$REPO_URL" == -* ]]; then
    printf 'alma-backup: invalid ALMA_BACKUP_REPO (must not start with -)\n' >&2
    exit 1
  fi
  if [[ -z "$BRANCH" || "$BRANCH" == -* ]]; then
    printf 'alma-backup: invalid ALMA_BACKUP_BRANCH: %s\n' "$BRANCH" >&2
    exit 1
  fi
  if ! git check-ref-format --branch "$BRANCH" >/dev/null 2>&1; then
    printf 'alma-backup: invalid Git branch name: %s\n' "$BRANCH" >&2
    exit 1
  fi
  if [[ -z "$ALMA_DIR" || "$ALMA_DIR" == -* ]]; then
    printf 'alma-backup: invalid ALMA_DIR: %s\n' "$ALMA_DIR" >&2
    exit 1
  fi
  if [[ -z "$STATE_DIR" || "$STATE_DIR" == -* ]]; then
    printf 'alma-backup: invalid ALMA_BACKUP_STATE: %s\n' "$STATE_DIR" >&2
    exit 1
  fi
  case "$MCP_MODE" in
    redacted|exclude|raw) ;;
    *)
      printf 'alma-backup: invalid ALMA_BACKUP_MCP_MODE: %s (expected redacted, exclude, or raw)\n' "$MCP_MODE" >&2
      exit 1
      ;;
  esac
  if [[ -n "$TARGET_REF" ]]; then
    if [[ "$TARGET_REF" == -* || "$TARGET_REF" =~ [[:space:]] ]]; then
      printf 'alma-backup: invalid --ref value: %s\n' "$TARGET_REF" >&2
      exit 1
    fi
  fi
}

assert_contained() {
  local base_real="$1"
  local target="$2"
  local target_real

  if [[ -L "$target" ]]; then
    printf 'alma-backup: refusing symlink path: %s\n' "$target" >&2
    return 1
  fi
  if [[ -e "$target" ]]; then
    target_real="$(realpath -e -- "$target")"
    if [[ "$target_real" != "$base_real" && "$target_real" != "$base_real/"* ]]; then
      printf 'alma-backup: path escapes containment (%s): %s\n' "$base_real" "$target" >&2
      return 1
    fi
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Permissions & Locking
# ---------------------------------------------------------------------------
path_has_group_or_other_perms() {
  local p="$1"
  local mode=""
  if mode="$(stat -c '%a' -- "$p" 2>/dev/null)"; then
    :
  elif mode="$(stat -f '%Lp' -- "$p" 2>/dev/null)"; then
    :
  else
    return 0
  fi
  if (( (8#$mode & 8#077) != 0 )); then
    return 0
  fi
  return 1
}

init_state_and_lock() {
  local need_tighten=0
  if [[ -d "$STATE_DIR" ]] && path_has_group_or_other_perms "$STATE_DIR"; then
    need_tighten=1
  fi
  if [[ -d "$REPO_DIR" ]] && path_has_group_or_other_perms "$REPO_DIR"; then
    need_tighten=1
  fi

  mkdir -p -- "$STATE_DIR"
  chmod 700 -- "$STATE_DIR"

  if (( need_tighten == 1 )); then
    find "$STATE_DIR" ! -type l -exec chmod go-rwx -- {} +
  fi

  exec 9>"$STATE_DIR/lock"
  chmod 600 -- "$STATE_DIR/lock"
  flock -n 9 || {
    printf 'alma-backup: another instance is already running\n' >&2
    exit 0
  }
}

# ---------------------------------------------------------------------------
# Portable File Signature & SQLite Stamp Helpers
# ---------------------------------------------------------------------------
file_signature() {
  local p="$1"
  local sig=""
  if [[ ! -e "$p" ]]; then
    printf 'absent\n'
    return 0
  fi
  if sig="$(stat -c '%i:%s:%y' -- "$p" 2>/dev/null)"; then
    printf '%s\n' "$sig"
    return 0
  fi
  if sig="$(stat -f '%i:%z:%Fm' -- "$p" 2>/dev/null)"; then
    printf '%s\n' "$sig"
    return 0
  fi
  printf 'unknown\n'
}

write_db_stamp() {
  local stamp_val="$1"
  local tmp_stamp
  tmp_stamp="$(mktemp "$STATE_DIR/chat_threads.stamp.XXXXXX")"
  TMP_FILES+=("$tmp_stamp")
  printf '%s\n' "$stamp_val" >"$tmp_stamp"
  chmod 600 -- "$tmp_stamp"
  mv -f -- "$tmp_stamp" "$DB_STAMP"
}

persist_db_stamp_if_needed() {
  local head_blob
  if (( DRY_RUN == 1 )); then
    return 0
  fi
  if [[ -z "$PENDING_DB_SIG" ]]; then
    return 0
  fi
  head_blob="$(git -C "$REPO_DIR" rev-parse --verify -q "HEAD:$SUBDIR/chat_threads.db.zst" 2>/dev/null || true)"
  if [[ -n "$head_blob" && "$PENDING_DB_SIG" != *unknown* ]]; then
    write_db_stamp "${PENDING_DB_SIG}|${head_blob}"
  fi
}

# ---------------------------------------------------------------------------
# Git Helpers
# ---------------------------------------------------------------------------
abort_interrupted_git_state() {
  if [[ -d "$REPO_DIR/.git/rebase-merge" || -d "$REPO_DIR/.git/rebase-apply" ]]; then
    if ! git -C "$REPO_DIR" rebase --abort >/dev/null 2>&1; then
      rm -rf -- "$REPO_DIR/.git/rebase-merge" "$REPO_DIR/.git/rebase-apply"
    fi
  fi
  if [[ -f "$REPO_DIR/.git/MERGE_HEAD" ]]; then
    if ! git -C "$REPO_DIR" merge --abort >/dev/null 2>&1; then
      rm -f -- "$REPO_DIR/.git/MERGE_HEAD"
    fi
  fi
  if [[ -f "$REPO_DIR/.git/CHERRY_PICK_HEAD" ]]; then
    if ! git -C "$REPO_DIR" cherry-pick --abort >/dev/null 2>&1; then
      rm -f -- "$REPO_DIR/.git/CHERRY_PICK_HEAD"
    fi
  fi
}

ensure_sparse_checkout() {
  local current_sparse
  current_sparse="$(git -C "$REPO_DIR" sparse-checkout list 2>/dev/null || true)"
  if [[ "$current_sparse" != "$SUBDIR" ]]; then
    git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
  fi
}

ensure_remote_origin() {
  local current_url
  current_url="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
  if [[ -z "$current_url" ]]; then
    git -C "$REPO_DIR" remote add -- origin "$REPO_URL"
  elif [[ "$current_url" != "$REPO_URL" ]]; then
    git -C "$REPO_DIR" remote set-url -- origin "$REPO_URL"
  fi
}

# Returns 0 if remote branch exists, 1 if remote is reachable but branch is missing.
# Exits non-zero if remote is unreachable / authentication fails.
remote_branch_exists() {
  local output
  if ! output="$(run_git_remote ls-remote --heads -- "$REPO_URL" "refs/heads/$BRANCH")"; then
    printf 'alma-backup: failed to query remote repository: %s\n' "$SAFE_REPO_URL" >&2
    exit 1
  fi
  if [[ -n "$output" ]]; then
    return 0
  fi
  return 1
}

init_local_repo_for_bootstrap() {
  local current_url=""
  if [[ -d "$REPO_DIR/.git" ]]; then
    current_url="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
  fi
  if [[ ! -d "$REPO_DIR/.git" || "$current_url" != "$REPO_URL" ]]; then
    rm -rf -- "$REPO_DIR"
    mkdir -p -- "$REPO_DIR"
    git -C "$REPO_DIR" init -b "$BRANCH" >/dev/null
    git -C "$REPO_DIR" config core.symlinks false
    git -C "$REPO_DIR" remote add -- origin "$REPO_URL"
    git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
  else
    abort_interrupted_git_state
    git -C "$REPO_DIR" config core.symlinks false
    ensure_remote_origin
    ensure_sparse_checkout
    git -C "$REPO_DIR" symbolic-ref HEAD "refs/heads/$BRANCH"
    git -C "$REPO_DIR" rm -rf --cached --ignore-unmatch -- . >/dev/null 2>&1 || true
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR" >/dev/null
  fi
}

sync_existing_or_clone_branch() {
  local current_branch current_url=""
  if [[ -d "$REPO_DIR/.git" ]]; then
    current_url="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
  fi
  if [[ ! -d "$REPO_DIR/.git" || "$current_url" != "$REPO_URL" ]]; then
    rm -rf -- "$REPO_DIR"
    run_git_remote -c core.symlinks=false clone \
      --depth=1 --filter=blob:none --sparse \
      --branch "$BRANCH" --single-branch \
      -- "$REPO_URL" "$REPO_DIR"
    git -C "$REPO_DIR" config core.symlinks false
    ensure_sparse_checkout
  else
    abort_interrupted_git_state
    git -C "$REPO_DIR" config core.symlinks false
    ensure_remote_origin
    ensure_sparse_checkout
    run_git_remote -C "$REPO_DIR" fetch --depth=1 -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
    current_branch="$(git -C "$REPO_DIR" symbolic-ref --short -q HEAD || true)"
    if [[ "$current_branch" == "$BRANCH" ]]; then
      git -C "$REPO_DIR" reset --hard "origin/$BRANCH"
    else
      git -C "$REPO_DIR" checkout -f -B "$BRANCH" "origin/$BRANCH"
    fi
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
  fi
}

checkout_target_ref() {
  local resolved_ref
  if ! remote_branch_exists; then
    printf 'alma-backup: remote branch %s does not exist on %s\n' "$BRANCH" "$SAFE_REPO_URL" >&2
    exit 1
  fi
  sync_existing_or_clone_branch

  if [[ -n "$TARGET_REF" ]]; then
    if ! git -C "$REPO_DIR" cat-file -e "${TARGET_REF}^{commit}" 2>/dev/null; then
      if ! run_git_remote -C "$REPO_DIR" fetch --depth=1 -- origin "$TARGET_REF" >/dev/null 2>&1; then
        # Shallow clone may not have older ancestor commits; fetch full branch history.
        if [[ -f "$REPO_DIR/.git/shallow" ]]; then
          run_git_remote -C "$REPO_DIR" fetch --unshallow -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
        else
          run_git_remote -C "$REPO_DIR" fetch -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
        fi
      fi
    fi
    if ! resolved_ref="$(git -C "$REPO_DIR" rev-parse --verify "${TARGET_REF}^{commit}" 2>/dev/null)"; then
      printf 'alma-backup: could not resolve ref: %s\n' "$TARGET_REF" >&2
      exit 1
    fi
    git -C "$REPO_DIR" config core.symlinks false
    git -C "$REPO_DIR" checkout -f --detach "$resolved_ref"
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
  fi
}

git_commit_snapshot() {
  local timestamp git_user_name git_user_email
  local -a commit_args=()

  git_user_name="$(git -C "$REPO_DIR" config --get user.name || true)"
  git_user_email="$(git -C "$REPO_DIR" config --get user.email || true)"
  if [[ -z "$git_user_name" ]]; then
    commit_args+=(-c "user.name=alma-backup")
  fi
  if [[ -z "$git_user_email" ]]; then
    commit_args+=(-c "user.email=alma-backup@localhost")
  fi

  timestamp="$(date '+%Y-%m-%d %H:%M %z')"
  if (( ${#commit_args[@]} > 0 )); then
    git -C "$REPO_DIR" "${commit_args[@]}" commit -m "alma: backup $timestamp"
  else
    git -C "$REPO_DIR" commit -m "alma: backup $timestamp"
  fi
}

# ---------------------------------------------------------------------------
# Snapshot Staging (Backup)
# ---------------------------------------------------------------------------
prepare_dest_containment() {
  REPO_DIR_REAL="$(realpath -e -- "$REPO_DIR")"
  if [[ -L "$DEST" ]]; then
    printf 'alma-backup: refusing symlink destination: %s\n' "$DEST" >&2
    exit 1
  fi
  mkdir -p -- "$DEST"
  chmod 700 -- "$DEST"
  assert_contained "$REPO_DIR_REAL" "$DEST"
  DEST_REAL="$(realpath -e -- "$DEST")"
}

sync_mcp_json() {
  local src="$ALMA_DIR/mcp.json"
  local dst="$DEST/mcp.json"
  local tmp_mcp

  if [[ -L "$dst" ]]; then
    rm -f -- "$dst"
  fi

  if [[ "$MCP_MODE" == "exclude" ]]; then
    rm -f -- "$dst"
    return 0
  fi

  if [[ -L "$src" ]]; then
    printf 'alma-backup: skipping symlink: %s\n' "$src" >&2
    return 0
  fi

  if [[ ! -f "$src" ]]; then
    rm -f -- "$dst"
    return 0
  fi

  assert_contained "$ALMA_DIR_REAL" "$src"

  tmp_mcp="$(mktemp "$STATE_DIR/mcp.json.XXXXXX")"
  TMP_FILES+=("$tmp_mcp")

  if [[ "$MCP_MODE" == "raw" ]]; then
    cp -f -- "$src" "$tmp_mcp"
  else
    # Fail closed on invalid JSON; recursively redact string values in env/headers objects.
    if ! jq '
      walk(
        if type == "object" then
          with_entries(
            if (.key == "env" or .key == "headers") and (.value | type == "object") then
              .value |= with_entries(
                if (.value | type == "string") then .value = "<REDACTED>" else . end
              )
            else
              .
            end
          )
        else
          .
        end
      )
    ' "$src" >"$tmp_mcp"; then
      printf 'alma-backup: warning: %s is not valid JSON; skipping mcp.json (fail-closed)\n' "$src" >&2
      rm -f -- "$tmp_mcp"
      return 0
    fi
  fi

  chmod 600 -- "$tmp_mcp"
  if [[ -f "$dst" && ! -L "$dst" ]] && cmp -s -- "$tmp_mcp" "$dst"; then
    chmod 600 -- "$dst"
    rm -f -- "$tmp_mcp"
  else
    mv -f -- "$tmp_mcp" "$dst"
  fi
}

sync_sqlite_db() {
  local src="$ALMA_DIR/chat_threads.db"
  local wal="$ALMA_DIR/chat_threads.db-wal"
  local dst="$DEST/chat_threads.db.zst"
  local legacy_dst="$DEST/chat_threads.db"
  local db_sig wal_sig head_blob current_stamp cached_stamp tmp_db tmp_zst

  DB_SNAPSHOT_RAN=0
  PENDING_DB_SIG=""

  # Always remove legacy uncompressed chat_threads.db from the backup repo.
  if [[ -e "$legacy_dst" || -L "$legacy_dst" ]]; then
    rm -f -- "$legacy_dst"
  fi

  if [[ -L "$dst" ]]; then
    rm -f -- "$dst"
  fi

  if [[ -L "$src" ]]; then
    printf 'alma-backup: skipping symlink: %s\n' "$src" >&2
    return 0
  fi

  if [[ ! -f "$src" ]]; then
    rm -f -- "$dst"
    if (( DRY_RUN == 0 )); then
      rm -f -- "$DB_STAMP"
    fi
    return 0
  fi

  assert_contained "$ALMA_DIR_REAL" "$src"
  assert_contained "$REPO_DIR_REAL" "$DEST"

  db_sig="$(file_signature "$src")"
  wal_sig="$(file_signature "$wal")"
  head_blob="$(git -C "$REPO_DIR" rev-parse --verify -q "HEAD:$SUBDIR/chat_threads.db.zst" 2>/dev/null || true)"
  current_stamp="${db_sig}|${wal_sig}|${head_blob}"

  if [[ -f "$dst" && ! -L "$dst" && -n "$head_blob" && "$db_sig" != "unknown" && "$wal_sig" != "unknown" && -f "$DB_STAMP" ]]; then
    cached_stamp=""
    IFS= read -r cached_stamp <"$DB_STAMP" || true
    if [[ "$cached_stamp" == "$current_stamp" ]]; then
      chmod 600 -- "$dst"
      return 0
    fi
  fi

  tmp_db="$(mktemp "$STATE_DIR/chat_threads.db.XXXXXX")"
  tmp_zst="$(mktemp "$STATE_DIR/chat_threads.db.zst.XXXXXX")"
  TMP_FILES+=("$tmp_db" "$tmp_zst")
  sqlite3 "$src" ".timeout 10000" ".backup '$tmp_db'"
  sqlite3 "$tmp_db" "VACUUM;"
  grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;")
  zstd -q -f -o "$tmp_zst" -- "$tmp_db"
  rm -f -- "$tmp_db"
  chmod 600 -- "$tmp_zst"
  mv -f -- "$tmp_zst" "$dst"

  DB_SNAPSHOT_RAN=1
  PENDING_DB_SIG="${db_sig}|${wal_sig}"
}

stage_snapshot() {
  local f d
  local -a rsync_args=(
    -a
    --delete
    --no-links
    --chmod=go-rwx
    --exclude=.git
    "--filter=P /chat_threads.db.zst"
    "--filter=P /mcp.json"
  )

  prepare_dest_containment

  for f in "${CORE_FILES[@]}"; do
    if [[ -L "$DEST/$f" ]]; then
      rm -f -- "$DEST/$f"
    fi
    if [[ -L "$ALMA_DIR/$f" ]]; then
      printf 'alma-backup: skipping symlink: %s\n' "$ALMA_DIR/$f" >&2
      continue
    fi
    if [[ -e "$ALMA_DIR/$f" ]]; then
      assert_contained "$ALMA_DIR_REAL" "$ALMA_DIR/$f"
    fi
    rsync_args+=("--include=/$f")
  done

  for d in "${CORE_DIRS[@]}"; do
    if [[ -L "$DEST/$d" ]]; then
      rm -f -- "$DEST/$d"
    fi
    if [[ -L "$ALMA_DIR/$d" ]]; then
      printf 'alma-backup: skipping symlink: %s\n' "$ALMA_DIR/$d" >&2
      continue
    fi
    if [[ -e "$ALMA_DIR/$d" ]]; then
      assert_contained "$ALMA_DIR_REAL" "$ALMA_DIR/$d"
    fi
    rsync_args+=("--include=/$d/***")
  done

  rsync_args+=("--exclude=*")

  rsync "${rsync_args[@]}" -- "$ALMA_DIR/" "$DEST/"

  sync_mcp_json
  sync_sqlite_db
}

# ---------------------------------------------------------------------------
# Subcommand: backup
# ---------------------------------------------------------------------------
cmd_backup() {
  local bootstrap=0
  local attempt

  if [[ ! -d "$ALMA_DIR" ]]; then
    printf 'alma-backup: source directory not found: %s\n' "$ALMA_DIR" >&2
    exit 1
  fi
  ALMA_DIR_REAL="$(realpath -e -- "$ALMA_DIR")"

  init_state_and_lock

  if remote_branch_exists; then
    bootstrap=0
  else
    bootstrap=1
  fi

  if (( DRY_RUN == 1 )); then
    if (( bootstrap == 1 )); then
      local f d
      printf 'alma-backup: [dry-run] remote branch %s does not exist on %s; would initialize branch and push:\n' "$BRANCH" "$SAFE_REPO_URL"
      for f in "${CORE_FILES[@]}"; do
        if [[ -f "$ALMA_DIR/$f" && ! -L "$ALMA_DIR/$f" ]]; then
          printf '  A  %s/%s\n' "$SUBDIR" "$f"
        fi
      done
      if [[ "$MCP_MODE" != "exclude" && -f "$ALMA_DIR/mcp.json" && ! -L "$ALMA_DIR/mcp.json" ]]; then
        printf '  A  %s/mcp.json (%s)\n' "$SUBDIR" "$MCP_MODE"
      fi
      for d in "${CORE_DIRS[@]}"; do
        if [[ -d "$ALMA_DIR/$d" && ! -L "$ALMA_DIR/$d" ]]; then
          printf '  A  %s/%s/\n' "$SUBDIR" "$d"
        fi
      done
      if [[ -f "$ALMA_DIR/chat_threads.db" && ! -L "$ALMA_DIR/chat_threads.db" ]]; then
        printf '  A  %s/chat_threads.db.zst\n' "$SUBDIR"
      fi
      return 0
    fi

    sync_existing_or_clone_branch
    stage_snapshot
    git -C "$REPO_DIR" add -A -- "$SUBDIR"
    if git -C "$REPO_DIR" diff --cached --quiet; then
      printf 'alma-backup: [dry-run] no changes\n'
    else
      printf 'alma-backup: [dry-run] planned changes for %s (%s):\n' "$SAFE_REPO_URL" "$BRANCH"
      git -C "$REPO_DIR" diff --cached --name-status -- "$SUBDIR"
    fi
    git -C "$REPO_DIR" reset --hard "origin/$BRANCH" >/dev/null
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR" >/dev/null
    return 0
  fi

  if (( bootstrap == 1 )); then
    init_local_repo_for_bootstrap
  else
    sync_existing_or_clone_branch
  fi

  stage_snapshot
  git -C "$REPO_DIR" add -A -- "$SUBDIR"

  if (( bootstrap == 0 )) && git -C "$REPO_DIR" diff --cached --quiet; then
    if (( DB_SNAPSHOT_RAN == 1 )); then
      persist_db_stamp_if_needed
    fi
    printf 'alma-backup: no changes\n'
    return 0
  fi

  if (( bootstrap == 1 )) && git -C "$REPO_DIR" diff --cached --quiet; then
    printf 'alma-backup: no whitelisted files found to back up in %s\n' "$ALMA_DIR"
    return 0
  fi

  git_commit_snapshot

  local backoff_base="${ALMA_BACKUP_RETRY_BACKOFF:-2}"
  if [[ ! "$backoff_base" =~ ^[0-9]+$ ]]; then
    backoff_base=2
  fi

  for attempt in 1 2 3; do
    if run_git_remote -C "$REPO_DIR" push -- origin "refs/heads/$BRANCH:refs/heads/$BRANCH"; then
      persist_db_stamp_if_needed
      printf 'alma-backup: pushed to %s (%s)\n' "$SAFE_REPO_URL" "$BRANCH"
      return 0
    fi
    if is_auth_or_network_error "$LAST_GIT_STDERR"; then
      printf 'alma-backup: push failed due to authentication or network error for %s (%s)\n' "$SAFE_REPO_URL" "$BRANCH" >&2
      exit 1
    fi
    if (( attempt < 3 )); then
      local sleep_sec=$((backoff_base * attempt))
      printf 'alma-backup: non-fast-forward push rejected (attempt %s), refreshing snapshot onto origin/%s\n' "$attempt" "$BRANCH" >&2
      if (( sleep_sec > 0 )); then
        sleep "$sleep_sec"
      fi
      abort_interrupted_git_state
      git -C "$REPO_DIR" config core.symlinks false
      run_git_remote -C "$REPO_DIR" fetch --depth=1 -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
      git -C "$REPO_DIR" reset --hard "origin/$BRANCH"
      git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
      stage_snapshot
      git -C "$REPO_DIR" add -A -- "$SUBDIR"
      if git -C "$REPO_DIR" diff --cached --quiet; then
        persist_db_stamp_if_needed
        printf 'alma-backup: remote already up to date\n'
        return 0
      fi
      git_commit_snapshot
    fi
  done

  printf 'alma-backup: failed to push after 3 attempts\n' >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Subcommand: verify
# ---------------------------------------------------------------------------
cmd_verify() {
  local f d count=0 commit_sha

  init_state_and_lock
  checkout_target_ref

  REPO_DIR_REAL="$(realpath -e -- "$REPO_DIR")"
  if [[ ! -d "$DEST" || -L "$DEST" ]]; then
    printf 'alma-backup: backup directory %s missing or invalid in snapshot\n' "$SUBDIR" >&2
    exit 1
  fi
  assert_contained "$REPO_DIR_REAL" "$DEST"
  DEST_REAL="$(realpath -e -- "$DEST")"

  for f in "${CORE_FILES[@]}" mcp.json; do
    if [[ -L "$DEST/$f" ]]; then
      printf 'alma-backup: verify failed: unexpected symlink %s\n' "$DEST/$f" >&2
      exit 1
    fi
    if [[ -f "$DEST/$f" ]]; then
      assert_contained "$DEST_REAL" "$DEST/$f"
      count=$((count + 1))
    fi
  done

  for d in "${CORE_DIRS[@]}"; do
    if [[ -L "$DEST/$d" ]]; then
      printf 'alma-backup: verify failed: unexpected symlink %s\n' "$DEST/$d" >&2
      exit 1
    fi
    if [[ -d "$DEST/$d" ]]; then
      assert_contained "$DEST_REAL" "$DEST/$d"
      count=$((count + 1))
    fi
  done

  if [[ -L "$DEST/chat_threads.db.zst" ]]; then
    printf 'alma-backup: verify failed: unexpected symlink %s\n' "$DEST/chat_threads.db.zst" >&2
    exit 1
  fi
  if [[ -L "$DEST/chat_threads.db" ]]; then
    printf 'alma-backup: verify failed: unexpected symlink %s\n' "$DEST/chat_threads.db" >&2
    exit 1
  fi
  if [[ -f "$DEST/chat_threads.db.zst" ]]; then
    local tmp_db
    assert_contained "$DEST_REAL" "$DEST/chat_threads.db.zst"
    tmp_db="$(mktemp "$STATE_DIR/chat_threads.verify.XXXXXX")"
    TMP_FILES+=("$tmp_db")
    if ! zstd -q -d -f -o "$tmp_db" -- "$DEST/chat_threads.db.zst"; then
      printf 'alma-backup: verify failed: could not decompress chat_threads.db.zst\n' >&2
      exit 1
    fi
    if ! grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;"); then
      printf 'alma-backup: verify failed: chat_threads.db.zst failed PRAGMA quick_check\n' >&2
      exit 1
    fi
    rm -f -- "$tmp_db"
    count=$((count + 1))
  elif [[ -f "$DEST/chat_threads.db" ]]; then
    assert_contained "$DEST_REAL" "$DEST/chat_threads.db"
    if ! grep -qx "ok" < <(sqlite3 "$DEST/chat_threads.db" "PRAGMA quick_check;"); then
      printf 'alma-backup: verify failed: chat_threads.db failed PRAGMA quick_check\n' >&2
      exit 1
    fi
    count=$((count + 1))
  fi

  commit_sha="$(git -C "$REPO_DIR" rev-parse --short HEAD)"
  printf 'alma-backup: verify ok (%s @ %s, %s whitelisted item(s) checked)\n' "$SAFE_REPO_URL" "$commit_sha" "$count"
}

# ---------------------------------------------------------------------------
# Subcommand: restore
# ---------------------------------------------------------------------------
is_alma_running() {
  if ! command -v pgrep >/dev/null 2>&1; then
    return 1
  fi
  if pgrep -x alma >/dev/null 2>&1 || pgrep -x alma-desktop >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

create_pre_restore_snapshot() {
  local f d snap_dir
  snap_dir="$STATE_DIR/pre-restore-$(date '+%Y%m%dT%H%M%S')-$$"
  mkdir -p -- "$snap_dir"
  chmod 700 -- "$snap_dir"

  for f in "${CORE_FILES[@]}" mcp.json chat_threads.db chat_threads.db-wal chat_threads.db-shm; do
    if [[ -f "$ALMA_DIR/$f" && ! -L "$ALMA_DIR/$f" ]]; then
      cp -f -- "$ALMA_DIR/$f" "$snap_dir/$f"
    fi
  done

  for d in "${CORE_DIRS[@]}"; do
    if [[ -d "$ALMA_DIR/$d" && ! -L "$ALMA_DIR/$d" ]]; then
      mkdir -p -- "$snap_dir/$d"
      rsync -a --no-links -- "$ALMA_DIR/$d/" "$snap_dir/$d/"
    fi
  done

  PRE_RESTORE_DIR="$snap_dir"
}

cmd_restore() {
  local f d tmp_db verified_db="" commit_sha
  local -a rsync_args

  init_state_and_lock

  if is_alma_running; then
    if (( DRY_RUN == 1 )); then
      printf 'alma-backup: warning: alma or alma-desktop is currently running; stop it before running restore\n' >&2
    else
      printf 'alma-backup: cannot restore while alma or alma-desktop is running; stop Alma and retry\n' >&2
      exit 1
    fi
  fi

  checkout_target_ref

  REPO_DIR_REAL="$(realpath -e -- "$REPO_DIR")"
  if [[ ! -d "$DEST" || -L "$DEST" ]]; then
    printf 'alma-backup: backup directory %s missing or invalid in snapshot\n' "$SUBDIR" >&2
    exit 1
  fi
  assert_contained "$REPO_DIR_REAL" "$DEST"
  DEST_REAL="$(realpath -e -- "$DEST")"

  # Validate backup SQLite DB integrity BEFORE touching ALMA_DIR.
  if [[ -L "$DEST/chat_threads.db.zst" ]]; then
    printf 'alma-backup: refusing symlink chat_threads.db.zst in backup\n' >&2
    exit 1
  fi
  if [[ -L "$DEST/chat_threads.db" ]]; then
    printf 'alma-backup: refusing symlink chat_threads.db in backup\n' >&2
    exit 1
  fi
  if [[ -f "$DEST/chat_threads.db.zst" ]]; then
    assert_contained "$DEST_REAL" "$DEST/chat_threads.db.zst"
    verified_db="$(mktemp "$STATE_DIR/chat_threads.restore-check.XXXXXX")"
    TMP_FILES+=("$verified_db")
    if ! zstd -q -d -f -o "$verified_db" -- "$DEST/chat_threads.db.zst"; then
      printf 'alma-backup: aborting restore: could not decompress backup chat_threads.db.zst\n' >&2
      exit 1
    fi
    if ! grep -qx "ok" < <(sqlite3 "$verified_db" "PRAGMA quick_check;"); then
      printf 'alma-backup: aborting restore: backup chat_threads.db.zst failed PRAGMA quick_check\n' >&2
      exit 1
    fi
  elif [[ -f "$DEST/chat_threads.db" ]]; then
    assert_contained "$DEST_REAL" "$DEST/chat_threads.db"
    if ! grep -qx "ok" < <(sqlite3 "$DEST/chat_threads.db" "PRAGMA quick_check;"); then
      printf 'alma-backup: aborting restore: backup chat_threads.db failed PRAGMA quick_check\n' >&2
      exit 1
    fi
    verified_db="$DEST/chat_threads.db"
  fi

  commit_sha="$(git -C "$REPO_DIR" rev-parse --short HEAD)"

  if (( DRY_RUN == 1 )); then
    printf 'alma-backup: [dry-run] planned restore from %s (%s) into %s:\n' "$SAFE_REPO_URL" "$commit_sha" "$ALMA_DIR"
    for f in "${CORE_FILES[@]}"; do
      if [[ -f "$DEST/$f" && ! -L "$DEST/$f" ]]; then
        printf '  restore file: %s\n' "$f"
      fi
    done
    if [[ "$MCP_MODE" != "exclude" && -f "$DEST/mcp.json" && ! -L "$DEST/mcp.json" ]]; then
      printf '  restore file: mcp.json\n'
    fi
    for d in "${CORE_DIRS[@]}"; do
      if [[ -d "$DEST/$d" && ! -L "$DEST/$d" ]]; then
        printf '  restore dir:  %s/\n' "$d"
      fi
    done
    if [[ -n "$verified_db" ]]; then
      printf '  restore db:   chat_threads.db (clearing stale -wal/-shm)\n'
    fi
    return 0
  fi

  if [[ -L "$ALMA_DIR" ]]; then
    printf 'alma-backup: refusing symlink ALMA_DIR: %s\n' "$ALMA_DIR" >&2
    exit 1
  fi
  mkdir -p -- "$ALMA_DIR"
  ALMA_DIR_REAL="$(realpath -e -- "$ALMA_DIR")"

  create_pre_restore_snapshot
  RESTORE_IN_PROGRESS=1

  rsync_args=(
    -a
    --checksum
    --delete
    --no-links
    --exclude=.git
    "--filter=P /chat_threads.db"
    "--filter=P /chat_threads.db-wal"
    "--filter=P /chat_threads.db-shm"
    "--filter=P /mcp.json"
  )

  for f in "${CORE_FILES[@]}"; do
    if [[ -L "$DEST/$f" ]]; then
      printf 'alma-backup: skipping symlink in backup: %s\n' "$DEST/$f" >&2
      continue
    fi
    if [[ -L "$ALMA_DIR/$f" ]]; then
      rm -f -- "$ALMA_DIR/$f"
    fi
    if [[ -e "$DEST/$f" ]]; then
      assert_contained "$DEST_REAL" "$DEST/$f"
    fi
    rsync_args+=("--include=/$f")
  done

  for d in "${CORE_DIRS[@]}"; do
    if [[ -L "$DEST/$d" ]]; then
      printf 'alma-backup: skipping symlink in backup: %s\n' "$DEST/$d" >&2
      continue
    fi
    if [[ -L "$ALMA_DIR/$d" ]]; then
      rm -f -- "$ALMA_DIR/$d"
    fi
    if [[ -e "$DEST/$d" ]]; then
      assert_contained "$DEST_REAL" "$DEST/$d"
    fi
    rsync_args+=("--include=/$d/***")
  done

  rsync_args+=("--exclude=*")

  rsync "${rsync_args[@]}" -- "$DEST/" "$ALMA_DIR/"

  if [[ "$MCP_MODE" != "exclude" ]]; then
    if [[ -L "$DEST/mcp.json" ]]; then
      printf 'alma-backup: skipping symlink in backup: %s\n' "$DEST/mcp.json" >&2
    elif [[ -f "$DEST/mcp.json" ]]; then
      assert_contained "$DEST_REAL" "$DEST/mcp.json"
      if [[ -L "$ALMA_DIR/mcp.json" ]]; then
        rm -f -- "$ALMA_DIR/mcp.json"
      fi
      cp -f -- "$DEST/mcp.json" "$ALMA_DIR/mcp.json"
      chmod 600 -- "$ALMA_DIR/mcp.json"
    fi
  fi

  if [[ -n "$verified_db" ]]; then
    if [[ -L "$ALMA_DIR/chat_threads.db" ]]; then
      rm -f -- "$ALMA_DIR/chat_threads.db"
    fi
    tmp_db="$(mktemp "$ALMA_DIR/chat_threads.db.restore.XXXXXX")"
    TMP_FILES+=("$tmp_db")
    cp -f -- "$verified_db" "$tmp_db"
    grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;")
    chmod 600 -- "$tmp_db"
    rm -f -- "$ALMA_DIR/chat_threads.db-wal" "$ALMA_DIR/chat_threads.db-shm"
    mv -f -- "$tmp_db" "$ALMA_DIR/chat_threads.db"
  else
    rm -f -- "$ALMA_DIR/chat_threads.db" "$ALMA_DIR/chat_threads.db-wal" "$ALMA_DIR/chat_threads.db-shm"
  fi

  RESTORE_IN_PROGRESS=0
  printf 'alma-backup: restored snapshot %s into %s (pre-restore backup saved at %s)\n' "$commit_sha" "$ALMA_DIR" "$PRE_RESTORE_DIR"
}

# ---------------------------------------------------------------------------
# Main: CLI Parsing & Config Resolution
# ---------------------------------------------------------------------------
COMMAND=""
SHOW_HELP=0
SHOW_STATUS=0
DRY_RUN=0
CLI_CONFIG=""
TARGET_REF=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    backup|verify|restore)
      if [[ -n "$COMMAND" ]]; then
        printf 'alma-backup: unexpected command: %s (already set to %s); run --help for usage\n' "$1" "$COMMAND" >&2
        exit 2
      fi
      COMMAND="$1"
      shift
      ;;
    -h|--help)
      SHOW_HELP=1
      shift
      ;;
    --status)
      SHOW_STATUS=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --config)
      if [[ $# -lt 2 ]]; then
        printf 'alma-backup: --config requires a file path; run --help for usage\n' >&2
        exit 2
      fi
      CLI_CONFIG="$2"
      shift 2
      ;;
    --config=*)
      CLI_CONFIG="${1#*=}"
      shift
      ;;
    --ref)
      if [[ $# -lt 2 ]]; then
        printf 'alma-backup: --ref requires a Git ref; run --help for usage\n' >&2
        exit 2
      fi
      TARGET_REF="$2"
      shift 2
      ;;
    --ref=*)
      TARGET_REF="${1#*=}"
      shift
      ;;
    *)
      printf 'alma-backup: unknown option or argument: %s (run --help for usage)\n' "$1" >&2
      exit 2
      ;;
  esac
done

if (( SHOW_HELP == 1 )); then
  print_usage
  exit 0
fi

# Capture explicit environment variables before loading config file
ENV_REPO_URL="${ALMA_BACKUP_REPO:-}"
ENV_BRANCH="${ALMA_BACKUP_BRANCH:-}"
ENV_ALMA_DIR="${ALMA_DIR:-}"
ENV_STATE_DIR="${ALMA_BACKUP_STATE:-}"
ENV_MCP_MODE="${ALMA_BACKUP_MCP_MODE:-}"

CFG_REPO_URL=""
CFG_BRANCH=""
CFG_ALMA_DIR=""
CFG_STATE_DIR=""
CFG_MCP_MODE=""

if [[ -n "$CLI_CONFIG" ]]; then
  CONFIG_FILE="$(expand_home "$CLI_CONFIG")"
  if [[ ! -f "$CONFIG_FILE" ]]; then
    printf 'alma-backup: config file not found: %s\n' "$CONFIG_FILE" >&2
    exit 1
  fi
else
  CONFIG_FILE="$(expand_home "${ALMA_BACKUP_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/alma-backup/config.env}")"
fi

load_config_file "$CONFIG_FILE"

# Resolve precedence: explicit env var > config file > built-in default
REPO_URL="${ENV_REPO_URL:-${CFG_REPO_URL:-}}"
BRANCH="${ENV_BRANCH:-${CFG_BRANCH:-main}}"
ALMA_DIR="$(expand_home "${ENV_ALMA_DIR:-${CFG_ALMA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/alma}}")"
STATE_DIR="$(expand_home "${ENV_STATE_DIR:-${CFG_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/alma-backup}}")"
MCP_MODE="${ENV_MCP_MODE:-${CFG_MCP_MODE:-redacted}}"

REPO_DIR="$STATE_DIR/repo"
DEST="$REPO_DIR/$SUBDIR"
DB_STAMP="$STATE_DIR/chat_threads.stamp"
SAFE_REPO_URL=""
if [[ -n "$REPO_URL" ]]; then
  SAFE_REPO_URL="$(redact_url "$REPO_URL")"
fi

if (( SHOW_STATUS == 1 )); then
  print_status
  exit 0
fi

if [[ -z "$COMMAND" ]]; then
  COMMAND="backup"
fi

if [[ -n "$TARGET_REF" && "$COMMAND" == "backup" ]]; then
  printf 'alma-backup: --ref is only supported with verify or restore\n' >&2
  exit 2
fi

if (( DRY_RUN == 1 )) && [[ "$COMMAND" == "verify" ]]; then
  printf 'alma-backup: --dry-run is only supported with backup or restore\n' >&2
  exit 2
fi

validate_inputs

# Non-interactive SSH so systemd runs fail fast instead of hanging on prompts.
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=15}"

case "$COMMAND" in
  backup)
    cmd_backup
    ;;
  verify)
    cmd_verify
    ;;
  restore)
    cmd_restore
    ;;
esac
