# Repository Agent & Contributor Guide

## Local Verification

Before pushing changes, run the same checks enforced by `.github/workflows/ci.yml`:

```bash
nix flake check -L
nix build .#alma -L
nix build .#alma-desktop -L
nix build .#alma-backup -L
```

- `nix flake check -L` runs `alma-backup`, `formatting` (`nixfmt --check`), `deadnix`, `shellcheck`, and `home-manager-eval`.
- `nix build .#alma -L` executes `installCheckPhase` self-tests for the patched `alma`, `alma-desktop`, `alma-server`, and bundled `node` binaries.
- `nix build .#alma-desktop -L` verifies the desktop GUI wrapper package.
