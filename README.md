# alma.nix

Standalone Nix flake for packaging **Alma**, daily backups (`alma-backup`), and the tiered hot/cold memory engine (`alma-memory`).

## Packages

- `alma` (`x86_64-linux`): Alma CLI (`alma`) and GUI (`alma-desktop`) with `grim`/`wtype` runtime dependencies and `passthru.bump`.
- `alma-desktop` (`x86_64-linux`): Desktop GUI entry point (`meta.mainProgram = "alma-desktop"`).
- `alma-backup`: Incremental whitelist sync + `sqlite3 .backup` snapshot to Git (`ALMA_BACKUP_REPO`, `ALMA_BACKUP_BRANCH`). Excludes nested `.git` directories inside `memory/`.
- `alma-memory`: Zero-dependency Node 24 ESM tiered memory engine (`alma-memory` CLI + `alma-memory-mcp` stdio MCP server):
  - **Hot Layer (Letta Code Memory Blocks + MemFS + Temporal Validity)**: Ultra-thin Markdown blocks under `~/.config/alma/memory/system/{profile,preferences,decisions,working_state}.md` tracked by Git (auto-commit on every update, `history` & non-destructive `rollback`), mandatory ISO-8601 timestamps with `[valid_from, valid_until)` validity intervals and supersession conflict isolation (`key` overwrite, `supersedes`, `retire`, `--as-of` point-in-time projection), automatic staleness/expiry/budget sinking into `memory/archive/*.md`, compiled into `~/.config/alma/MEMORY.md` with natural-use injection instructions.
  - **Cold Layer (Lossless Archive + FTS5 + Obelisk Federation + Virtual Log FS + Relevance Selector)**: Uses Node 24 built-in `node:sqlite` + FTS5 (`~/.local/state/alma-memory/archive.sqlite`) to losslessly archive raw `chat_threads.db` turns (CJK + English + file-path/project search, keyword + time-range filtering, verbatim surrounding turns), projects raw episodic logs as a virtual filesystem (`ls` / `cat` / MCP `memory_fs` / `memory://logs/...`), exposes an Obelisk-compatible query API (`overview` / `sessions` / `search` / `messages` / `memories` / `fs` / read-only `sql`), automatically federates read-only with an external `obelisk.sqlite` (`cold.obeliskDbPath`), and runs a Claude Code `memorySelector`-inspired lightweight relevance filter & conflict-isolated summary (fast LLM side-query with zero-network heuristic fallback).
- `default`: `alma` on `x86_64-linux`, `alma-memory` on other Unix platforms.

## Home Manager Integration

`homeManagerModules.default` exposes `programs.alma` (with `Persistent = true` systemd user timers on Linux). Enable `nixpkgs.config.allowUnfree = true;` when installing `alma` / `alma-desktop`.

```nix
{
  inputs.alma-nix = {
    # `git+https` rather than `github:`: the `github:` fetcher resolves refs
    # through api.github.com, which is anonymous here and caps at 60 requests
    # per hour per IP, so `nix flake update` fails with HTTP 403 on shared
    # addresses. The git fetcher talks to github.com directly.
    url = "git+https://github.com/lynimbus/alma.nix";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = { nixpkgs, home-manager, alma-nix, ... }: {
    # Inside your Home Manager configuration:
    imports = [ alma-nix.homeManagerModules.default ];

    programs.alma = {
      enable = true;
      backup = {
        enable = true;
        calendar = "*-*-* 04:30:00";
      };
      memory = {
        enable = true;
        distill = {
          calendar = "*-*-* 00/6:00:00";
          model = "group/all-fast-pool";
          apiUrl = "http://127.0.0.1:3425/v1/chat/completions";
        };
        hot = {
          maxHotChars = 4800;
          decisionsTtlDays = 30;
        };
        cold = {
          contextBefore = 2;
          contextAfter = 2;
          # Optional read-only federation with an external Obelisk DB (auto-queried when set):
          # obeliskDbPath = "~/.obelisk/obelisk.sqlite";
          selector = {
            enable = true;
            mode = "auto"; # "auto" (LLM + heuristic fallback) | "heuristic" | "llm" | "off"
            maxSelected = 5;
          };
        };
        mcp = {
          enable = true;
          serverName = "alma-memory";
          selectorTimeout = 5; # Stays below Alma's 8s MCP memory retrieval timeout
          includeMemories = true;
          syncAlmaMcpJson = true; # Keeps ~/.config/alma/mcp.json updated without store-path drift
          configureAlmaMemory = {
            enable = false; # Set true to auto-apply source="mcp" & autoRetrieve via Alma local API
            autoRetrieve = true;
            maxRetrievedMemories = 5;
          };
        };
      };
    };
  };
}
```

When enabled, `programs.alma.memory` installs `alma-memory` and `alma-memory-mcp`, generates `~/.config/alma-memory/config.json`, `~/.config/alma-memory/mcp-server.json`, and `~/.config/alma-memory/alma-memory-settings.json`, keeps `~/.config/alma/mcp.json`'s `alma-memory` entry up to date on activation (`syncAlmaMcpJson = true`), and sets up `alma-memory-sync.{service,timer}` on Linux.

To bind Alma's native MCP memory source (`settings.memory.source = "mcp"`, `mcpServer = "alma-memory"`, `autoRetrieve = true`) in one command while Alma is running:

```bash
alma-memory sync-alma --configure-alma-memory
```

If you have an existing monolithic `~/.config/alma/MEMORY.md`:
1. Optionally run `alma-memory migrate` to import existing sections into `memory/system/*.md` (a `.legacy.bak` backup is created first).
2. Run `alma-memory sync --full-history --archive-only` to backfill the lossless cold FTS5 archive without LLM calls.

`overlays.default` exposes `pkgs.alma`, `pkgs.alma-desktop`, `pkgs.alma-backup`, and `pkgs.alma-memory`.

## Tracking Upstream Releases

`alma.nix` tracks the desktop release channel via its non-flake `alma-release` input, which is Alma's own electron-updater feed at the fixed name `https://updates.alma.now/latest-linux.yml`. It is a plain static file on a CDN, so updating needs no token and no GitHub API quota, and the flake reads `version:` and the zip's `sha512` out of it in pure Nix eval and passes the digest to `fetchurl` as an SRI hash. The archive itself is pinned to the immutable tag URL `https://github.com/yetone/alma-releases/releases/download/v<version>/alma-<version>-linux-x64.zip`, which is what the feed's digest describes.

GitHub-hosted feeds do not work here and were each tried and dropped:

- `api.github.com/repos/yetone/alma-releases/releases/latest` is rate limited to 60 requests per hour per IP, and Nix sends no `access-tokens` to it because that setting only applies to its GitHub fetcher.
- `github.com/yetone/alma-releases/releases/latest/download/latest-linux.yml` redirects to whatever GitHub marks as "Latest", and upstream shares the repository with the mobile app: once an `android-v8.x` release took that slot, the redirect started pointing at a release that has no `latest-linux.yml`, so updates broke with HTTP 404 and Nix silently reused the cached release.

`updates.alma.now` carries desktop releases only, so it cannot be shadowed by a mobile release.

This repository intentionally does **not** commit `flake.lock` (it is listed in `.gitignore`). Downstream flakes only need to declare the single `alma-nix` input above; running `nix flake update alma-nix` or `nix flake update` in your downstream flake automatically resolves and locks the latest upstream `alma-release` into the downstream `flake.lock`.

When running checks or builds directly inside this repository without writing a lock file:

```bash
nix flake check --no-write-lock-file
nix build .#alma-memory --no-write-lock-file
```

## Standalone Usage (`alma-memory`, No NixOS Required)

Requires **Node.js >= 24** and **git** (zero external npm runtime dependencies):

```bash
# Preview cold archive + hot distillation without writing files or commits
node pkgs/alma-memory/bin/alma-memory.mjs sync --dry-run

# Run full sync (cold lossless archive + hot MemFS distillation + Git commit + MEMORY.md compile)
node pkgs/alma-memory/bin/alma-memory.mjs sync

# Search cold lossless FTS5 archive by keyword, file path, project, or historical point in time
node pkgs/alma-memory/bin/alma-memory.mjs search "热冷分层" --since 2026-12-01 --before 2 --after 2
node pkgs/alma-memory/bin/alma-memory.mjs search --file pkgs/alma-memory/src/hot-store.mjs --project alma.nix
node pkgs/alma-memory/bin/alma-memory.mjs blocks --as-of 2026-12-09

# Browse and read raw archived conversation logs like a virtual filesystem
node pkgs/alma-memory/bin/alma-memory.mjs ls /dates/2026-12-10
node pkgs/alma-memory/bin/alma-memory.mjs cat /dates/2026-12-10/alma/<session_id>.md#L0-L15 --grep FTS5

# Manually set / explicitly override a hot decision (auto Git commit + MEMORY.md compile)
node pkgs/alma-memory/bin/alma-memory.mjs set --block decisions --key memory-arch --content "采用热冷分层记忆架构"

# Inspect Git audit log and safely roll back
node pkgs/alma-memory/bin/alma-memory.mjs history
node pkgs/alma-memory/bin/alma-memory.mjs rollback <commit>

# Run MCP stdio server
node pkgs/alma-memory/bin/alma-memory.mjs mcp

# Run unit tests
node --test pkgs/alma-memory/test/*.test.mjs
```
