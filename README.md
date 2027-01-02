# alma.nix

A standalone Nix flake for installing **Alma** (the AI agent CLI and desktop GUI) and running automated Git backups of your Alma data (`alma-backup`).

## What's Included

| Package | Supported Platforms | Description |
| --- | --- | --- |
| `alma` | `x86_64-linux`, `aarch64-linux`, `x86_64-darwin`, `aarch64-darwin` | Full Alma installation providing both the `alma` CLI and the `alma-desktop` GUI application (with `extraEnv` and `extraArgs` override support). |
| `alma-desktop` | `x86_64-linux`, `aarch64-linux`, `x86_64-darwin`, `aarch64-darwin` | Launcher package that exposes the `alma-desktop` GUI entry point along with desktop icons, metadata, and macOS `Applications/Alma.app`. |
| `alma-backup` | `x86_64-linux`, `aarch64-linux`, `x86_64-darwin`, `aarch64-darwin` | Utility to back up, verify, and restore your Alma configuration, skills, and compressed chat database (`chat_threads.db.zst`) via Git. |
| `default` | All supported platforms above | Resolves to `alma`. |

## Quick Start

### Prerequisites

- [Nix](https://nixos.org/download/) with flakes enabled (`experimental-features = nix-command flakes`).

> **Tip:** Examples below use `git+https://github.com/lynimbus/alma.nix` instead of `github:lynimbus/alma.nix` to avoid anonymous GitHub API rate limits.

### Install and Run Alma

Try Alma without installing it permanently:

```bash
# Run the CLI
nix run git+https://github.com/lynimbus/alma.nix -- --help

# Launch the desktop GUI
nix run git+https://github.com/lynimbus/alma.nix#alma-desktop
```

Install Alma into your user profile (provides both `alma` and `alma-desktop` on your `PATH`):

```bash
nix profile install git+https://github.com/lynimbus/alma.nix
```

Verify the installation and initialize your local Alma data directory (`~/.config/alma` by default):

```bash
alma --version
alma-desktop
```

You can also customize the `alma-desktop` wrapper via `.override`:

```nix
pkgs.alma.override {
  extraEnv = { WEBKIT_DISABLE_DMABUF_RENDERER = "1"; };
  extraArgs = [ "--disable-gpu" ];
}
```

### Install and Run `alma-backup`

Install `alma-backup` into your user profile on Linux or macOS:

```bash
nix profile install git+https://github.com/lynimbus/alma.nix#alma-backup
```

Or run it directly without installing:

```bash
ALMA_BACKUP_REPO="git@github.com:your-user/backup.git" \
  nix run git+https://github.com/lynimbus/alma.nix#alma-backup
```

## Home Manager Integration

`homeManagerModules.default` provides the `programs.alma` module for declarative installation, desktop autostart on Linux, declarative/mutable MCP server configuration, and scheduled daily backups via `systemd` (Linux) or `launchd` (macOS).

```nix
{
  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    alma-nix.url = "git+https://github.com/lynimbus/alma.nix";
  };

  outputs = { alma-nix, ... }: {
    imports = [ alma-nix.homeManagerModules.default ];

    nixpkgs.overlays = [ alma-nix.overlays.default ];

    programs.alma = {
      enable = true;
      backup = {
        enable = true;
        repo = "git@github.com:your-user/backup.git";
      };
    };
  };
}
```

### Home Manager Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `programs.alma.enable` | `bool` | `false` | Install Alma (`alma` CLI and `alma-desktop` GUI) and manage Alma config. |
| `programs.alma.package` | `null` or `package` | `pkgs.alma` (or flake `packages.${system}.alma`) | The Alma package to install. Set to `null` for config-only management. |
| `programs.alma.autostart.enable` | `bool` | `true` | Install an XDG autostart entry (`~/.config/autostart/com.yetone.alma.desktop`) on Linux when `programs.alma.enable = true` and `package != null`. |
| `programs.alma.mcpServers` | `attrsOf json` | `{ }` | Declarative MCP server definitions to merge into Alma's `mcp.json`. |
| `programs.alma.enableMcpIntegration` | `bool` | `false` | Integrate shared MCP definitions from `programs.mcp.servers` (`programs.alma.mcpServers` takes precedence). |
| `programs.alma.mutableMcpConfig` | `bool` | `true` | Merge declarative MCP servers into a mutable `mcp.json` via an activation script (preserving unmanaged keys) instead of linking an immutable Nix store file. |
| `programs.alma.backup.enable` | `bool` | `false` | Install `alma-backup` and configure scheduled daily backups (`systemd` on Linux, `launchd` on macOS). |
| `programs.alma.backup.package` | `null` or `package` | `pkgs.alma-backup` (or flake `packages.${system}.alma-backup`) | The `alma-backup` package to install. |
| `programs.alma.backup.repo` | `string` | `""` | **Required when `backup.enable = true`.** Git repository URL (must not embed credentials in the URL). |
| `programs.alma.backup.branch` | `string` | `"main"` | Git branch to sync backups to. |
| `programs.alma.backup.almaDir` | `null` or `string` | `null` | Optional override for `ALMA_DIR` passed to `alma-backup`. |
| `programs.alma.backup.stateDir` | `null` or `string` | `null` | Optional override for `ALMA_BACKUP_STATE` passed to `alma-backup`. |
| `programs.alma.backup.calendar` | `string` | `"*-*-* 04:30:00"` | Systemd `OnCalendar` schedule for the backup timer (Linux only). |
| `programs.alma.backup.randomizedDelaySec` | `string` | `"10min"` | Systemd `RandomizedDelaySec` jitter for the backup timer (Linux only). |
| `programs.alma.backup.launchd.calendarInterval` | `attrsOf int` or list | `{ Hour = 4; Minute = 30; }` | macOS `launchd` `StartCalendarInterval` schedule. |
| `programs.alma.backup.launchd.standardOutPath` | `null` or `string` | `null` | Optional `StandardOutPath` log file for the macOS `launchd` agent. |
| `programs.alma.backup.launchd.standardErrorPath` | `null` or `string` | `null` | Optional `StandardErrorPath` log file for the macOS `launchd` agent. |

### Important Home Manager Notes

- **Autostart is enabled by default on Linux:** Set `programs.alma.autostart.enable = false;` if you prefer to launch Alma manually.
- **`backup.repo` validation:** Home Manager asserts that `backup.repo` is non-empty and does not embed credentials (`user:pass@host`) in the URL, since service definitions live in the world-readable Nix store.
- **Hardened scheduling:** On Linux, `alma-backup.service` runs with `UMask = "0077"` and `NoNewPrivileges = true`, and `alma-backup.timer` sets `Persistent = true` to catch up on missed runs. On macOS, `launchd.agents.alma-backup` runs with `Umask = 63` (`0077`) and `ProcessType = "Background"`.
- **Overlay:** `overlays.default` exposes `pkgs.alma`, `pkgs.alma-desktop`, and `pkgs.alma-backup` on all supported systems.

## Backup Setup (`alma-backup`)

`alma-backup` maintains a sparse Git checkout of the `alma/` subdirectory in your backup repository, copies a curated set of Alma files, exports a `VACUUM`-compacted and `zstd`-compressed SQLite snapshot (`chat_threads.db.zst`), and pushes a timestamped commit only when changes are detected. It also provides `verify` and `restore` workflows.

### Prerequisites Before Your First Backup

1. **Non-interactive SSH access (`BatchMode=yes`):**
   `alma-backup` runs Git with `GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=15"` so unattended runs fail fast instead of hanging on prompts. Verify with:
   ```bash
   ssh -o BatchMode=yes -T git@github.com
   ```
2. **An existing Alma data directory (`ALMA_DIR`):**
   Launch Alma at least once so it creates `~/.config/alma`, or set `ALMA_DIR` / `programs.alma.backup.almaDir`.
3. **A reachable Git remote:**
   Empty repositories and new branches are bootstrapped automatically on the first run; if Git `user.name`/`user.email` are unset, `alma-backup` falls back to `alma-backup <alma-backup@localhost>`.

### Commands, Flags & Configuration

```bash
alma-backup [backup|verify|restore] [--dry-run] [--status] [--config <path>] [--ref <commit>] [-h|--help]
```

Configuration can be provided via `${XDG_CONFIG_HOME:-$HOME/.config}/alma-backup/config.env` (safe `KEY=VALUE` parser with no shell evaluation) or environment variables (which override the config file):

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ALMA_BACKUP_REPO` | Yes | *(none)* | Git repository URL (for example, `git@github.com:your-user/backup.git`). |
| `ALMA_BACKUP_BRANCH` | No | `main` | Target Git branch in the backup repository. |
| `ALMA_DIR` | No | `${XDG_CONFIG_HOME:-$HOME/.config}/alma` | Source Alma data directory. |
| `ALMA_BACKUP_STATE` | No | `${XDG_STATE_HOME:-$HOME/.local/state}/alma-backup` | Local state directory storing `repo/`, `lock`, and `chat_threads.stamp`. |
| `ALMA_BACKUP_MCP_MODE` | No | `redacted` | How `mcp.json` is backed up: `redacted` (recursively redacts string values in `env`/`headers`, failing closed on invalid JSON), `exclude`, or `raw`. |
| `ALMA_BACKUP_CONFIG` | No | `${XDG_CONFIG_HOME:-$HOME/.config}/alma-backup/config.env` | Path to `config.env`. |

### Verify & Restore Workflows

```bash
# Preview changes without committing or pushing
alma-backup --dry-run

# Verify remote snapshot integrity (decompresses and runs PRAGMA quick_check)
alma-backup verify

# Preview or perform a safe restore (guards against running Alma, saves pre-restore snapshot, rolls back on error)
alma-backup restore --dry-run
alma-backup restore [--ref <commit>]
```

On Linux with Home Manager enabled, you can also trigger and inspect the systemd user service directly:

```bash
systemctl --user start alma-backup.service
journalctl --user -u alma-backup.service -n 50 --no-pager
systemctl --user list-timers alma-backup.timer
```

### What Gets Backed Up (and What Is Excluded)

`alma-backup` uses Git sparse checkout targeting only the `alma/` subdirectory, enforces `core.symlinks=false` and `0700`/`0600` owner-only permissions, and skips symlinked source paths.

- **Synced files (`CORE_FILES`):** `USER.md`, `SOUL.md`, `HEARTBEAT.md` (plus `mcp.json` per `ALMA_BACKUP_MCP_MODE`).
- **Synced directories (`CORE_DIRS`):** `skills/`, `people/`, `plugins/`, `selfies/`, `cron/`, `personal/`, `groups/`, `chats/`, `attachments/` *(nested `.git` directories are excluded)*.
- **SQLite database snapshot (`chat_threads.db.zst`):**
  `chat_threads.db` is exported via SQLite's online `.backup` API (10s busy timeout), compacted with `VACUUM`, verified with `PRAGMA quick_check;`, and compressed with `zstd` to `alma/chat_threads.db.zst` (removing any legacy uncompressed `alma/chat_threads.db`). A metadata stamp (`chat_threads.stamp`) skips redundant snapshots when neither the DB nor WAL has changed. `verify` and `restore` also retain read compatibility with historical uncompressed `chat_threads.db` commits.
- **Excluded files:** Logs, caches, cookies, raw SQLite `-wal`/`-shm` files, and `MEMORY.md` / `memory/` (which are typically managed and synced separately).
- **Safety and retries:** Acquires a non-blocking `flock` lock at `$ALMA_BACKUP_STATE/lock`, skips empty commits, and retries rejected pushes up to 3 times by fetching, resetting, and re-staging cleanly without force-pushing.

### Troubleshooting

| Symptom / Error | Cause & Fix |
| --- | --- |
| `alma-backup: ALMA_BACKUP_REPO must be set` | Set `ALMA_BACKUP_REPO` in your shell, in `config.env`, or via `programs.alma.backup.repo` in Home Manager. |
| `alma-backup: source directory not found: ...` | Launch Alma once to create `~/.config/alma`, or set `ALMA_DIR` / `programs.alma.backup.almaDir`. |
| `Permission denied (publickey)` or `Host key verification failed` | `BatchMode=yes` disables interactive SSH prompts. Verify `ssh -o BatchMode=yes -T <git-host>` succeeds and is reachable from your service session. |
| `alma-backup: cannot restore while alma or alma-desktop is running` | Stop Alma before running `alma-backup restore`. |
| `alma-backup: another instance is already running` | Another backup process holds `$ALMA_BACKUP_STATE/lock`; wait for it to finish. |

## Maintainer Notes

### Packaging Details

- **`pkgs/alma.nix` (`alma`):** Packages immutable upstream GitHub Release archives across `x86_64-linux`, `aarch64-linux`, `x86_64-darwin`, and `aarch64-darwin`, exposes centralized `passthru.release` metadata, supports `extraEnv`/`extraArgs` overrides, applies scoped two-pass `patchelf` fixups on Linux (`autoPatchelfHook` on `alma-server` and `patchelfUnstable` on `alma`), wraps Linux `alma-desktop` with `grim`/`wtype`, and runs `installCheckPhase` self-tests.
- **`pkgs/alma-desktop.nix` (`alma-desktop`):** Thin wrapper around `alma` exposing `alma-desktop` as `meta.mainProgram`, desktop/icon/license files, and macOS `Applications/Alma.app`.

### Release Pinning, CI & Auto-Update

`pkgs/alma.nix` pins the exact desktop `version` and per-platform SRI hashes against immutable GitHub Release archive URLs. `flake.nix` depends only on `nixpkgs`.

- **Automated release PRs:** `.github/workflows/update.yml` checks `yetone/alma-releases` every 2 hours (and via `workflow_dispatch`) for strictly newer desktop tags matching `^v([0-9]+\.[0-9]+\.[0-9]+)$` with all 4 platform archives, retrying transient network errors with backoff. An isolated read-only job updates `version` and all 4 platform SRI hashes in `pkgs/alma.nix` and verifies `.#alma`, `.#alma-desktop`, and `nix flake check -L` (manual `workflow_dispatch` runs also execute build verification even when already up to date), and a separate `publish` job opens or updates the `chore/update-alma` PR targeting `main`.
- **Release PR authentication:** PRs opened with `secrets.GITHUB_TOKEN` fail with HTTP 403 unless Actions PR creation is enabled and still do not trigger `.github/workflows/ci.yml` on `pull_request`. Configure a scoped credential on `lynimbus/alma.nix` with least-privilege repository permissions (**Contents: Read and write** and **Pull requests: Read and write**). Only the `publish` job can access these credentials (`check` and `verify` stay read-only):
  1. **GitHub App (recommended, primary):** Create a GitHub App installed only on `lynimbus/alma.nix` with `Contents: Read and write` and `Pull requests: Read and write`, then set repository variable `RELEASE_APP_ID` (App Client ID or App ID) and repository secret `RELEASE_APP_PRIVATE_KEY` (PEM private key).
  2. **Fine-grained PAT (alternative):** Create a fine-grained personal access token scoped only to `lynimbus/alma.nix` with `Contents: Read and write` and `Pull requests: Read and write`, then store it in repository secret `RELEASE_PR_TOKEN`.
  3. **Fallback behavior:** If neither GitHub App credentials nor `secrets.RELEASE_PR_TOKEN` are configured, `publish` falls back to `secrets.GITHUB_TOKEN`. If token minting or PR creation fails (for example, HTTP 403 or an expired token), the workflow writes setup and remediation instructions to the job step summary.
- **Pull request & `main` CI:** `.github/workflows/ci.yml` runs `nix flake check -L` and builds `.#alma`, `.#alma-desktop`, and `.#alma-backup` on `ubuntu-latest` with Magic Nix Cache (also runnable on demand via `workflow_dispatch`), with optional Cachix push on `main` when `vars.CACHIX_CACHE_NAME` and `secrets.CACHIX_AUTH_TOKEN` are configured. (Note: overriding `inputs.nixpkgs.follows = "nixpkgs"` in consumer flakes may reduce binary cache hit rates when your `nixpkgs` revision differs from this flake's `flake.lock`.)
- **Manual local bump:** Use `nix-update` with `--version-regex` to restrict updates to stable desktop `vX.Y.Z` tags (ignoring mobile `android-v*` and prerelease tags):
  ```bash
  nix-update --flake alma --version-regex='^v([0-9]+\.[0-9]+\.[0-9]+)$' --build
  ```

### Local Verification

```bash
nix fmt
nix flake check -L
nix build .#alma -L
nix build .#alma-desktop -L
nix build .#alma-backup -L
bash pkgs/alma-backup/test.sh
```
