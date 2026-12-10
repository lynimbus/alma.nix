# alma.nix

Standalone Nix flake for packaging **Alma**, daily backups (`alma-backup`), and the tiered hot/cold memory engine (`alma-memory`, replacing legacy `alma-memory-distill`).

## Packages

- `alma` (`x86_64-linux`): Alma CLI (`alma`) and GUI (`alma-desktop`) with `grim`/`wtype` runtime dependencies and `passthru.bump`.
- `alma-desktop` (`x86_64-linux`): Desktop GUI entry point (`meta.mainProgram = "alma-desktop"`).
- `alma-backup`: Incremental whitelist sync + `sqlite3 .backup` snapshot to Git (`ALMA_BACKUP_REPO`, `ALMA_BACKUP_BRANCH`). Excludes nested `.git` directories inside `memory/`.
- `alma-memory`: Zero-dependency Node 24 ESM tiered memory engine (`alma-memory` CLI + `alma-memory-mcp` stdio MCP server):
  - **Hot Layer (Letta Code Memory Blocks + MemFS)**: Ultra-thin Markdown blocks under `~/.config/alma/memory/system/{profile,preferences,decisions}.md` tracked by Git (auto-commit on every update, `history` & non-destructive `rollback`), mandatory ISO-8601 timestamps, explicit override/invalidation (`key` overwrite, `supersedes`, `retire`), automatic staleness/expiry/budget sinking into `memory/archive/*.md`, compiled into `~/.config/alma/MEMORY.md` with natural-use injection instructions.
  - **Cold Layer (Lossless Archive + FTS5 + Obelisk Compatibility)**: Uses Node 24 built-in `node:sqlite` + FTS5 (`~/.local/state/alma-memory/archive.sqlite`) to losslessly archive raw `chat_threads.db` turns (CJK + English search, keyword + time-range filtering, verbatim surrounding turns), exposing an Obelisk-compatible query API (`overview` / `sessions` / `search` / `messages` / `memories` / read-only `sql`) plus optional read-only external `obelisk.sqlite` federation.
- `alma-memory-distill` *(deprecated)*: Legacy single-file rolling distiller kept for smooth migration.
- `default`: `alma` on `x86_64-linux`, `alma-memory` on other Unix platforms.

## Home Manager Integration

`homeManagerModules.default` exposes `programs.alma` (with `Persistent = true` systemd user timers on Linux). Enable `nixpkgs.config.allowUnfree = true;` when installing `alma` / `alma-desktop`.

```nix
{
  inputs.alma-nix = {
    url = "github:lynimbus/alma.nix";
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
          # Optional read-only federation with an external Obelisk DB:
          # obeliskDbPath = "~/.obelisk/obelisk.sqlite";
        };
      };
    };
  };
}
```

When enabled, `programs.alma.memory` installs `alma-memory` and `alma-memory-mcp`, generates `~/.config/alma-memory/config.json` and `~/.config/alma-memory/mcp-server.json`, and sets up `alma-memory-sync.{service,timer}` on Linux.

To migrate smoothly from legacy `programs.alma.memoryDistill`:
1. Disable `programs.alma.memoryDistill.enable` and enable `programs.alma.memory.enable`.
2. Optionally run `alma-memory migrate` to import existing sections from `MEMORY.md` into `memory/system/*.md` (a `.legacy.bak` backup is created first).
3. Run `alma-memory sync --full-history --archive-only` to backfill the lossless cold FTS5 archive immediately without LLM calls.

`overlays.default` exposes `pkgs.alma`, `pkgs.alma-desktop`, `pkgs.alma-backup`, `pkgs.alma-memory`, and legacy `pkgs.alma-memory-distill`.

## Tracking Upstream Releases

`alma.nix` tracks `yetone/alma-releases` via its non-flake `alma-release` input (`file+https://api.github.com/repos/yetone/alma-releases/releases/latest`), parsing `tag_name`, `browser_download_url`, and `digest` in pure Nix eval.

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

# Search cold lossless FTS5 archive with verbatim surrounding turns
node pkgs/alma-memory/bin/alma-memory.mjs search "热冷分层" --since 2026-12-01 --before 2 --after 2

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
