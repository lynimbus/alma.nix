# alma.nix

Standalone Nix flake for packaging **Alma**, daily backups (`alma-backup`), and incremental read-only memory distillation (`alma-memory-distill`).

## Packages

- `alma` (`x86_64-linux`): Alma CLI (`alma`) and GUI (`alma-desktop`) with `@mozilla/readability`, `grim`/`wtype` runtime dependencies, and `passthru.bump`.
- `alma-desktop` (`x86_64-linux`): Desktop GUI entry point (`meta.mainProgram = "alma-desktop"`).
- `alma-backup`: Incremental whitelist sync + `sqlite3 .backup` snapshot to Git (`ALMA_BACKUP_REPO`, `ALMA_BACKUP_BRANCH`).
- `alma-memory-distill`: Pure Node 24 ESM distiller (`node:sqlite`, `fetch`, `node:fs`) that reads `~/.config/alma/chat_threads.db` read-only and updates `~/.config/alma/MEMORY.md` with a 7-day rolling summary window.
- `default`: `alma` on `x86_64-linux`, `alma-memory-distill` on other Unix platforms.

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
      memoryDistill = {
        enable = true;
        calendar = "*-*-* 00/6:00:00";
        model = "group/all-fast-pool";
        apiUrl = "http://127.0.0.1:3425/v1/chat/completions";
      };
    };
  };
}
```

`overlays.default` is also provided if you want `pkgs.alma`, `pkgs.alma-desktop`, `pkgs.alma-backup`, and `pkgs.alma-memory-distill` directly in `pkgs`.

## Tracking Upstream Releases

`alma.nix` tracks `yetone/alma-releases` via its non-flake `alma-release` input (`file+https://api.github.com/repos/yetone/alma-releases/releases/latest`), parsing `tag_name`, `browser_download_url`, and `digest` in pure Nix eval.

This repository intentionally does **not** commit `flake.lock` (it is listed in `.gitignore`). Downstream flakes only need to declare the single `alma-nix` input above; running `nix flake update alma-nix` or `nix flake update` in your downstream flake automatically resolves and locks the latest upstream `alma-release` into the downstream `flake.lock`.

When running checks or builds directly inside this repository without writing a lock file:

```bash
nix flake check --no-write-lock-file
nix build .#alma --no-write-lock-file
```

## Standalone Usage (`alma-memory-distill`, No NixOS Required)

Requires **Node.js >= 24** (zero external npm dependencies):

```bash
# Preview distilled updates without modifying MEMORY.md or state.json
node pkgs/alma-memory-distill/alma-memory-distill.mjs --dry-run

# Run directly against Alma data
node pkgs/alma-memory-distill/alma-memory-distill.mjs

# Run unit tests
node --test pkgs/alma-memory-distill/alma-memory-distill.test.mjs
```
