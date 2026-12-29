#!/usr/bin/env bash
set -euo pipefail

# One-click local verification entrypoint for alma.nix.
# Pure Bash (no Python). Mirrors .githooks/pre-commit and .github/workflows/ci.yml.

usage() {
  cat <<'EOF'
Usage: scripts/verify.sh [--build] [-h|--help]

Runs formatting, static checks, and `nix flake check -L`:
  1. Nix formatting (`nixfmt --check`, or `nix fmt -- --ci` fallback;
     flake formatter uses nixfmt-tree/treefmt which does not accept `--check`)
  2. Static checks (`shellcheck` on repo scripts, `deadnix --fail` when installed)
  3. Flake checks (`nix flake check -L`: formatting, deadnix, alma-backup + shellcheck,
     alma-backup-test, and home-manager-eval)

Options:
  --build    Also build .#alma, .#alma-desktop, and .#alma-backup (--no-link -L)
  -h, --help Show this help message
EOF
}

RUN_BUILD=0
while (($# > 0)); do
  case "$1" in
    --build)
      RUN_BUILD=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'verify: unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v nix >/dev/null 2>&1; then
  printf 'verify: missing required tool: nix\n' >&2
  exit 1
fi

if repo_root="$(git rev-parse --show-toplevel 2>/dev/null)"; then
  :
else
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo_root="$(cd "$script_dir/.." && pwd)"
fi

cd "$repo_root"

step() {
  printf '\n==> %s\n' "$1"
}

# 1. Nix formatting (read-only when nixfmt is available).
step "Checking Nix formatting"
if command -v nixfmt >/dev/null 2>&1; then
  mapfile -d '' nix_files < <(
    find "$repo_root" \
      -path '*/.git' -prune -o \
      -path '*/.jj' -prune -o \
      -path "$repo_root/result*" -prune -o \
      -type f -name '*.nix' -print0
  )
  if ((${#nix_files[@]} > 0)); then
    nixfmt --check "${nix_files[@]}"
  fi
else
  # flake.nix uses nixfmt-tree (treefmt), which uses --ci (--no-cache --fail-on-change)
  # instead of --check.
  printf 'verify: nixfmt not on PATH; falling back to "nix fmt -- --ci"\n'
  nix fmt -- --ci
fi

# 2. Static checks.
step "Checking shell scripts with shellcheck"
shell_scripts=(
  "$repo_root/pkgs/alma-backup/alma-backup.sh"
  "$repo_root/pkgs/alma-backup/test.sh"
  "$repo_root/.githooks/pre-commit"
  "$repo_root/scripts/verify.sh"
)
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "${shell_scripts[@]}"
else
  printf 'verify: shellcheck not on PATH (skipping direct lint; enter "nix develop" to lint all scripts; alma-backup.sh is still checked by nix flake check)\n' >&2
fi

step "Checking dead Nix code with deadnix"
if command -v deadnix >/dev/null 2>&1; then
  deadnix --fail "$repo_root"
else
  printf 'verify: deadnix not on PATH (will be enforced by "nix flake check")\n'
fi

# 3. Flake checks.
step "Running nix flake check -L"
nix flake check -L

# 4. Optional full package builds.
if ((RUN_BUILD == 1)); then
  step "Building packages (.#alma, .#alma-desktop, .#alma-backup)"
  nix build --no-link -L .#alma .#alma-desktop .#alma-backup
fi

printf '\nverify: all checks passed.\n'
