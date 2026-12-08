{
  description = "Standalone Nix flake for Alma packaging, backup, and incremental memory distillation";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

    alma-release = {
      url = "file+https://api.github.com/repos/yetone/alma-releases/releases/latest";
      flake = false;
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      alma-release,
    }:
    let
      lib = nixpkgs.lib;
      release = builtins.fromJSON (builtins.readFile alma-release);
      almaVersion = lib.removePrefix "v" release.tag_name;
      almaAssetName = "alma-${almaVersion}-linux-x64.zip";
      almaAssets = builtins.filter (a: (a.name or "") == almaAssetName) (release.assets or [ ]);
      almaAsset =
        if almaAssets != [ ] then
          builtins.head almaAssets
        else
          throw "alma-release (${release.tag_name}) is missing asset ${almaAssetName}";
      almaSha256 =
        if lib.hasPrefix "sha256:" (almaAsset.digest or "") then
          lib.removePrefix "sha256:" almaAsset.digest
        else
          throw "alma-release asset ${almaAssetName} is missing sha256 digest";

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
          alma = final.callPackage ./pkgs/alma.nix {
            version = almaVersion;
            url = almaAsset.browser_download_url;
            sha256 = almaSha256;
          };
          alma-desktop = final.callPackage ./pkgs/alma-desktop.nix { inherit alma; };
          alma-backup = final.callPackage ./pkgs/alma-backup { };
          alma-memory-distill = final.callPackage ./pkgs/alma-memory-distill { };
        in
        {
          inherit alma-backup alma-memory-distill;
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
