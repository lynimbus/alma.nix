# PRODUCT.md

Positioning and scope for `alma.nix`. For installation, Home Manager options, and backup setup, see [README.md](./README.md).

## Purpose & Audience

`alma.nix` is a standalone, single-input Nix flake for NixOS, Linux-with-Nix, and macOS (`nix-darwin`) users who want:

- Declarative, reproducible packaging of the Alma CLI (`alma`) and desktop GUI (`alma-desktop`).
- Declarative user-level integration via Home Manager (`programs.alma`), including optional autostart, MCP server config management, and scheduled backups.
- Safe, unattended Git-based backups (`alma-backup`) for Alma configuration, skills, and chat history (`chat_threads.db.zst`).

## Delivered Surface

- **Packages** (`x86_64-linux`, `aarch64-linux`, `x86_64-darwin`, `aarch64-darwin`):
  - `alma` (and `default`): Alma CLI + GUI bundle with `extraEnv` / `extraArgs` wrapper overrides.
  - `alma-desktop`: Desktop-oriented wrapper exposing `alma-desktop` (`meta.mainProgram`), desktop entries/icons/licenses, and macOS `Applications/Alma.app`.
  - `alma-backup`: Shell-based backup, verify, and restore CLI.
- **Overlay**: `overlays.default` exposing `alma`, `alma-desktop`, and `alma-backup`.
- **Home Manager module**: `homeManagerModules.default` (`programs.alma`). This repository intentionally provides a **user-level Home Manager module** rather than a system-wide NixOS module.
- **Dev & checks**: `devShells.default`, `formatter` (`nixfmt-tree`), and `checks.<system>` (`formatting`, `deadnix`, `alma-backup`, `alma-backup-test`, `home-manager-eval`).

## Non-Goals

- Building Alma from source (upstream publishes prebuilt archives only).
- Packaging mobile `android-v*` releases or prerelease tags (desktop `vX.Y.Z` releases only).
- Backing up `MEMORY.md` / `memory/`, logs, caches, cookies, or live SQLite `-wal`/`-shm` files in `alma-backup`.
- Adding third-party flake inputs beyond `nixpkgs` (`nixos-unstable`).
- Pushing automated upstream updates directly to `main` (updates flow through PRs).
