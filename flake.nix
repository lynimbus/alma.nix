{
  description = "Standalone Nix flake for Alma packaging, backup, and incremental memory distillation";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs =
    {
      self,
      nixpkgs,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;

      mkPkgsForOverlay =
        final: prev:
        let
          alma = final.callPackage ./pkgs/alma.nix { };
          alma-desktop = final.callPackage ./pkgs/alma-desktop.nix { inherit alma; };
          alma-backup = final.callPackage ./pkgs/alma-backup { };
          alma-memory-distill = final.callPackage ./pkgs/alma-memory-distill { };
        in
        {
          inherit alma-backup alma-memory-distill;
        }
        // nixpkgs.lib.optionalAttrs (prev.stdenv.hostPlatform.system == "x86_64-linux") {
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
          inherit (pkgs) alma-backup alma-memory-distill;
          default = if system == "x86_64-linux" then pkgs.alma else pkgs.alma-memory-distill;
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
                  memoryDistill.enable = true;
                };
              }
            ];
          };
        in
        {
          alma-backup = pkgs.alma-backup;
          alma-memory-distill = pkgs.alma-memory-distill;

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
              hmEval.config.systemd.user.timers.alma-memory-distill.Timer.Persistent
                or (!pkgs.stdenv.hostPlatform.isLinux);
            assert
              hmEval.config.systemd.user.timers.alma-backup.Timer.Persistent
                or (!pkgs.stdenv.hostPlatform.isLinux);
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
