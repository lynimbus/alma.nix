{
  description = "Standalone Nix flake for Alma packaging, backup, and tiered hot/cold memory";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

    # Alma's own electron-updater feed for the desktop channel, served at a
    # fixed name, so updating this input is a plain CDN download. Two GitHub
    # routes were tried before and both broke: the api.github.com
    # `releases/latest` JSON is anonymous (nix applies access-tokens only in its
    # GitHub fetcher) and rate limited to 60 requests per hour per IP, and
    # `releases/latest/download/latest-linux.yml` now 404s because upstream
    # shares yetone/alma-releases with the mobile app, whose android-v8.x
    # release is the one GitHub flags as "Latest". updates.alma.now only ever
    # carries desktop releases.
    alma-release = {
      url = "file+https://updates.alma.now/latest-linux.yml";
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
      release = builtins.readFile alma-release;

      # The input is YAML and Nix reads no YAML, so take only the two scalars
      # this file needs: `version:` at the top and, in the `files:` list, the
      # sha512 on the line below the `  - url: <zip>` line that names the zip.
      # YAML quotes the digest scalar when it starts with an indicator
      # character (e.g. `+`), so allow optional quotes around the base64.
      releaseLines = lib.splitString "\n" release;
      releaseLine = re: lib.findFirst (l: builtins.match re l != null) "" releaseLines;

      almaVersion = lib.removePrefix "v" (
        builtins.head (builtins.match "version: (.*)" (releaseLine "version: .*"))
      );
      almaAssetName = "alma-${almaVersion}-linux-x64.zip";
      almaAssetBlock = lib.findFirst (block: lib.hasPrefix "${almaAssetName}\n" block) null (
        builtins.filter builtins.isString (lib.drop 1 (builtins.split "\n  - url: " release))
      );
      almaSha512 =
        if almaAssetBlock == null then
          throw "alma-release (${almaVersion}) does not list ${almaAssetName}"
        else
          let
            digest = builtins.match ".*\n[ \t]*sha512: ['\"]?([A-Za-z0-9+/=]+)['\"]?\n.*" almaAssetBlock;
          in
          if digest == null then
            throw "alma-release asset ${almaAssetName} has no sha512 in latest-linux.yml"
          else
            builtins.head digest;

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
            url = "https://github.com/yetone/alma-releases/releases/download/v${almaVersion}/${almaAssetName}";
            # The feed publishes the digest as bare base64 sha512; prefixed as
            # SRI it is the value fetchurl verifies the archive against.
            hash = "sha512-${almaSha512}";
          };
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
                    home.activation = lib.mkOption {
                      type = lib.types.attrsOf lib.types.anything;
                      default = { };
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
            assert lib.hasInfix ''"selector"'' hmEval.config.xdg.configFile."alma-memory/config.json".text;
            assert lib.hasInfix ''"maxSelected":5'' hmEval.config.xdg.configFile."alma-memory/config.json".text;
            assert lib.hasInfix ''"selectorTimeout":5''
              hmEval.config.xdg.configFile."alma-memory/config.json".text;
            assert lib.hasInfix "alma-memory-mcp"
              hmEval.config.xdg.configFile."alma-memory/mcp-server.json".text;
            assert lib.hasInfix ''"source":"mcp"''
              hmEval.config.xdg.configFile."alma-memory/alma-memory-settings.json".text;
            assert lib.hasInfix ''"mcpServer":"alma-memory"''
              hmEval.config.xdg.configFile."alma-memory/alma-memory-settings.json".text;
            assert lib.hasInfix "sync-alma" hmEval.config.home.activation.almaMemorySyncAlma.data;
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
