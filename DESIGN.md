# DESIGN.md

Architecture, packaging invariants, and engineering preferences for `alma.nix`.

## Core Principles

- **Single-input flake**: `flake.nix` declares only `nixpkgs` (`nixos-unstable`). Do not add third-party flake inputs.
- **Cross-platform evaluation**: Linux-only build inputs and hooks (`autoPatchelfHook`, `patchelfUnstable`, `wrapGAppsHook3`, GTK/WebKitGTK, `grim`, `wtype`) stay gated on `stdenv.hostPlatform.isLinux` so Darwin evaluation and builds remain clean.
- **Minimal, reversible changes**: Prefer small, focused edits; keep `nix flake check`, formatting, and static checks green without weakening existing assertions or `installCheckPhase`.

## Repository Structure

| Path | Responsibility |
| --- | --- |
| `flake.nix` | Single-input flake wiring packages, `overlays.default`, `homeManagerModules.default`, `checks`, `devShells.default`, and `formatter`. |
| `pkgs/alma.nix` | Prebuilt binary packaging for `alma` and `alma-desktop` with centralized `passthru.release` metadata. |
| `pkgs/alma-desktop.nix` | Thin symlink wrapper exposing `alma-desktop` as `meta.mainProgram`, desktop metadata/icons/licenses, and macOS `Applications/Alma.app`. |
| `pkgs/alma-backup/` | `writeShellApplication` derivation (runs `shellcheck` at build time), `alma-backup.sh`, and `test.sh`. |
| `modules/home-manager.nix` | User-level `programs.alma` Home Manager module (autostart, MCP config merging, `systemd`/`launchd` backup scheduling). |
| `scripts/verify.sh` | Pure Bash local self-verification entrypoint. |
| `.githooks/pre-commit` | Local static check hook (`nixfmt --check`, `deadnix --fail`, `shellcheck`). |
| `.github/workflows/` | `ci.yml` (checks and builds) and `update.yml` (isolated upstream release bump PRs). |

## Packaging & Module Invariants

### `pkgs/alma.nix`

- `passthru.release` is the single source of truth for the upstream repo (`yetone/alma-releases`), desktop tag regex (`^v([0-9]+\.[0-9]+\.[0-9]+)$`), archive template, URL template, and platform map.
- Built-in self-updater is disabled by removing `app-update.yml`, and `alma-desktop` sets `ALMA_FA6_NO_CLI=1` so the runtime never mutates `/nix/store` or `~/.local/bin/alma`.
- `extraEnv` and `extraArgs` override parameters pass environment variables and flags cleanly to `alma-desktop`.
- **Two-pass Linux `patchelf`**: `autoPatchelfHook` (`patchelf` 0.15.2) patches `$out/lib/alma/alma-server` (Node runtime, native modules, bundled helpers), and `patchelfUnstable` (0.19.x) runs `--no-recurse` on the Go shell `$out/lib/alma/alma`. Swapping these silently corrupts binaries; `dontAutoPatchelf = isLinux` keeps the passes isolated.
- **`installCheckPhase` is mandatory**: verifies `alma-server --version`, probes headless Linux `alma-desktop --version` (expects `cannot open display`), checks `alma --help`, and confirms `@mozilla/readability/Readability.js` resolves.

### `pkgs/alma-backup/`

- Uses a sparse Git checkout limited to `alma/` and an explicit file/directory whitelist (`CORE_FILES` / `CORE_DIRS`).
- Exports `chat_threads.db` via SQLite online `.backup` (busy timeout), compacts with `VACUUM`, verifies `PRAGMA quick_check;`, compresses with `zstd` (`chat_threads.db.zst`), and tracks changes via `chat_threads.stamp`.
- Keeps read compatibility with historical uncompressed `chat_threads.db` commits in `verify` and `restore`.
- Uses a non-blocking `flock` lock and retries rejected pushes (up to 3 times) by fetching, resetting, and re-staging without force-pushing.

### `modules/home-manager.nix`

- `mutableMcpConfig` defaults to `true`, merging declarative MCP entries into a mutable `mcp.json` via `jq` while preserving unmanaged keys and failing cleanly on invalid JSON.
- Supports `programs.mcp.servers` integration via `enableMcpIntegration` (`programs.alma.mcpServers` takes precedence).
- Schedules daily backups with `systemd.user` on Linux (passing `XDG_CONFIG_HOME` and `XDG_STATE_HOME` when configured) and `launchd.agents` on macOS.

## Updates & Patching Policy

- Pin exact semver desktop tags (`vX.Y.Z`) and immutable GitHub Release URLs with per-platform SRI hashes in `pkgs/alma.nix`.
- Ignore mobile (`android-v*`) and prerelease tags.
- Prefer automated PR bumps via `.github/workflows/update.yml` or local `nix-update --flake alma --version-regex='^v([0-9]+\.[0-9]+\.[0-9]+)$' --build`.
- Patch upstream artifacts only for NixOS/Darwin store compatibility, path resolution, or updater isolation; avoid carrying unrelated behavior patches.

## Implementation Language Preference

- **Non-Python preference**: Implement repository tooling, verification scripts, packaging helpers, and modules in **pure Nix**, **Bash/POSIX shell** (checked with `shellcheck`, paired with `jq`/`sqlite`/`zstd`), or Go/TypeScript when warranted. Do not add new Python scripts or Python dependencies.
- **Current exception**: `.github/workflows/update.yml` still contains small inline `python3` snippets executed on the GitHub Actions Ubuntu runner for release JSON selection, semver comparison, and `pkgs/alma.nix` replacement. Keep Python out of new scripts and runtime packages; those snippets may be migrated to `jq`/shell in a future refactor.
