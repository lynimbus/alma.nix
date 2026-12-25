#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALMA_BACKUP="$SCRIPT_DIR/alma-backup.sh"

PASS_COUNT=0
FAIL_COUNT=0

TMP_ROOT="$(mktemp -d)"
NO_PGREP_BIN="$TMP_ROOT/no_pgrep_bin"
mkdir -p "$NO_PGREP_BIN"
cat >"$NO_PGREP_BIN/pgrep" <<EOF
#!${BASH}
exit 1
EOF
chmod +x "$NO_PGREP_BIN/pgrep"
cleanup() {
  chmod -R u+rwX "$TMP_ROOT" 2>/dev/null || true
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  FAIL_COUNT=$((FAIL_COUNT + 1))
}

pass() {
  printf 'PASS: %s\n' "$1"
  PASS_COUNT=$((PASS_COUNT + 1))
}

assert_eq() {
  local expected="$1" actual="$2" msg="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$msg"
  else
    fail "$msg (expected='$expected', actual='$actual')"
  fi
}

assert_contains() {
  local haystack="$1" needle="$2" msg="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass "$msg"
  else
    fail "$msg (missing '$needle')"
  fi
}

assert_not_contains() {
  local haystack="$1" needle="$2" msg="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    pass "$msg"
  else
    fail "$msg (unexpectedly found '$needle')"
  fi
}

create_sample_db() {
  local db="$1"
  local value="${2:-hello}"
  sqlite3 "$db" "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS threads(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO threads(body) VALUES('$value');" >/dev/null
}

# ---------------------------------------------------------------------------
# Test 1: CLI flags (--help, --status, unknown flags, missing REPO)
# ---------------------------------------------------------------------------
test_cli_flags() {
  local out rc=0

  out="$(env -u ALMA_BACKUP_REPO -u ALMA_BACKUP_BRANCH -u ALMA_DIR -u ALMA_BACKUP_STATE -u ALMA_BACKUP_CONFIG \
    HOME="$TMP_ROOT/empty_home" XDG_CONFIG_HOME="$TMP_ROOT/empty_xdg" \
    bash "$ALMA_BACKUP" --help 2>&1)" || rc=$?
  assert_eq "0" "$rc" "--help exits 0 with ALMA_BACKUP_REPO unset"
  assert_contains "$out" "Usage: alma-backup" "--help prints usage"
  assert_contains "$out" "config.env" "--help mentions config.env"

  rc=0
  out="$(env -u ALMA_BACKUP_REPO -u ALMA_BACKUP_BRANCH -u ALMA_DIR -u ALMA_BACKUP_STATE -u ALMA_BACKUP_CONFIG \
    HOME="$TMP_ROOT/empty_home" XDG_CONFIG_HOME="$TMP_ROOT/empty_xdg" \
    bash "$ALMA_BACKUP" --status 2>&1)" || rc=$?
  assert_eq "0" "$rc" "--status exits 0 with ALMA_BACKUP_REPO unset"
  assert_contains "$out" "repo:        <unset>" "--status reports unset repo"

  rc=0
  out="$(bash "$ALMA_BACKUP" --unknown-flag 2>&1)" || rc=$?
  if (( rc != 0 )); then
    pass "--unknown-flag exits non-zero"
  else
    fail "--unknown-flag should exit non-zero"
  fi
  assert_contains "$out" "--help" "--unknown-flag points to --help"

  rc=0
  out="$(env -u ALMA_BACKUP_REPO -u ALMA_BACKUP_CONFIG \
    HOME="$TMP_ROOT/empty_home" XDG_CONFIG_HOME="$TMP_ROOT/empty_xdg" \
    bash "$ALMA_BACKUP" 2>&1)" || rc=$?
  if (( rc != 0 )); then
    pass "missing ALMA_BACKUP_REPO exits non-zero"
  else
    fail "missing ALMA_BACKUP_REPO should exit non-zero"
  fi
  assert_contains "$out" "config.env" "missing repo error mentions config.env"
  assert_contains "$out" "--help" "missing repo error mentions --help"
}

# ---------------------------------------------------------------------------
# Test 2: XDG config file loading, precedence, and safe parsing (no eval)
# ---------------------------------------------------------------------------
test_xdg_config() {
  local t="$TMP_ROOT/t_xdg"
  local xdg="$t/xdg"
  local pwn="$t/pwned"
  mkdir -p "$xdg/alma-backup" "$t/alma"
  cat >"$xdg/alma-backup/config.env" <<EOF
# Comment line
ALMA_BACKUP_REPO="https://user:CFG_SECRET_TOKEN@example.invalid/repo.git"
ALMA_BACKUP_BRANCH='cfg-branch'
ALMA_DIR="$t/alma"
ALMA_BACKUP_STATE="$t/state"
ALMA_BACKUP_MCP_MODE=raw
UNSUPPORTED_KEY=\$(touch "$pwn")
ALMA_BACKUP_BRANCH=\$(touch "$pwn")
EOF
  # Reset branch to valid value on next line while keeping injection attempt above
  printf 'ALMA_BACKUP_BRANCH=cfg-branch\n' >>"$xdg/alma-backup/config.env"

  local out
  out="$(env -u ALMA_BACKUP_REPO -u ALMA_BACKUP_BRANCH -u ALMA_DIR -u ALMA_BACKUP_STATE -u ALMA_BACKUP_MCP_MODE -u ALMA_BACKUP_CONFIG \
    XDG_CONFIG_HOME="$xdg" bash "$ALMA_BACKUP" --status 2>&1)"
  assert_contains "$out" "branch:      cfg-branch" "XDG config loads ALMA_BACKUP_BRANCH"
  assert_contains "$out" "mcp_mode:    raw" "XDG config loads ALMA_BACKUP_MCP_MODE"
  assert_contains "$out" "https://<REDACTED>@example.invalid/repo.git" "--status redacts URL credentials"
  assert_not_contains "$out" "CFG_SECRET_TOKEN" "--status does not leak URL credentials"
  if [[ ! -e "$pwn" ]]; then
    pass "config parser does not execute shell command substitutions"
  else
    fail "config parser executed command substitution!"
  fi

  # Environment variable overrides config file
  out="$(env -u ALMA_BACKUP_REPO -u ALMA_DIR -u ALMA_BACKUP_STATE -u ALMA_BACKUP_MCP_MODE -u ALMA_BACKUP_CONFIG \
    XDG_CONFIG_HOME="$xdg" ALMA_BACKUP_BRANCH="env-branch" bash "$ALMA_BACKUP" --status 2>&1)"
  assert_contains "$out" "branch:      env-branch" "env var overrides config.env"

  # --config override
  cat >"$t/custom.env" <<EOF
ALMA_BACKUP_BRANCH=custom-branch
EOF
  out="$(env -u ALMA_BACKUP_REPO -u ALMA_BACKUP_BRANCH -u ALMA_BACKUP_CONFIG \
    XDG_CONFIG_HOME="$xdg" bash "$ALMA_BACKUP" --config "$t/custom.env" --status 2>&1)"
  assert_contains "$out" "branch:      custom-branch" "--config overrides default XDG config"
}

# ---------------------------------------------------------------------------
# Test 3: Input validation (leading dash, invalid branch, invalid MCP_MODE)
# ---------------------------------------------------------------------------
test_input_validation() {
  local t="$TMP_ROOT/t_val"
  mkdir -p "$t/alma" "$t/remote.git"
  git init --bare "$t/remote.git" >/dev/null 2>&1

  local out rc=0
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/s1" ALMA_BACKUP_REPO="--help" ALMA_BACKUP_BRANCH="main" \
    bash "$ALMA_BACKUP" 2>&1)" || rc=$?
  if (( rc != 0 )); then pass "rejects leading-dash ALMA_BACKUP_REPO"; else fail "accepted --help repo"; fi
  assert_not_contains "$out" "usage: git clone" "does not invoke git clone --help"

  rc=0
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/s2" ALMA_BACKUP_REPO="$t/remote.git" ALMA_BACKUP_BRANCH="--help" \
    bash "$ALMA_BACKUP" 2>&1)" || rc=$?
  if (( rc != 0 )); then pass "rejects leading-dash ALMA_BACKUP_BRANCH"; else fail "accepted --help branch"; fi
  assert_not_contains "$out" "usage: git fetch" "does not invoke git fetch --help"

  rc=0
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/s3" ALMA_BACKUP_REPO="$t/remote.git" ALMA_BACKUP_BRANCH="bad..branch" \
    bash "$ALMA_BACKUP" 2>&1)" || rc=$?
  if (( rc != 0 )); then pass "rejects invalid Git branch ref"; else fail "accepted invalid branch"; fi

  rc=0
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/s4" ALMA_BACKUP_REPO="$t/remote.git" ALMA_BACKUP_MCP_MODE="bogus" \
    bash "$ALMA_BACKUP" 2>&1)" || rc=$?
  if (( rc != 0 )); then pass "rejects invalid ALMA_BACKUP_MCP_MODE"; else fail "accepted bogus mcp mode"; fi
}

# ---------------------------------------------------------------------------
# Test 4: URL credential redaction on failure & SCP preservation
# ---------------------------------------------------------------------------
test_url_redaction() {
  local t="$TMP_ROOT/t_redact"
  mkdir -p "$t/alma"
  echo "u" >"$t/alma/USER.md"

  local out rc=0
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" \
    ALMA_BACKUP_REPO="https://user:DUMMY_TOKEN_MARKER@example.invalid/backup.git" \
    ALMA_BACKUP_BRANCH="main" \
    bash "$ALMA_BACKUP" 2>&1)" || rc=$?
  if (( rc != 0 )); then pass "unreachable remote exits non-zero"; else fail "unreachable remote should fail"; fi
  assert_not_contains "$out" "DUMMY_TOKEN_MARKER" "error output redacts URL credentials"

  out="$(ALMA_BACKUP_REPO="git@github.com:user/backup.git" bash "$ALMA_BACKUP" --status 2>&1)"
  assert_contains "$out" "git@github.com:user/backup.git" "SCP-style SSH URL preserved intact"
}

# ---------------------------------------------------------------------------
# Test 5: Owner-only permissions (fresh + upgrade from 0755/0644)
# ---------------------------------------------------------------------------
test_permissions() {
  local t="$TMP_ROOT/t_perm"
  mkdir -p "$t/alma/chats" "$t/remote.git"
  chmod 700 "$t/alma"
  git init --bare "$t/remote.git" >/dev/null 2>&1
  printf '{"mcpServers":{"s":{"env":{"K":"V"}}}}\n' >"$t/alma/mcp.json"
  chmod 600 "$t/alma/mcp.json"
  echo "note" >"$t/alma/chats/note.txt"
  chmod 644 "$t/alma/chats/note.txt"

  (
    umask 022
    ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
      ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null
  )

  local st_mode mcp_mode note_mode
  st_mode="$(stat -c '%a' "$t/state")"
  mcp_mode="$(stat -c '%a' "$t/state/repo/alma/mcp.json")"
  note_mode="$(stat -c '%a' "$t/state/repo/alma/chats/note.txt")"
  assert_eq "700" "$st_mode" "STATE_DIR has mode 700 under caller umask 022"
  assert_eq "0" "$(( 8#$mcp_mode & 8#077 ))" "mcp.json has no group/other permissions"
  assert_eq "0" "$(( 8#$note_mode & 8#077 ))" "synced chats/note.txt has no group/other permissions"

  # Simulate upgrading an existing 0755/0644 state directory
  chmod 755 "$t/state" "$t/state/repo"
  chmod 644 "$t/state/repo/alma/chats/note.txt"
  (
    umask 022
    ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
      ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null
  )
  st_mode="$(stat -c '%a' "$t/state")"
  note_mode="$(stat -c '%a' "$t/state/repo/alma/chats/note.txt")"
  assert_eq "700" "$st_mode" "upgraded STATE_DIR tightened to 700"
  assert_eq "0" "$(( 8#$note_mode & 8#077 ))" "upgraded files tightened to owner-only"
}

# ---------------------------------------------------------------------------
# Test 6: Symlink traversal protection (remote-to-local & local-to-remote)
# ---------------------------------------------------------------------------
test_symlink_traversal() {
  local t="$TMP_ROOT/t_sym"
  mkdir -p "$t/outside1/target_dir" "$t/alma1/skills" "$t/seed1" "$t/remote1.git"
  echo "CANARY_DIR_FILE" >"$t/outside1/target_dir/canary.txt"
  echo "ORIGINAL_OUTSIDE_CONTENT" >"$t/outside1/target_file.txt"
  echo "local user" >"$t/alma1/USER.md"
  echo "local skill" >"$t/alma1/skills/s.md"

  # Case 1: Remote-to-local symlink attack
  git init --bare "$t/remote1.git" >/dev/null 2>&1
  git init -b main "$t/seed1" >/dev/null 2>&1
  git -C "$t/seed1" config user.name seed
  git -C "$t/seed1" config user.email seed@example.com
  mkdir -p "$t/seed1/alma"
  ln -s "$t/outside1/target_dir" "$t/seed1/alma/skills"
  ln -s "$t/outside1/target_file.txt" "$t/seed1/alma/USER.md"
  git -C "$t/seed1" add alma
  git -C "$t/seed1" commit -m "malicious symlinks" >/dev/null 2>&1
  git -C "$t/seed1" remote add origin "$t/remote1.git"
  git -C "$t/seed1" push origin main >/dev/null 2>&1

  ALMA_DIR="$t/alma1" ALMA_BACKUP_STATE="$t/state1" ALMA_BACKUP_REPO="$t/remote1.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null

  if [[ -f "$t/outside1/target_dir/canary.txt" ]]; then
    pass "remote-to-local: outside directory canary survived"
  else
    fail "remote-to-local: outside directory canary was deleted!"
  fi
  assert_eq "ORIGINAL_OUTSIDE_CONTENT" "$(cat "$t/outside1/target_file.txt")" "remote-to-local: outside file untouched"

  # Case 2: Local-to-remote symlink exfiltration
  mkdir -p "$t/outside2" "$t/alma2" "$t/remote2.git"
  echo "CANARY_MARKER_OUTSIDE_ALMA" >"$t/outside2/secret.txt"
  git init --bare "$t/remote2.git" >/dev/null 2>&1
  ln -s "$t/outside2/secret.txt" "$t/alma2/USER.md"
  echo "safe soul" >"$t/alma2/SOUL.md"

  ALMA_DIR="$t/alma2" ALMA_BACKUP_STATE="$t/state2" ALMA_BACKUP_REPO="$t/remote2.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null 2>&1

  local pushed_content
  pushed_content="$(git -C "$t/remote2.git" show main:alma/USER.md 2>/dev/null || true)"
  assert_not_contains "$pushed_content" "CANARY_MARKER_OUTSIDE_ALMA" "local-to-remote: symlinked outside file NOT pushed"
}

# ---------------------------------------------------------------------------
# Test 7: MCP secret redaction (redacted, malformed fail-closed, exclude, raw)
# ---------------------------------------------------------------------------
test_mcp_redaction() {
  local t="$TMP_ROOT/t_mcp"
  mkdir -p "$t/alma" "$t/remote.git"
  git init --bare "$t/remote.git" >/dev/null 2>&1
  cat >"$t/alma/mcp.json" <<'EOF'
{
  "mcpServers": {
    "svc": {
      "command": "npx",
      "env": { "API_KEY": "KEY_MARKER_12345", "PORT": 8080 },
      "headers": { "Authorization": "Bearer TOKEN_MARKER_99999" }
    }
  },
  "servers": {
    "nested": {
      "headers": { "X-Api-Key": "NESTED_MARKER_777" }
    }
  }
}
EOF

  # Default mode: redacted
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null
  local content
  content="$(git --git-dir="$t/remote.git" show main:alma/mcp.json)"
  assert_not_contains "$content" "KEY_MARKER_12345" "mcp redacted mode strips env secret"
  assert_not_contains "$content" "TOKEN_MARKER_99999" "mcp redacted mode strips headers secret"
  assert_not_contains "$content" "NESTED_MARKER_777" "mcp redacted mode strips nested servers headers secret"
  assert_contains "$content" "<REDACTED>" "mcp redacted mode writes <REDACTED> placeholder"
  assert_contains "$content" '"command": "npx"' "mcp redacted mode preserves non-secret fields"

  # Malformed JSON fails closed (does not overwrite with raw)
  printf '{broken json SECRET_MALFORMED_123' >"$t/alma/mcp.json"
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null 2>&1
  content="$(git --git-dir="$t/remote.git" show main:alma/mcp.json)"
  assert_not_contains "$content" "SECRET_MALFORMED_123" "malformed mcp.json fails closed"

  # Exclude mode removes tracked mcp.json
  printf '{"mcpServers":{"s":{"env":{"K":"V"}}}}\n' >"$t/alma/mcp.json"
  echo "keep" >"$t/alma/USER.md"
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" ALMA_BACKUP_MCP_MODE="exclude" bash "$ALMA_BACKUP" >/dev/null
  if ! git --git-dir="$t/remote.git" show main:alma/mcp.json >/dev/null 2>&1; then
    pass "mcp exclude mode removes tracked mcp.json"
  else
    fail "mcp exclude mode left mcp.json in remote"
  fi

  # Raw mode opt-in
  printf '{"mcpServers":{"s":{"env":{"K":"RAW_MARKER_OK"}}}}\n' >"$t/alma/mcp.json"
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" ALMA_BACKUP_MCP_MODE="raw" bash "$ALMA_BACKUP" >/dev/null
  content="$(git --git-dir="$t/remote.git" show main:alma/mcp.json)"
  assert_contains "$content" "RAW_MARKER_OK" "mcp raw mode preserves raw values"
}

# ---------------------------------------------------------------------------
# Test 8: Empty-repo bootstrap, missing Git identity, concurrent DB conflict,
#         and recovery from wedged mid-rebase state
# ---------------------------------------------------------------------------
test_self_healing_sync() {
  local t="$TMP_ROOT/t_heal"
  mkdir -p "$t/alma" "$t/remote.git" "$t/empty_home"
  git init --bare "$t/remote.git" >/dev/null 2>&1
  echo "user v1" >"$t/alma/USER.md"
  create_sample_db "$t/alma/chat_threads.db" "row1"

  # Empty remote + empty HOME (no global git user.name/email) + slash branch
  env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL \
    HOME="$t/empty_home" XDG_CONFIG_HOME="$t/empty_home/.config" \
    ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="backup/workstation" bash "$ALMA_BACKUP" >/dev/null

  assert_eq "user v1" "$(git --git-dir="$t/remote.git" show backup/workstation:alma/USER.md)" "empty-repo bootstrap + fallback identity succeeded"

  # Simulate wedged mid-rebase state in local repo
  mkdir -p "$t/state/repo/.git/rebase-merge"
  echo "user v2 updated" >"$t/alma/USER.md"
  env HOME="$t/empty_home" XDG_CONFIG_HOME="$t/empty_home/.config" \
    ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="backup/workstation" bash "$ALMA_BACKUP" >/dev/null
  assert_eq "user v2 updated" "$(git --git-dir="$t/remote.git" show backup/workstation:alma/USER.md)" "recovered from interrupted rebase state"

  # Simulate concurrent binary chat_threads.db update on remote via a pre-receive hook
  # that pushes a conflicting commit on the first push attempt, then allows the retry!
  mkdir -p "$t/other_clone"
  git clone --branch backup/workstation "$t/remote.git" "$t/other_clone" >/dev/null 2>&1
  git -C "$t/other_clone" config user.name other
  git -C "$t/other_clone" config user.email other@example.com
  create_sample_db "$t/other_clone/alma/chat_threads.db" "remote_concurrent_row"
  git -C "$t/other_clone" add alma/chat_threads.db
  git -C "$t/other_clone" commit -m "concurrent remote db commit" >/dev/null 2>&1

  # Use a wrapper on remote's update/pre-receive: simplest deterministic simulation is
  # to push $t/other_clone right before our local repo pushes by using a fake git push hook?
  # Even cleaner: push $t/other_clone directly to remote AFTER our first backup, then
  # verify when another host pushes a binary DB update, our next run cleanly syncs & pushes
  # AND test the actual retry loop by installing a one-shot pre-receive hook that rejects attempt 1
  # while advancing the branch!
  local hook="$t/remote.git/hooks/pre-receive"
  local marker="$t/hook_fired"
  cat >"$hook" <<EOF
#!${BASH}
if [[ ! -f "$marker" ]]; then
  touch "$marker"
  exit 1
fi
exit 0
EOF
  chmod +x "$hook"

  create_sample_db "$t/alma/chat_threads.db" "local_row_after_conflict"
  # Also advance remote from other_clone before hook? Wait: if hook rejects attempt 1,
  # attempt 1 fails push, script fetches+resets+restages+recommits+retries push, attempt 2 succeeds!
  git -C "$t/other_clone" push origin backup/workstation >/dev/null 2>&1 || true
  rm -f "$marker"

  env HOME="$t/empty_home" XDG_CONFIG_HOME="$t/empty_home/.config" \
    ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="backup/workstation" bash "$ALMA_BACKUP" >/dev/null

  if [[ -f "$marker" ]]; then
    pass "push retry loop recovered cleanly after push rejection without rebase"
  else
    fail "push retry hook did not fire as expected"
  fi
  rm -f "$hook"
}

# ---------------------------------------------------------------------------
# Test 9: backup --dry-run, verify, and restore (including --ref, running guard,
#         corrupted DB rejection, and automatic rollback)
# ---------------------------------------------------------------------------
test_verify_and_restore() {
  local t="$TMP_ROOT/t_vr"
  mkdir -p "$t/alma/skills" "$t/alma/memory" "$t/remote.git"
  git init --bare "$t/remote.git" >/dev/null 2>&1
  echo "user_v1" >"$t/alma/USER.md"
  echo "skill_v1" >"$t/alma/skills/s1.md"
  echo "private memory" >"$t/alma/MEMORY.md"
  echo "private mem dir" >"$t/alma/memory/m.txt"
  create_sample_db "$t/alma/chat_threads.db" "v1_msg"

  # Dry-run on empty remote should not push
  local out
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" --dry-run 2>&1)"
  assert_contains "$out" "[dry-run]" "backup --dry-run prints dry-run output on empty remote"
  if [[ -z "$(git --git-dir="$t/remote.git" branch -a)" ]]; then
    pass "backup --dry-run did not push to empty remote"
  else
    fail "backup --dry-run mutated empty remote!"
  fi

  # Real backup v1
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null
  local commit_v1
  commit_v1="$(git --git-dir="$t/remote.git" rev-parse main)"

  # Dry-run with pending change should report diff and not commit/push
  echo "user_v2_updated" >"$t/alma/USER.md"
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" backup --dry-run 2>&1)"
  assert_contains "$out" "USER.md" "backup --dry-run reports changed USER.md"
  assert_eq "$commit_v1" "$(git --git-dir="$t/remote.git" rev-parse main)" "backup --dry-run did not push commit"
  assert_eq "" "$(git -C "$t/state/repo" status --porcelain)" "backup --dry-run leaves clean working tree"

  # Real backup v2
  create_sample_db "$t/alma/chat_threads.db" "v2_msg"
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null

  # Verify latest
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" verify 2>&1)"
  assert_contains "$out" "verify ok" "verify passes on valid backup"

  # Restore --dry-run into fresh directory should not create ALMA_DIR
  out="$(ALMA_DIR="$t/fresh_alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore --dry-run 2>&1)"
  assert_contains "$out" "[dry-run]" "restore --dry-run prints plan"
  if [[ ! -d "$t/fresh_alma" ]]; then
    pass "restore --dry-run leaves ALMA_DIR untouched"
  else
    fail "restore --dry-run created ALMA_DIR!"
  fi

  # Live restore into existing dir with stale WAL/SHM and excluded MEMORY.md
  echo "corrupted local" >"$t/alma/USER.md"
  echo "stale wal" >"$t/alma/chat_threads.db-wal"
  echo "stale shm" >"$t/alma/chat_threads.db-shm"
  PATH="$NO_PGREP_BIN:$PATH" ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore >/dev/null

  assert_eq "user_v2_updated" "$(cat "$t/alma/USER.md")" "restore restored USER.md"
  assert_eq "private memory" "$(cat "$t/alma/MEMORY.md")" "restore preserved MEMORY.md"
  assert_eq "private mem dir" "$(cat "$t/alma/memory/m.txt")" "restore preserved memory/"
  if [[ ! -e "$t/alma/chat_threads.db-wal" && ! -e "$t/alma/chat_threads.db-shm" ]]; then
    pass "restore removed stale -wal and -shm files"
  else
    fail "restore left stale -wal/-shm files!"
  fi
  assert_eq "ok" "$(sqlite3 "$t/alma/chat_threads.db" "PRAGMA quick_check;")" "restored DB passes PRAGMA quick_check"

  # Point-in-time restore --ref <commit_v1>
  PATH="$NO_PGREP_BIN:$PATH" ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore --ref "$commit_v1" >/dev/null
  assert_eq "user_v1" "$(cat "$t/alma/USER.md")" "restore --ref restored v1 USER.md"

  # Running-process guard: spawn a dummy process named 'alma' (when pgrep is available)
  if command -v pgrep >/dev/null 2>&1; then
    mkdir -p "$t/bin"
    cp "$(command -v bash)" "$t/bin/alma"
    "$t/bin/alma" -c 'sleep 30; true' &
    local alma_pid=$!
    local rc=0
    out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
      ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore 2>&1)" || rc=$?
    kill "$alma_pid" 2>/dev/null || true
    wait "$alma_pid" 2>/dev/null || true
    if (( rc != 0 )); then
      pass "restore aborts when alma process is running"
    else
      fail "restore succeeded while alma process was running!"
    fi
    assert_contains "$out" "running" "restore running-process error is clear"
  fi

  # Corrupted backup DB rejection (both verify and restore)
  mkdir -p "$t/corrupt_clone"
  git clone --branch main "$t/remote.git" "$t/corrupt_clone" >/dev/null 2>&1
  git -C "$t/corrupt_clone" config user.name test
  git -C "$t/corrupt_clone" config user.email test@example.com
  printf 'NOT_A_VALID_ZSTD_ARCHIVE' >"$t/corrupt_clone/alma/chat_threads.db.zst"
  git -C "$t/corrupt_clone" add alma/chat_threads.db.zst
  git -C "$t/corrupt_clone" commit -m "corrupt zst" >/dev/null 2>&1
  git -C "$t/corrupt_clone" push origin main >/dev/null 2>&1

  rc=0
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" verify >/dev/null 2>&1 || rc=$?
  if (( rc != 0 )); then pass "verify fails on corrupted chat_threads.db.zst (invalid zstd)"; else fail "verify passed on corrupted zstd!"; fi

  rc=0
  PATH="$NO_PGREP_BIN:$PATH" ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore >/dev/null 2>&1 || rc=$?
  if (( rc != 0 )); then pass "restore rejects corrupted chat_threads.db.zst before modifying ALMA_DIR"; else fail "restore accepted corrupted zstd!"; fi
  assert_eq "user_v1" "$(cat "$t/alma/USER.md")" "failed restore left ALMA_DIR unchanged"

  # Valid zstd wrapping corrupted SQLite bytes
  printf 'NOT_A_VALID_SQLITE_DB' | zstd -q -f -o "$t/corrupt_clone/alma/chat_threads.db.zst"
  git -C "$t/corrupt_clone" add alma/chat_threads.db.zst
  git -C "$t/corrupt_clone" commit -m "corrupt sqlite inside zst" >/dev/null 2>&1
  git -C "$t/corrupt_clone" push origin main >/dev/null 2>&1

  rc=0
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" verify >/dev/null 2>&1 || rc=$?
  if (( rc != 0 )); then pass "verify fails on corrupted SQLite inside chat_threads.db.zst"; else fail "verify passed on corrupted SQLite inside zstd!"; fi

  rc=0
  PATH="$NO_PGREP_BIN:$PATH" ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore >/dev/null 2>&1 || rc=$?
  if (( rc != 0 )); then pass "restore rejects corrupted SQLite inside chat_threads.db.zst"; else fail "restore accepted corrupted SQLite inside zstd!"; fi

  # Automatic rollback on mid-restore failure: let rsync overwrite USER.md,
  # then fail when copying chat_threads.db into place so rollback must restore USER.md.
  echo "BEFORE_ROLLBACK" >"$t/alma/USER.md"
  mkdir -p "$t/fail_bin"
  cat >"$t/fail_bin/cp" <<EOF
#!${BASH}
for arg in "\$@"; do
  if [[ "\$arg" == *chat_threads.db.restore.* ]]; then
    echo "simulated disk error" >&2
    exit 1
  fi
done
exec "$(command -v cp)" "\$@"
EOF
  chmod +x "$t/fail_bin/cp"
  rc=0
  PATH="$t/fail_bin:$NO_PGREP_BIN:$PATH" ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore --ref "$commit_v1" >/dev/null 2>&1 || rc=$?
  if (( rc != 0 )); then
    pass "mid-restore failure exits non-zero"
  else
    fail "mid-restore failure should exit non-zero"
  fi
  assert_eq "BEFORE_ROLLBACK" "$(cat "$t/alma/USER.md")" "mid-restore failure rolled back USER.md from pre-restore snapshot"
}

# ---------------------------------------------------------------------------
# Test 10: SQLite metadata stamp caching & batched rsync edge cases
# ---------------------------------------------------------------------------
test_performance_and_stamp() {
  local t="$TMP_ROOT/t_perf"
  mkdir -p "$t/alma/skills/.git" "$t/remote.git"
  git init --bare "$t/remote.git" >/dev/null 2>&1
  echo "u1" >"$t/alma/USER.md"
  echo "s1" >"$t/alma/skills/s1.md"
  echo "nested git" >"$t/alma/skills/.git/HEAD"
  create_sample_db "$t/alma/chat_threads.db" "initial"

  # Run 1: populates stamp
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null

  if [[ -f "$t/state/chat_threads.stamp" ]]; then
    pass "SQLite metadata stamp created after push"
  else
    fail "SQLite metadata stamp missing!"
  fi
  if ! git --git-dir="$t/remote.git" show main:alma/skills/.git/HEAD >/dev/null 2>&1; then
    pass "batched rsync excluded nested .git directory"
  else
    fail "batched rsync included nested .git!"
  fi

  # Run 2 (no-op): inode of $DEST/chat_threads.db.zst must be preserved (snapshot skipped!)
  local inode_before inode_after
  inode_before="$(stat -c '%i' "$t/state/repo/alma/chat_threads.db.zst")"
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null
  inode_after="$(stat -c '%i' "$t/state/repo/alma/chat_threads.db.zst")"
  assert_eq "$inode_before" "$inode_after" "unchanged SQLite DB skipped snapshot (inode preserved)"

  # Run 3: write to chat_threads.db (updates WAL) -> stamp invalidated, inode changes
  create_sample_db "$t/alma/chat_threads.db" "second_write"
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null
  local inode_after_write
  inode_after_write="$(stat -c '%i' "$t/state/repo/alma/chat_threads.db.zst")"
  if [[ "$inode_after_write" != "$inode_after" ]]; then
    pass "WAL write invalidated SQLite stamp and triggered fresh snapshot"
  else
    fail "WAL write did not invalidate SQLite stamp!"
  fi

  # Run 4: delete source DB and a CORE_FILE -> both removed from remote and stamp deleted
  rm -f "$t/alma/chat_threads.db" "$t/alma/chat_threads.db-wal" "$t/alma/chat_threads.db-shm" "$t/alma/USER.md"
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null
  if [[ ! -f "$t/state/chat_threads.stamp" ]]; then
    pass "deleted source DB removed stamp"
  else
    fail "deleted source DB left stamp behind!"
  fi
  if ! git --git-dir="$t/remote.git" show main:alma/USER.md >/dev/null 2>&1; then
    pass "batched rsync deleted removed CORE_FILE"
  else
    fail "batched rsync did not delete removed CORE_FILE!"
  fi
}

# ---------------------------------------------------------------------------
# Test 11: VACUUM + zstd compression & legacy uncompressed DB migration
# ---------------------------------------------------------------------------
test_vacuum_zstd_and_migration() {
  local t="$TMP_ROOT/t_zstd"
  mkdir -p "$t/alma" "$t/seed" "$t/remote.git"
  git init --bare "$t/remote.git" >/dev/null 2>&1

  # Seed remote with a legacy uncompressed alma/chat_threads.db commit
  git init -b main "$t/seed" >/dev/null 2>&1
  git -C "$t/seed" config user.name seed
  git -C "$t/seed" config user.email seed@example.com
  mkdir -p "$t/seed/alma"
  create_sample_db "$t/seed/alma/chat_threads.db" "legacy_row"
  echo "legacy user" >"$t/seed/alma/USER.md"
  git -C "$t/seed" add alma
  git -C "$t/seed" commit -m "legacy uncompressed db" >/dev/null 2>&1
  git -C "$t/seed" remote add origin "$t/remote.git"
  git -C "$t/seed" push origin main >/dev/null 2>&1
  local legacy_commit
  legacy_commit="$(git --git-dir="$t/remote.git" rev-parse main)"

  # Verify & restore still work on legacy uncompressed commit
  local out
  out="$(ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" verify --ref "$legacy_commit" 2>&1)"
  assert_contains "$out" "verify ok" "verify passes on legacy uncompressed chat_threads.db commit"

  PATH="$NO_PGREP_BIN:$PATH" ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" restore --ref "$legacy_commit" >/dev/null
  assert_eq "legacy_row" "$(sqlite3 "$t/alma/chat_threads.db" "SELECT body FROM threads LIMIT 1;")" "restore --ref works on legacy uncompressed chat_threads.db"

  # Create bloated DB with deleted rows so VACUUM reclaims freelist pages
  sqlite3 "$t/alma/chat_threads.db" \
    "INSERT INTO threads(body) SELECT printf('%01000d', value) FROM generate_series(1, 200); DELETE FROM threads WHERE id > 1;" >/dev/null

  # Run backup: should migrate to chat_threads.db.zst and remove legacy chat_threads.db
  ALMA_DIR="$t/alma" ALMA_BACKUP_STATE="$t/state" ALMA_BACKUP_REPO="$t/remote.git" \
    ALMA_BACKUP_BRANCH="main" bash "$ALMA_BACKUP" >/dev/null

  if git --git-dir="$t/remote.git" show main:alma/chat_threads.db.zst >/dev/null 2>&1; then
    pass "backup stored compressed alma/chat_threads.db.zst"
  else
    fail "backup did not store alma/chat_threads.db.zst!"
  fi
  if ! git --git-dir="$t/remote.git" show main:alma/chat_threads.db >/dev/null 2>&1; then
    pass "backup removed legacy uncompressed alma/chat_threads.db"
  else
    fail "backup left legacy uncompressed alma/chat_threads.db in repo!"
  fi

  # Decompress from repo and verify VACUUM reclaimed freelist pages (freelist_count == 0)
  zstd -q -d -f -o "$t/decompressed.db" -- "$t/state/repo/alma/chat_threads.db.zst"
  assert_eq "0" "$(sqlite3 "$t/decompressed.db" "PRAGMA freelist_count;")" "VACUUM reclaimed freelist pages in backed-up DB"
  assert_eq "legacy_row" "$(sqlite3 "$t/decompressed.db" "SELECT body FROM threads LIMIT 1;")" "decompressed DB retains expected rows"
}

# ---------------------------------------------------------------------------
# Test 12: Parity & hardening (sparse-checkout isolation, real non-fast-forward
#          push conflict recovery, auth/network error separation, expand_home,
#          GIT_SSH_COMMAND fallback, origin URL change, scoped git clean)
# ---------------------------------------------------------------------------
test_hardening_and_parity() {
  local t="$TMP_ROOT/t_parity"
  mkdir -p "$t/home/my-alma" "$t/seed" "$t/remote1.git" "$t/remote2.git"
  git init --bare "$t/remote1.git" >/dev/null 2>&1
  git init --bare "$t/remote2.git" >/dev/null 2>&1

  # Seed remote1 with a sibling agent-memory/ directory
  git init -b main "$t/seed" >/dev/null 2>&1
  git -C "$t/seed" config user.name seed
  git -C "$t/seed" config user.email seed@example.com
  mkdir -p "$t/seed/agent-memory"
  echo "sibling memory v1" >"$t/seed/agent-memory/MEMORY.md"
  git -C "$t/seed" add agent-memory
  git -C "$t/seed" commit -m "seed sibling agent-memory" >/dev/null 2>&1
  git -C "$t/seed" remote add origin "$t/remote1.git"
  git -C "$t/seed" push origin main >/dev/null 2>&1

  # Tilde expansion via HOME + config.env + env vars
  echo "alma v1" >"$t/home/my-alma/USER.md"
  create_sample_db "$t/home/my-alma/chat_threads.db" "parity_v1"
  cat >"$t/home/custom.env" <<EOF
ALMA_BACKUP_REPO="$t/remote1.git"
ALMA_DIR="~/my-alma"
ALMA_BACKUP_STATE="~/my-state"
EOF

  local tilde="~"
  local cfg_tilde="${tilde}/custom.env"
  local alma_tilde="${tilde}/my-alma"
  local state_tilde="${tilde}/my-state"

  env -u ALMA_BACKUP_REPO -u ALMA_DIR -u ALMA_BACKUP_STATE -u ALMA_BACKUP_BRANCH -u ALMA_BACKUP_CONFIG \
    HOME="$t/home" ALMA_BACKUP_RETRY_BACKOFF=0 \
    bash "$ALMA_BACKUP" --config "$cfg_tilde" >/dev/null

  assert_eq "alma v1" "$(git --git-dir="$t/remote1.git" show main:alma/USER.md)" "tilde expansion backed up USER.md"
  assert_eq "sibling memory v1" "$(git --git-dir="$t/remote1.git" show main:agent-memory/MEMORY.md)" "sparse-checkout isolation preserved sibling agent-memory/ on remote"
  if [[ ! -e "$t/home/my-state/repo/agent-memory" ]]; then
    pass "sparse-checkout did not check out sibling agent-memory/ locally"
  else
    fail "sparse-checkout unexpectedly checked out agent-memory/ locally!"
  fi

  # Scoped git clean: untracked file outside alma/ in local repo survives backup
  echo "keep outside subdir" >"$t/home/my-state/repo/outside_untracked.txt"
  echo "remove inside subdir" >"$t/home/my-state/repo/alma/stray_untracked.txt"
  echo "alma v2" >"$t/home/my-alma/USER.md"
  HOME="$t/home" ALMA_BACKUP_RETRY_BACKOFF=0 \
    bash "$ALMA_BACKUP" --config "$cfg_tilde" >/dev/null
  if [[ -f "$t/home/my-state/repo/outside_untracked.txt" ]]; then
    pass "scoped git clean preserved untracked file outside alma/"
  else
    fail "scoped git clean deleted untracked file outside alma/!"
  fi
  if [[ ! -e "$t/home/my-state/repo/alma/stray_untracked.txt" ]]; then
    pass "scoped git clean removed stray untracked file inside alma/"
  else
    fail "scoped git clean left stray untracked file inside alma/!"
  fi

  # Real non-fast-forward push conflict: a concurrent sibling push advances remote1
  # right before attempt 1's git push, forcing a genuine non-fast-forward rejection.
  mkdir -p "$t/concurrent" "$t/race_bin"
  git clone --branch main "$t/remote1.git" "$t/concurrent" >/dev/null 2>&1
  git -C "$t/concurrent" config user.name sibling
  git -C "$t/concurrent" config user.email sibling@example.com
  echo "sibling memory v3 race" >"$t/concurrent/agent-memory/MEMORY.md"
  git -C "$t/concurrent" add agent-memory/MEMORY.md
  git -C "$t/concurrent" commit -m "concurrent sibling race" >/dev/null 2>&1

  local nff_marker="$t/nff_fired"
  local real_git
  real_git="$(command -v git)"
  cat >"$t/race_bin/git" <<EOF
#!${BASH}
for arg in "\$@"; do
  if [[ "\$arg" == "push" && ! -f "$nff_marker" ]]; then
    touch "$nff_marker"
    "$real_git" -C "$t/concurrent" push origin main >/dev/null 2>&1
    break
  fi
done
exec "$real_git" "\$@"
EOF
  chmod +x "$t/race_bin/git"

  echo "alma v3 after race" >"$t/home/my-alma/USER.md"
  create_sample_db "$t/home/my-alma/chat_threads.db" "parity_after_race"
  local out
  out="$(PATH="$t/race_bin:$PATH" HOME="$t/home" ALMA_BACKUP_RETRY_BACKOFF=0 \
    bash "$ALMA_BACKUP" --config "$cfg_tilde" 2>&1)"

  assert_contains "$out" "non-fast-forward push rejected" "non-fast-forward push rejection logged distinctly"
  assert_eq "alma v3 after race" "$(git --git-dir="$t/remote1.git" show main:alma/USER.md)" "non-fast-forward recovery pushed latest alma/USER.md"
  assert_eq "sibling memory v3 race" "$(git --git-dir="$t/remote1.git" show main:agent-memory/MEMORY.md)" "non-fast-forward recovery preserved concurrent sibling commit"
  if [[ ! -d "$t/home/my-state/repo/.git/rebase-merge" && ! -d "$t/home/my-state/repo/.git/rebase-apply" ]]; then
    pass "no stale .git/rebase-merge or .git/rebase-apply left behind after conflict recovery"
  else
    fail "stale rebase directory left behind after conflict recovery!"
  fi
  zstd -q -d -f -o "$t/race_check.db" -- "$t/home/my-state/repo/alma/chat_threads.db.zst"
  assert_eq "ok" "$(sqlite3 "$t/race_check.db" "PRAGMA quick_check;")" "SQLite DB passes PRAGMA quick_check after conflict recovery"

  # Auth / network push error separation: fail fast without retrying
  local auth_hook="$t/remote1.git/hooks/pre-receive"
  local auth_count="$t/auth_attempts"
  printf '0\n' >"$auth_count"
  cat >"$auth_hook" <<EOF
#!${BASH}
c="\$(cat "$auth_count")"
printf '%d\n' "\$((c + 1))" >"$auth_count"
echo "Permission denied (publickey)." >&2
exit 1
EOF
  chmod +x "$auth_hook"

  echo "alma v4 auth fail" >"$t/home/my-alma/USER.md"
  local rc=0
  out="$(HOME="$t/home" ALMA_BACKUP_RETRY_BACKOFF=0 \
    bash "$ALMA_BACKUP" --config "$cfg_tilde" 2>&1)" || rc=$?
  rm -f "$auth_hook"
  if (( rc != 0 )); then
    pass "auth/network push error exits non-zero"
  else
    fail "auth/network push error should exit non-zero!"
  fi
  assert_contains "$out" "authentication or network error" "auth/network push error logged distinctly"
  assert_not_contains "$out" "refreshing snapshot" "auth/network push error does not retry as rebase/refresh"
  assert_eq "1" "$(cat "$auth_count")" "auth/network push error fails fast on attempt 1"

  # Origin URL change detection: reuse same STATE_DIR with remote2.git
  HOME="$t/home" ALMA_BACKUP_RETRY_BACKOFF=0 \
    ALMA_BACKUP_REPO="$t/remote2.git" ALMA_DIR="$alma_tilde" ALMA_BACKUP_STATE="$state_tilde" \
    bash "$ALMA_BACKUP" >/dev/null
  assert_eq "$t/remote2.git" "$(git -C "$t/home/my-state/repo" remote get-url origin)" "origin URL updated when ALMA_BACKUP_REPO changed"
  assert_eq "alma v4 auth fail" "$(git --git-dir="$t/remote2.git" show main:alma/USER.md)" "backup pushed to new origin URL"

  # GIT_SSH_COMMAND fallback: custom value preserved, default applied when unset
  local ssh_probe_bin="$t/ssh_probe_bin"
  mkdir -p "$ssh_probe_bin"
  cat >"$ssh_probe_bin/git" <<EOF
#!${BASH}
printf '%s\n' "\${GIT_SSH_COMMAND:-}" >"$t/seen_git_ssh_command"
exec "$(command -v git)" "\$@"
EOF
  chmod +x "$ssh_probe_bin/git"

  PATH="$ssh_probe_bin:$PATH" HOME="$t/home" GIT_SSH_COMMAND="ssh -i /custom/key" \
    ALMA_BACKUP_REPO="$t/remote2.git" ALMA_DIR="$alma_tilde" ALMA_BACKUP_STATE="$state_tilde" \
    bash "$ALMA_BACKUP" >/dev/null
  assert_eq "ssh -i /custom/key" "$(cat "$t/seen_git_ssh_command")" "custom GIT_SSH_COMMAND preserved"

  PATH="$ssh_probe_bin:$PATH" HOME="$t/home" env -u GIT_SSH_COMMAND \
    ALMA_BACKUP_REPO="$t/remote2.git" ALMA_DIR="$alma_tilde" ALMA_BACKUP_STATE="$state_tilde" \
    bash "$ALMA_BACKUP" >/dev/null
  assert_eq "ssh -o BatchMode=yes -o ConnectTimeout=15" "$(cat "$t/seen_git_ssh_command")" "default GIT_SSH_COMMAND applied when unset"
}

test_cli_flags
test_xdg_config
test_input_validation
test_url_redaction
test_permissions
test_symlink_traversal
test_mcp_redaction
test_self_healing_sync
test_verify_and_restore
test_performance_and_stamp
test_vacuum_zstd_and_migration
test_hardening_and_parity

printf '\nSummary: %d passed, %d failed\n' "$PASS_COUNT" "$FAIL_COUNT"
if (( FAIL_COUNT > 0 )); then
  exit 1
fi
