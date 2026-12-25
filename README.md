# alma.nix

A standalone Nix flake for installing **Alma** (the AI agent CLI and desktop GUI) and running automated Git backups of your Alma data (`alma-backup`).

## What's Included

| Package | Supported Platforms | Description |
| --- | --- | --- |
| `alma` | `x86_64-linux` | Full Alma installation providing both the `alma` CLI and the `alma-desktop` GUI application. |
| `alma-desktop` | `x86_64-linux` | Launcher package that exposes only the `alma-desktop` GUI entry point along with desktop icons and metadata. |
| `alma-backup` | `x86_64-linux`, `aarch64-linux`, `x86_64-darwin`, `aarch64-darwin` | Utility that backs up your Alma configuration, skills, and chat database to a Git repository. |
| `default` | All supported platforms above | Resolves to `alma` on `x86_64-linux`, and to `alma-backup` on `aarch64-linux`, `x86_64-darwin`, and `aarch64-darwin`. |

> **Platform note:** Upstream Alma desktop binaries are only packaged for `x86_64-linux`. On `aarch64-linux` and macOS (`x86_64-darwin`, `aarch64-darwin`), this flake provides `alma-backup`.

## Quick Start

### Prerequisites

- [Nix](https://nixos.org/download/) with flakes enabled (`experimental-features = nix-command flakes`).

> **Tip:** Examples below use `git+https://github.com/lynimbus/alma.nix` instead of `github:lynimbus/alma.nix` to avoid anonymous GitHub API rate limits.

### Install and Run Alma (`x86_64-linux`)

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

### Install and Run `alma-backup` (All Supported Platforms)

Install `alma-backup` into your user profile on Linux or macOS:

```bash
nix profile install git+https://github.com/lynimbus/alma.nix#alma-backup
```

Or run it directly without installing (after completing the [Backup Prerequisites](#prerequisites-before-your-first-backup)):

```bash
ALMA_BACKUP_REPO="git@github.com:your-user/backup.git" \
  nix run git+https://github.com/lynimbus/alma.nix#alma-backup
```

## Home Manager Integration

`homeManagerModules.default` provides the `programs.alma` module for declarative installation, desktop autostart on Linux, and scheduled daily backups via a systemd user timer on Linux.

```nix
{
  inputs.alma-nix = {
    # `git+https` rather than `github:`: avoids anonymous api.github.com rate limits.
    url = "git+https://github.com/lynimbus/alma.nix";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = { nixpkgs, home-manager, alma-nix, ... }: {
    # Inside your Home Manager configuration:
    imports = [ alma-nix.homeManagerModules.default ];

    programs.alma = {
      enable = true; # x86_64-linux only; leave false on macOS / aarch64-linux
      backup = {
        enable = true;
        repo = "git@github.com:your-user/backup.git";
        calendar = "*-*-* 04:30:00";
      };
    };
  };
}
```

### Home Manager Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `programs.alma.enable` | `bool` | `false` | Install Alma (`alma` CLI and `alma-desktop` GUI). |
| `programs.alma.package` | `package` | `pkgs.alma` (or flake `packages.${system}.alma`) | The Alma package to install. |
| `programs.alma.autostart.enable` | `bool` | `true` | Install an XDG autostart entry (`~/.config/autostart/com.yetone.alma.desktop`) that launches `alma-desktop --mygo-opened-at-login` on Linux when `programs.alma.enable = true`. |
| `programs.alma.backup.enable` | `bool` | `false` | Install `alma-backup` and, on Linux, configure the `alma-backup` systemd user service and timer. |
| `programs.alma.backup.package` | `package` | `pkgs.alma-backup` (or flake `packages.${system}.alma-backup`) | The `alma-backup` package to install. |
| `programs.alma.backup.repo` | `string` | `""` | **Required when `backup.enable = true`.** Git repository URL used by `alma-backup` (e.g., `git@github.com:your-user/backup.git`). |
| `programs.alma.backup.branch` | `string` | `"main"` | Git branch to sync backups to. |
| `programs.alma.backup.almaDir` | `null` or `string` | `null` | Optional override for `ALMA_DIR` passed to `alma-backup`. |
| `programs.alma.backup.stateDir` | `null` or `string` | `null` | Optional override for `ALMA_BACKUP_STATE` passed to `alma-backup`. |
| `programs.alma.backup.calendar` | `string` | `"*-*-* 04:30:00"` | Systemd `OnCalendar` schedule for the backup timer (Linux only). |
| `programs.alma.backup.randomizedDelaySec` | `string` | `"10min"` | Systemd `RandomizedDelaySec` jitter for the backup timer (Linux only). |

### Important Home Manager Notes

- **Autostart is enabled by default on Linux:** When `programs.alma.enable = true` on Linux, `programs.alma.autostart.enable` defaults to `true`. Set `programs.alma.autostart.enable = false;` if you prefer to launch Alma manually.
- **`backup.repo` is mandatory when backups are enabled:** Home Manager enforces an assertion that `programs.alma.backup.repo` is non-empty whenever `programs.alma.backup.enable = true`.
- **Systemd timers are Linux-only:** On Linux, `programs.alma.backup.enable = true` creates `alma-backup.service` (retrying on failure after `10min`, up to 3 times per 2 hours) and `alma-backup.timer` with `Persistent = true` so missed runs catch up after sleep or shutdown. On macOS, `programs.alma.backup.enable = true` installs the `alma-backup` binary into `home.packages` without creating a scheduler; schedule it with `launchd` or `cron` if desired.
- **Overlay:** `overlays.default` exposes `pkgs.alma-backup` on all supported systems, plus `pkgs.alma` and `pkgs.alma-desktop` on `x86_64-linux`.

## Backup Setup (`alma-backup`)

`alma-backup` maintains a sparse Git checkout of the `alma/` subdirectory in your backup repository, copies a curated set of Alma files, exports a consistent SQLite snapshot of `chat_threads.db`, and pushes a timestamped commit only when changes are detected.

### Prerequisites Before Your First Backup

Before enabling the timer or running `alma-backup`, make sure all four prerequisites are in place:

1. **Non-interactive SSH access (`BatchMode=yes`):**
   `alma-backup` runs Git with `GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=15"` so unattended runs fail fast instead of hanging on a password or host-key prompt. Ensure your SSH key works without interactive prompts (and is reachable by your systemd user session on Linux) and that your Git host is already in `~/.ssh/known_hosts`. Test with:
   ```bash
   ssh -o BatchMode=yes -T git@github.com
   ```
2. **An existing Alma data directory (`ALMA_DIR`):**
   `alma-backup` exits with an error if `ALMA_DIR` (default: `${XDG_CONFIG_HOME:-$HOME/.config}/alma`) does not exist. Launch Alma at least once so it creates its data directory, or set `ALMA_DIR` / `programs.alma.backup.almaDir` to your existing directory.
3. **A pre-initialized remote Git repository and branch:**
   `alma-backup` clones with `--branch "$BRANCH" --single-branch`, which fails if the remote repository is completely empty or the target branch does not exist yet. Create at least one initial commit on your target branch (default: `main`) before the first run.
4. **Configured Git author identity:**
   `alma-backup` runs `git commit` using your Git identity. Make sure `user.name` and `user.email` are set:
   ```bash
   git config --global user.name "Your Name"
   git config --global user.email "you@example.com"
   ```

### Environment Variables

When running `alma-backup` manually (or scheduling it outside Home Manager), configure it with these environment variables:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ALMA_BACKUP_REPO` | Yes | *(none)* | Git repository URL (for example, `git@github.com:your-user/backup.git`). |
| `ALMA_BACKUP_BRANCH` | No | `main` | Target Git branch in the backup repository. |
| `ALMA_DIR` | No | `${XDG_CONFIG_HOME:-$HOME/.config}/alma` | Source Alma data directory to back up. |
| `ALMA_BACKUP_STATE` | No | `${XDG_STATE_HOME:-$HOME/.local/state}/alma-backup` | Local state directory storing the sparse Git checkout (`repo/`) and concurrency lockfile (`lock`). |

### Verify Backups Manually

Run `alma-backup` once manually before relying on automatic runs to catch SSH, branch, or Git identity issues immediately:

```bash
ALMA_BACKUP_REPO="git@github.com:your-user/backup.git" \
ALMA_BACKUP_BRANCH="main" \
alma-backup
```

On Linux with Home Manager enabled, you can also trigger and inspect the systemd user service directly:

```bash
systemctl --user start alma-backup.service
journalctl --user -u alma-backup.service -n 50 --no-pager
systemctl --user list-timers alma-backup.timer
```

### What Gets Backed Up (and What Is Excluded)

`alma-backup` uses Git sparse checkout targeting only the `alma/` subdirectory of your backup repository, so it can safely share a repository with other backups without touching unrelated folders.

- **Synced files (`CORE_FILES`):**
  `USER.md`, `SOUL.md`, `HEARTBEAT.md`, `mcp.json`
- **Synced directories (`CORE_DIRS`):**
  `skills/`, `people/`, `plugins/`, `selfies/`, `cron/`, `personal/`, `groups/`, `chats/`, `attachments/`
  *(Nested `.git` directories inside these folders are excluded so backups never create broken Git submodules/gitlinks.)*
- **SQLite database snapshot:**
  `chat_threads.db` is exported using SQLite's online `.backup` command (with a 10-second busy timeout) into a temporary file, verified with `PRAGMA quick_check;`, and atomically moved into `alma/chat_threads.db`. This avoids corrupt backups from copying live WAL/SHM files.
- **Excluded files:**
  - Logs, caches, cookies, temporary files, and raw SQLite `-wal`/`-shm` files are excluded by the explicit whitelist.
  - `MEMORY.md` and `memory/` are intentionally excluded because memory files are typically managed and synced separately (for example, in a dedicated notes or memory repository), avoiding duplicate history and merge conflicts.
- **Safety and retries:**
  `alma-backup` acquires a non-blocking `flock` lock at `$ALMA_BACKUP_STATE/lock` so overlapping runs exit cleanly, skips creating empty commits when nothing changed, and retries failed pushes up to 3 times by fetching and rebasing onto `origin/$ALMA_BACKUP_BRANCH`.

### Troubleshooting

| Symptom / Error | Cause & Fix |
| --- | --- |
| `alma-backup: ALMA_BACKUP_REPO must be set` | Set `ALMA_BACKUP_REPO` in your shell, or set `programs.alma.backup.repo` in Home Manager. |
| `alma-backup: source directory not found: ...` | Launch Alma once to create `~/.config/alma`, or set `ALMA_DIR` / `programs.alma.backup.almaDir` to the right path. |
| `Remote branch main not found in upstream origin` | The backup repository is empty or uses a different branch name. Push an initial commit to the branch, or set `ALMA_BACKUP_BRANCH` / `programs.alma.backup.branch`. |
| `Permission denied (publickey)` or `Host key verification failed` | `BatchMode=yes` disables interactive SSH prompts. Verify `ssh -o BatchMode=yes -T <git-host>` succeeds and ensure the systemd user environment can access your SSH key. |
| `Author identity unknown` during `git commit` | Configure Git `user.name` and `user.email` with `git config --global`. |
| `alma-backup: another instance is already running` | Another backup process currently holds `$ALMA_BACKUP_STATE/lock`; wait for it to finish. |

## Maintainer Notes

### Packaging Details

- **`pkgs/alma.nix` (`alma`):** Packages the upstream `x86_64-linux` zip archive, wraps `alma-desktop` with `grim` and `wtype` on `PATH`, applies a dual `patchelf` fixup (`autoPatchelfHook` for the Node runtime and native addons, and `patchelfUnstable` for the Go desktop shell), and runs `installCheckPhase` self-tests to verify both binaries, the CLI, and bundled `@mozilla/readability`.
- **`pkgs/alma-desktop.nix` (`alma-desktop`):** Thin wrapper around `alma` that exposes `alma-desktop` as `meta.mainProgram` along with `.desktop`, icon, and license files.

### Release Pinning & Auto-Update

`pkgs/alma.nix` pins the exact desktop `version` and SRI `hash` against the immutable GitHub Release archive URL (`https://github.com/yetone/alma-releases/releases/download/v<version>/alma-<version>-linux-x64.zip`). `flake.nix` only depends on `nixpkgs` (no floating `latest-linux.yml` input), so local evaluations and rebuilds never break when upstream overwrites its updater feed.

- **Automated daily bump:** `.github/workflows/update.yml` runs daily (and via `workflow_dispatch`), queries `yetone/alma-releases` for the latest stable desktop tag matching `^v0\.4\.[0-9]+$` with a `linux-x64.zip` asset, updates `version` and `hash` in `pkgs/alma.nix`, verifies with `nix build .#alma` and `nix flake check`, and pushes a linear commit to `main`.
- **Manual local bump:** Use `nix-update` with `--version-regex` to restrict updates to desktop `v0.4.x` tags (upstream shares `yetone/alma-releases` with mobile releases):

```bash
nix-update --flake alma --version-regex='^v(0\.4\.[0-9]+)$' --build
```

### Local Verification

```bash
nix build .#alma
nix flake check
```
