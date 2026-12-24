#!/usr/bin/env bash
set -euo pipefail

ALMA_DIR="${ALMA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/alma}"
STATE_DIR="${ALMA_BACKUP_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/alma-backup}"
REPO_DIR="$STATE_DIR/repo"
REPO_URL="${ALMA_BACKUP_REPO:-}"
BRANCH="${ALMA_BACKUP_BRANCH:-main}"
SUBDIR="alma"

if [[ -z "$REPO_URL" ]]; then
  echo "alma-backup: ALMA_BACKUP_REPO must be set" >&2
  exit 1
fi

# Non-interactive SSH so systemd runs fail fast instead of hanging on prompts.
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=15"

if [[ ! -d "$ALMA_DIR" ]]; then
  echo "alma-backup: source directory not found: $ALMA_DIR" >&2
  exit 1
fi

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || {
  echo "alma-backup: another instance is already running" >&2
  exit 0
}

tmp_db=""
trap 'if [[ -n "$tmp_db" ]]; then rm -f "$tmp_db"; fi' EXIT

if [[ ! -d "$REPO_DIR/.git" ]]; then
  rm -rf "$REPO_DIR"
  git clone --depth=1 --filter=blob:none --sparse --branch "$BRANCH" --single-branch "$REPO_URL" "$REPO_DIR"
  git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
else
  git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
  git -C "$REPO_DIR" fetch --depth=1 origin "$BRANCH"
  git -C "$REPO_DIR" checkout -B "$BRANCH" "origin/$BRANCH"
  git -C "$REPO_DIR" reset --hard "origin/$BRANCH"
  git -C "$REPO_DIR" clean -fd
fi

DEST="$REPO_DIR/$SUBDIR"
mkdir -p "$DEST"

# Explicit whitelist keeps logs, caches, cookies, WAL/SHM, and future temp dirs out.
CORE_FILES=(
  USER.md
  SOUL.md
  HEARTBEAT.md
  mcp.json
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

for f in "${CORE_FILES[@]}"; do
  if [[ -f "$ALMA_DIR/$f" ]]; then
    cp -f "$ALMA_DIR/$f" "$DEST/$f"
  else
    rm -f "$DEST/$f"
  fi
done

for d in "${CORE_DIRS[@]}"; do
  if [[ -d "$ALMA_DIR/$d" ]]; then
    mkdir -p "$DEST/$d"
    # Exclude nested .git metadata so backup git add never creates broken gitlinks.
    rsync -a --delete --exclude='.git' "$ALMA_DIR/$d/" "$DEST/$d/"
  else
    rm -rf "${DEST:?}/${d:?}"
  fi
done

# Export active SQLite database safely via online backup API instead of copying WAL files.
if [[ -f "$ALMA_DIR/chat_threads.db" ]]; then
  tmp_db="$(mktemp "$STATE_DIR/chat_threads.db.XXXXXX")"
  sqlite3 "$ALMA_DIR/chat_threads.db" ".timeout 10000" ".backup '$tmp_db'"
  sqlite3 "$tmp_db" "PRAGMA quick_check;" | grep -qx "ok"
  mv -f "$tmp_db" "$DEST/chat_threads.db"
  tmp_db=""
else
  rm -f "$DEST/chat_threads.db"
fi

git -C "$REPO_DIR" add -A -- "$SUBDIR"

if git -C "$REPO_DIR" diff --cached --quiet; then
  echo "alma-backup: no changes"
  exit 0
fi

timestamp="$(date '+%Y-%m-%d %H:%M %z')"
git -C "$REPO_DIR" commit -m "alma: backup $timestamp"

for attempt in 1 2 3; do
  if git -C "$REPO_DIR" push origin "$BRANCH"; then
    echo "alma-backup: pushed to $REPO_URL ($BRANCH)"
    exit 0
  fi
  if (( attempt < 3 )); then
    echo "alma-backup: push rejected (attempt $attempt), rebasing onto origin/$BRANCH" >&2
    git -C "$REPO_DIR" fetch --depth=1 origin "$BRANCH"
    git -C "$REPO_DIR" rebase --onto "origin/$BRANCH" HEAD~1 "$BRANCH"
  fi
done

echo "alma-backup: failed to push after 3 attempts" >&2
exit 1
