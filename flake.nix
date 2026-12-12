{
  description = "Standalone Nix flake for Alma packaging, backup, and tiered hot/cold memory";

  # Upstream is not an input. A release archive lives at a fixed URL whose
  # contents change with every release, and a flake lock can only pin such a
  # URL by the hash of what it served, so the lock would go stale the moment
  # upstream published and every rebuild after that would fail on a narHash
  # mismatch. The release is pinned by `version` and `hash` in pkgs/alma.nix
  # instead, which eval reads without touching the network; ./update.sh moves
  # the pin.
  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
  };

  outputs =
    {
      self,
      nixpkgs,
    }:
    let
      lib = nixpkgs.lib;

      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = lib.genAttrs systems;

      mkPkgsForOverlay =
        final: prev:
        let
          alma = final.callPackage ./pkgs/alma.nix { };
          alma-desktop = final.callPackage ./pkgs/alma-desktop.nix { inherit alma; };
          alma-backup = final.callPackage ./pkgs/alma-backup { };
          alma-memory = final.callPackage ./pkgs/alma-memory { };
        in
        {
          inherit alma-backup alma-memory;
        }
        // lib.optionalAttrs (prev.stdenv.hostPlatform.system == "x86_64-linux") {
          inherit alma alma-desktop;
        };

      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfree = true;
          overlays = [ self.overlays.default ];
        };
    in
    {
      overlays.default = mkPkgsForOverlay;

      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          inherit (pkgs) alma-backup alma-memory;
          default = if system == "x86_64-linux" then pkgs.alma else pkgs.alma-memory;
        }
        // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
          inherit (pkgs) alma alma-desktop;
        }
      );

      homeManagerModules.default = import ./modules/home-manager.nix self;

      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          lib = pkgs.lib;

          hmEval = lib.evalModules {
            modules = [
              (
                { lib, ... }:
                {
                  options = {
                    home.packages = lib.mkOption {
                      type = lib.types.listOf lib.types.package;
                      default = [ ];
                    };
                    xdg.configFile = lib.mkOption {
                      type = lib.types.attrsOf lib.types.anything;
                      default = { };
                    };
                    systemd.user.services = lib.mkOption {
                      type = lib.types.attrsOf lib.types.anything;
                      default = { };
                    };
                    systemd.user.timers = lib.mkOption {
                      type = lib.types.attrsOf lib.types.anything;
                      default = { };
                    };
                  };
                  config._module.args = { inherit pkgs; };
                }
              )
              self.homeManagerModules.default
              {
                programs.alma = {
                  enable = lib.mkForce (system == "x86_64-linux");
                  backup.enable = true;
                  memory = {
                    enable = true;
                    cold.obeliskDbPath = "~/.obelisk/obelisk.sqlite";
                  };
                };
              }
            ];
          };
        in
        {
          alma-backup = pkgs.alma-backup;
          alma-memory = pkgs.alma-memory;

          formatting = pkgs.runCommandLocal "check-formatting" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
            find ${self} -name '*.nix' -print0 | xargs -0 nixfmt --check
            touch $out
          '';

          deadnix = pkgs.runCommandLocal "check-deadnix" { nativeBuildInputs = [ pkgs.deadnix ]; } ''
            deadnix --fail ${self}
            touch $out
          '';

          shellcheck = pkgs.runCommandLocal "check-shellcheck" { nativeBuildInputs = [ pkgs.shellcheck ]; } ''
            shellcheck ${self}/pkgs/alma-backup/alma-backup.sh
            touch $out
          '';

          home-manager-eval =
            assert
              hmEval.config.systemd.user.timers.alma-memory-sync.Timer.Persistent
                or (!pkgs.stdenv.hostPlatform.isLinux);
            assert
              hmEval.config.systemd.user.timers.alma-backup.Timer.Persistent
                or (!pkgs.stdenv.hostPlatform.isLinux);
            assert lib.hasInfix "obelisk.sqlite" hmEval.config.xdg.configFile."alma-memory/config.json".text;
            assert lib.hasInfix "alma-memory-mcp"
              hmEval.config.xdg.configFile."alma-memory/mcp-server.json".text;
            assert
              (system != "x86_64-linux")
              || (lib.hasInfix "Exec=alma-desktop --mygo-opened-at-login"
                hmEval.config.xdg.configFile."autostart/com.yetone.alma.desktop".text
              );
            pkgs.runCommandLocal "check-home-manager-eval" { } ''
              touch $out
            '';
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              nodejs_24
              git
              sqlite
              nixfmt
              deadnix
              shellcheck
            ];
          };
        }
      );

      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt-tree);
    };
}
