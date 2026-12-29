# AGENTS.md

Repository guide for contributors and coding agents working on `alma.nix`.

## Overview

- **Single-input flake**: `flake.nix` intentionally declares only `nixpkgs` (`nixos-unstable`) as a flake input. Do not add third-party flake inputs.
- **Supported platforms**: `x86_64-linux`, `aarch64-linux`, `x86_64-darwin`, and `aarch64-darwin`.
- **Packages**:
  - `pkgs/alma.nix`: Multi-platform Alma CLI (`alma`) and GUI (`alma-desktop`) packaging with `extraEnv` / `extraArgs` wrapper overrides and centralized `passthru.release` metadata.
  - `pkgs/alma-desktop.nix`: Desktop-focused wrapper exposing `alma-desktop`, desktop assets, and macOS `Applications/Alma.app`.
  - `pkgs/alma-backup/`: Shell-based incremental backup tool built with `writeShellApplication` (which runs `shellcheck` during its build), plus `test.sh`.
- **Home Manager module**: `modules/home-manager.nix`.

## Related Documents

- [README.md](./README.md): User onboarding, package overview, Home Manager options, and `alma-backup` guide.
- [PRODUCT.md](./PRODUCT.md): Product positioning, delivered surface, and explicit non-goals.
- [DESIGN.md](./DESIGN.md): Packaging architecture, update/patching invariants, and non-Python tooling preference.
- [SECURITY.md](./SECURITY.md): Hash pinning, credential boundaries, backup hardening, and update workflow isolation.

## Local Development & Git Hooks

Enter the development shell to get `git`, `sqlite`, `zstd`, `nixfmt`, `deadnix`, `shellcheck`, and `nix-update`:

```bash
nix develop
```

Entering `nix develop` inside a git work tree automatically sets `core.hooksPath` to `.githooks`, enabling `.githooks/pre-commit` on every commit.

You can also run the pre-commit hook directly at any time:

```bash
.githooks/pre-commit
```

## Local Verification Commands

Run the one-click verification entrypoint before committing or pushing:

```bash
# Formatting check, static checks (shellcheck, deadnix when installed), and nix flake check -L
./scripts/verify.sh

# Include full package builds (.#alma, .#alma-desktop, .#alma-backup)
./scripts/verify.sh --build
```

Note: `flake.nix` sets `formatter` to `nixfmt-tree` (`treefmt`), so use `nix fmt -- --ci` (not `--check`) if invoking `nix fmt` directly in check mode.

Individual commands matching `.github/workflows/ci.yml`:

```bash
# Format all Nix files
nix fmt

# Run all flake checks (formatting, deadnix, alma-backup + shellcheck, alma-backup-test, home-manager-eval)
nix flake check -L

# Build all packages (including Alma installCheckPhase self-tests)
nix build .#alma -L
nix build .#alma-desktop -L
nix build .#alma-backup -L

# Run alma-backup test suite
bash pkgs/alma-backup/test.sh

# Inspect centralized upstream release metadata
nix eval --json .#packages.x86_64-linux.alma.passthru.release
```

## Packaging Conventions

- Keep release URLs and SRI hashes pinned to immutable GitHub Release tags in `pkgs/alma.nix`; `passthru.release` is the single source of truth for the upstream repo, desktop tag regex, archive template, URL template, and platform map.
- On Linux, `pkgs/alma.nix` uses a scoped two-pass `autoPatchelf` (`patchelf` 0.15.2 on `$out/lib/alma/alma-server` and `patchelfUnstable` on `$out/lib/alma/alma`). Do not weaken `installCheckPhase`.
- Keep Linux-only build inputs and hooks (`autoPatchelfHook`, `patchelfUnstable`, `wrapGAppsHook3`, GTK/WebKitGTK, `grim`, `wtype`) gated on `stdenv.hostPlatform.isLinux` so Darwin evaluation and builds stay clean.
