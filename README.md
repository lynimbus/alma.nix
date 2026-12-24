# alma.nix

Standalone Nix flake for packaging **Alma** and daily backups (`alma-backup`).

## Packages

- `alma` (`x86_64-linux`): Alma CLI (`alma`) and GUI (`alma-desktop`) with `grim`/`wtype` runtime dependencies, dual `patchelf` fixup, `installCheckPhase` self-tests, and `passthru.bump`.
- `alma-desktop` (`x86_64-linux`): Desktop GUI entry point (`meta.mainProgram = "alma-desktop"`).
- `alma-backup`: Incremental whitelist sync + `sqlite3 .backup` snapshot to Git (`ALMA_BACKUP_REPO`, `ALMA_BACKUP_BRANCH`). Memory files (`MEMORY.md` / `memory/`) are intentionally excluded to avoid duplicating `agent-memory` backups.
- `default`: `alma` on `x86_64-linux`, `alma-backup` on other Unix platforms.

## Home Manager Integration

`homeManagerModules.default` exposes `programs.alma` (with `Persistent = true` systemd user timers on Linux):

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
      enable = true;
      backup = {
        enable = true;
        repo = "git@github.com:your-user/backup.git";
        calendar = "*-*-* 04:30:00";
      };
    };
  };
}
```

`overlays.default` exposes `pkgs.alma`, `pkgs.alma-desktop`, and `pkgs.alma-backup`.

## Release Pinning & Auto-Update

`pkgs/alma.nix` pins the exact desktop `version` and SRI `hash` against the immutable GitHub Release archive URL (`https://github.com/yetone/alma-releases/releases/download/v<version>/alma-<version>-linux-x64.zip`). `flake.nix` only depends on `nixpkgs` (no floating `latest-linux.yml` input), so local evaluations and rebuilds never break when upstream overwrites its updater feed.

- **Automated daily bump**: `.github/workflows/update.yml` runs daily (and via `workflow_dispatch`), queries `yetone/alma-releases` for the latest stable desktop tag matching `^v0\.4\.[0-9]+$` with a `linux-x64.zip` asset, updates `version` and `hash` in `pkgs/alma.nix`, verifies with `nix build .#alma` and `nix flake check`, and pushes a linear commit to `main`.
- **Manual local bump**: `pkgs/alma.nix` is `nix-update`-friendly (`passthru.bump` restricts tags to `^v(0\.4\.[0-9]+)$`):

```bash
nix-update --flake alma --version-regex='^v(0\.4\.[0-9]+)$' --build
```

## Local Verification

```bash
nix build .#alma
nix flake check
```
