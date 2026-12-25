{
  description = "Standalone Nix flake for Alma packaging and backup";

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

      mkPkgs =
        pkgs:
        let
          alma = pkgs.callPackage ./pkgs/alma.nix { };
          alma-desktop = pkgs.callPackage ./pkgs/alma-desktop.nix { inherit alma; };
          alma-backup = pkgs.callPackage ./pkgs/alma-backup { };
        in
        {
          inherit alma alma-desktop alma-backup;
        };
    in
    {
      overlays.default = final: _: mkPkgs final;

      packages = forAllSystems (
        system:
        let
          localPkgs = mkPkgs nixpkgs.legacyPackages.${system};
        in
        localPkgs
        // {
          default = localPkgs.alma;
        }
      );

      homeManagerModules.default = import ./modules/home-manager.nix self;

      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          alma = self.packages.${system}.alma;
          almaOverridden = alma.override {
            extraEnv = {
              WEBKIT_DISABLE_DMABUF_RENDERER = "1";
            };
            extraArgs = [ "--disable-gpu" ];
          };

          hmEval = lib.evalModules {
            modules = [
              (
                { lib, ... }:
                {
                  options = {
                    assertions = lib.mkOption {
                      type = lib.types.listOf lib.types.attrs;
                      default = [ ];
                    };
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
                  enable = true;
                  backup = {
                    enable = true;
                    repo = "git@github.com:example/backup.git";
                  };
                };
              }
            ];
          };
        in
        {
          alma-backup = self.packages.${system}.alma-backup;

          formatting = pkgs.runCommandLocal "check-formatting" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
            find ${self} -name '*.nix' -print0 | xargs -0 nixfmt --check
            touch $out
          '';

          deadnix = pkgs.runCommandLocal "check-deadnix" { nativeBuildInputs = [ pkgs.deadnix ]; } ''
            deadnix --fail ${self}
            touch $out
          '';

          home-manager-eval =
            assert
              hmEval.config.systemd.user.timers.alma-backup.Timer.Persistent
                or (!pkgs.stdenv.hostPlatform.isLinux);
            assert
              (!pkgs.stdenv.hostPlatform.isLinux)
              || (lib.hasInfix "Exec=alma-desktop --mygo-opened-at-login"
                hmEval.config.xdg.configFile."autostart/com.yetone.alma.desktop".text
              );
            assert almaOverridden.drvPath != alma.drvPath;
            pkgs.runCommandLocal "check-home-manager-eval" { } ''
              touch $out
            '';
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              git
              sqlite
              nixfmt
              deadnix
              shellcheck
              nix-update
            ];
            shellHook = ''
              if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
                git config core.hooksPath .githooks
              fi
            '';
          };
        }
      );

      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt-tree);
    };
}
