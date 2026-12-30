# SECURITY.md

Security invariants and boundaries for `alma.nix`.

## Supply Chain & Hash Verification

- **Pinned release artifacts**: `pkgs/alma.nix` fetches from immutable GitHub Release tag URLs (`yetone/alma-releases`) verified by per-platform `sha256-...` SRI hashes. Upstream archives are prebuilt binaries (`meta.sourceProvenance = [ lib.sourceTypes.binaryNativeCode ]`).
- **Single-input flake**: `flake.lock` tracks only `nixpkgs`, minimizing transitive input exposure.
- **Immutable runtime**: `pkgs/alma.nix` strips `app-update.yml` so Alma's built-in updater cannot download unverified binaries or attempt to modify `/nix/store`.
- **CI action pinning**: `.github/workflows/*.yml` pin third-party GitHub Actions to full commit SHAs (updated weekly by `.github/dependabot.yml`), set top-level `permissions: {}`, use minimal per-job permissions, and pass `persist-credentials: false` to `actions/checkout`.

## Credentials & Local Data Protection

- **No hardcoded secrets**: Never commit tokens, passwords, private keys, or credentials into Nix expressions, scripts, tests, or documentation.
- **No credentials in Nix store URLs**: `modules/home-manager.nix` rejects `programs.alma.backup.repo` values with embedded credentials (`user:pass@host` or token-in-URL) via a Home Manager assertion, because store paths and service units are world-readable. Use SSH keys or a Git credential helper instead.
- **Backup hardening (`alma-backup`)**:
  - Enforces `umask 077` and `0700`/`0600` owner-only permissions on state, lock, staging, and restored files.
  - Disables Git symlink creation (`core.symlinks=false`) and skips symlinked source paths.
  - Uses non-interactive SSH (`BatchMode=yes`, `ConnectTimeout=15`) and redacts URL credentials from Git stderr logs.
  - Parses `config.env` strictly as `KEY=VALUE` pairs with no shell evaluation.
  - Defaults `ALMA_BACKUP_MCP_MODE` to `redacted` (recursively redacts string values inside `env`/`headers`, failing closed on invalid JSON).
  - Backs up an explicit whitelist (`CORE_FILES` / `CORE_DIRS` plus `chat_threads.db.zst`), keeping logs, caches, cookies, raw `-wal`/`-shm`, and `MEMORY.md` out.
- **Home Manager hardening**:
  - Linux `systemd` service runs with `UMask = "0077"` and `NoNewPrivileges = true`.
  - macOS `launchd` agent runs with `Umask = 63` (`0077`).
  - Mutable `mcp.json` activation merges via an atomic `0600` temp file swap and aborts without modifying the target if existing JSON is invalid.
- **Secret-free verification**: Local verification (`scripts/verify.sh`, `.githooks/pre-commit`) and pull request CI require no secrets; Cachix push in `ci.yml` is optional and gated to `main` pushes with configured repo variables/secrets.

## Update Workflow Security Boundaries

`.github/workflows/update.yml` separates release discovery, untrusted build execution, and PR publishing across three jobs:

1. **`check` (`contents: read`)**: Queries `yetone/alma-releases`, filters out drafts, prereleases, and non-desktop tags, requires all 4 platform archives, and refuses downgrades.
2. **`verify` (`contents: read`, no write token)**: Validates `LATEST_VERSION` against strict semver, prefetches and validates `sha256-...` SRI hashes with `nix store prefetch-file`, updates `pkgs/alma.nix`, runs `nix build .#alma`, `nix build .#alma-desktop`, and `nix flake check -L`, and uploads only `pkgs/alma.nix` as a short-lived artifact (`retention-days: 1`).
3. **`publish` (`contents: write`, `pull-requests: write`)**: Re-validates version and SRI hash formats, copies only `pkgs/alma.nix`, asserts `git status --porcelain` equals exactly `" M pkgs/alma.nix"`, authenticates with a scoped GitHub App token (`vars.RELEASE_APP_ID` / `secrets.RELEASE_APP_PRIVATE_KEY`) or fine-grained PAT (`secrets.RELEASE_PR_TOKEN`, never exposed to `check` or `verify`, falling back to `secrets.GITHUB_TOKEN`), and opens/updates a PR (`chore/update-alma`) targeting `main`—never pushing directly to `main`.

## Reporting Issues

Please do not disclose credentials, tokens, or private backup contents in public issues. For security concerns, report them privately via GitHub Security Advisories on this repository or contact the maintainer directly.
