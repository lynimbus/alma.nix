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
          isLinux = pkgs.stdenv.hostPlatform.isLinux;
          isDarwin = pkgs.stdenv.hostPlatform.isDarwin;
          alma = self.packages.${system}.alma;
          almaBackup = self.packages.${system}.alma-backup;
          almaOverridden = alma.override {
            extraEnv = {
              WEBKIT_DISABLE_DMABUF_RENDERER = "1";
            };
            extraArgs = [ "--disable-gpu" ];
          };

          mkHmEval =
            extraModules:
            lib.evalModules {
              modules = [
                (
                  { lib, ... }:
                  {
                    options = {
                      assertions = lib.mkOption {
                        type = lib.types.listOf lib.types.attrs;
                        default = [ ];
                      };
                      warnings = lib.mkOption {
                        type = lib.types.listOf lib.types.str;
                        default = [ ];
                      };
                      home.packages = lib.mkOption {
                        type = lib.types.listOf lib.types.package;
                        default = [ ];
                      };
                      home.activation = lib.mkOption {
                        type = lib.types.attrsOf lib.types.anything;
                        default = { };
                      };
                      xdg.configHome = lib.mkOption {
                        type = lib.types.nullOr lib.types.str;
                        default = "/home/tester/.config";
                      };
                      xdg.stateHome = lib.mkOption {
                        type = lib.types.nullOr lib.types.str;
                        default = "/home/tester/.local/state";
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
                      launchd.agents = lib.mkOption {
                        type = lib.types.attrsOf lib.types.anything;
                        default = { };
                      };
                      programs.mcp = {
                        enable = lib.mkEnableOption "shared MCP servers";
                        servers = lib.mkOption {
                          type = lib.types.attrsOf lib.types.anything;
                          default = { };
                        };
                      };
                    };
                    config._module.args = { inherit pkgs; };
                  }
                )
                self.homeManagerModules.default
              ]
              ++ extraModules;
            };

          hmEval = mkHmEval [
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

          hmEvalDarwinWarn = mkHmEval [
            {
              programs.alma.backup = {
                enable = true;
                repo = "git@github.com:example/backup.git";
                almaDir = "/tmp/alma";
                stateDir = "/tmp/alma-state";
                calendar = "*-*-* 06:00:00";
                launchd = {
                  standardOutPath = "/tmp/alma-backup.out.log";
                  standardErrorPath = "/tmp/alma-backup.err.log";
                };
              };
            }
          ];

          hmEvalDefaultPkg = mkHmEval [
            {
              programs.alma.enable = true;
            }
          ];

          hmEvalNullPkg = mkHmEval [
            {
              programs.alma = {
                enable = true;
                package = null;
              };
            }
          ];

          hmEvalCredLeak = mkHmEval [
            {
              programs.alma.backup = {
                enable = true;
                repo = "https://user:secret@github.com/example/backup.git";
              };
            }
          ];

          hmEvalEmptyRepo = mkHmEval [
            {
              programs.alma.backup = {
                enable = true;
                repo = "";
              };
            }
          ];

          hmEvalUnsupportedSystem = mkHmEval [
            {
              _module.args.pkgs = lib.mkForce (
                pkgs
                // {
                  stdenv = pkgs.stdenv // {
                    hostPlatform = pkgs.stdenv.hostPlatform // {
                      system = "riscv64-linux";
                    };
                  };
                }
              );
              programs.alma.enable = true;
            }
          ];

          mcpTestModule = {
            programs.mcp = {
              enable = true;
              servers = {
                shared = {
                  command = "shared-cmd";
                };
                overrideMe = {
                  command = "from-shared";
                };
              };
            };
            programs.alma = {
              enable = true;
              package = null;
              enableMcpIntegration = true;
              mcpServers = {
                overrideMe = {
                  command = "from-alma";
                };
                localOnly = {
                  command = "local-cmd";
                };
              };
            };
          };

          hmEvalMcpImmutable = mkHmEval [
            mcpTestModule
            {
              programs.alma.mutableMcpConfig = false;
            }
          ];

          hmEvalMcpMutable = mkHmEval [
            mcpTestModule
            {
              programs.alma.mutableMcpConfig = true;
            }
          ];

          hmEvalMcpMutableRun = mkHmEval [
            mcpTestModule
            {
              xdg.configHome = null;
              programs.alma.mutableMcpConfig = true;
            }
          ];

          failedAssertions = eval: builtins.filter (a: !a.assertion) eval.config.assertions;
        in
        {
          alma-backup = almaBackup;

          alma-backup-test =
            pkgs.runCommandLocal "check-alma-backup"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.coreutils
                  pkgs.findutils
                  pkgs.git
                  pkgs.gnugrep
                  pkgs.jq
                  pkgs.rsync
                  pkgs.sqlite
                  pkgs.zstd
                ]
                ++ (
                  if isLinux then
                    [
                      pkgs.procps
                      pkgs.util-linux
                    ]
                  else
                    [ pkgs.flock ]
                );
              }
              ''
                set -euo pipefail
                export HOME="$TMPDIR/home"
                mkdir -p "$HOME"
                export ALMA_BACKUP_RETRY_BACKOFF=0
                bash ${./pkgs/alma-backup}/test.sh
                ${almaBackup}/bin/alma-backup --help >/dev/null
                touch $out
              '';

          formatting = pkgs.runCommandLocal "check-formatting" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
            find ${self} -name '*.nix' -print0 | xargs -0 nixfmt --check
            touch $out
          '';

          deadnix = pkgs.runCommandLocal "check-deadnix" { nativeBuildInputs = [ pkgs.deadnix ]; } ''
            deadnix --fail ${self}
            touch $out
          '';

          shellcheck = pkgs.runCommandLocal "check-shellcheck" { nativeBuildInputs = [ pkgs.shellcheck ]; } ''
            set -euo pipefail
            {
              find ${self} -type f -name '*.sh' -print0
              printf '%s\0' ${self}/.githooks/pre-commit
            } | xargs -0 shellcheck
            touch $out
          '';

          home-manager-eval =
            assert failedAssertions hmEval == [ ];
            assert
              !isLinux
              || (
                hmEval.config.systemd.user.timers.alma-backup.Timer.Persistent
                && hmEval.config.systemd.user.services.alma-backup.Service.UMask == "0077"
                && hmEval.config.systemd.user.services.alma-backup.Service.NoNewPrivileges
                && lib.elem "XDG_CONFIG_HOME=/home/tester/.config" hmEval.config.systemd.user.services.alma-backup.Service.Environment
                && lib.elem "XDG_STATE_HOME=/home/tester/.local/state" hmEval.config.systemd.user.services.alma-backup.Service.Environment
                && !(hmEval.config.launchd.agents ? alma-backup)
              );
            assert
              (!isLinux)
              || (lib.hasInfix "Exec=alma-desktop --mygo-opened-at-login"
                hmEval.config.xdg.configFile."autostart/com.yetone.alma.desktop".text
              );
            assert almaOverridden.drvPath != alma.drvPath;
            assert
              !isDarwin
              || (
                hmEval.config.launchd.agents.alma-backup.enable
                && hmEval.config.launchd.agents.alma-backup.config.ProcessType == "Background"
                &&
                  hmEval.config.launchd.agents.alma-backup.config.StartCalendarInterval == {
                    Hour = 4;
                    Minute = 30;
                  }
                && hmEval.config.launchd.agents.alma-backup.config.Umask == 63
                &&
                  hmEval.config.launchd.agents.alma-backup.config.ProgramArguments == [
                    "${almaBackup}/bin/alma-backup"
                  ]
                &&
                  hmEval.config.launchd.agents.alma-backup.config.EnvironmentVariables == {
                    ALMA_BACKUP_REPO = "git@github.com:example/backup.git";
                    ALMA_BACKUP_BRANCH = "main";
                  }
                && hmEval.config.warnings == [ ]
                && !(hmEval.config.systemd.user.services ? alma-backup)
              );
            assert
              !isDarwin
              || (
                hmEvalDarwinWarn.config.launchd.agents.alma-backup.config.StandardOutPath
                == "/tmp/alma-backup.out.log"
                &&
                  hmEvalDarwinWarn.config.launchd.agents.alma-backup.config.StandardErrorPath
                  == "/tmp/alma-backup.err.log"
                &&
                  hmEvalDarwinWarn.config.launchd.agents.alma-backup.config.EnvironmentVariables.ALMA_DIR
                  == "/tmp/alma"
                &&
                  hmEvalDarwinWarn.config.launchd.agents.alma-backup.config.EnvironmentVariables.ALMA_BACKUP_STATE
                  == "/tmp/alma-state"
                && lib.any (lib.hasInfix "launchd.calendarInterval") hmEvalDarwinWarn.config.warnings
              );
            assert failedAssertions hmEvalDefaultPkg == [ ];
            assert failedAssertions hmEvalNullPkg == [ ];
            assert hmEvalNullPkg.config.home.packages == [ ];
            assert !(hmEvalNullPkg.config.xdg.configFile ? "alma/mcp.json");
            assert !(hmEvalNullPkg.config.home.activation ? almaMcpConfig);
            assert lib.any (a: lib.hasInfix "credentials" a.message) (failedAssertions hmEvalCredLeak);
            assert lib.any (a: lib.hasInfix "programs.alma.backup.repo must be set" a.message) (
              failedAssertions hmEvalEmptyRepo
            );
            assert lib.any (
              a: lib.hasInfix "x86_64-linux" a.message && lib.hasInfix "riscv64-linux" a.message
            ) (failedAssertions hmEvalUnsupportedSystem);
            assert failedAssertions hmEvalMcpImmutable == [ ];
            assert hmEvalMcpImmutable.config.xdg.configFile ? "alma/mcp.json";
            assert !(hmEvalMcpImmutable.config.home.activation ? almaMcpConfig);
            assert failedAssertions hmEvalMcpMutable == [ ];
            assert !(hmEvalMcpMutable.config.xdg.configFile ? "alma/mcp.json");
            assert hmEvalMcpMutable.config.home.activation.almaMcpConfig.after == [ "writeBoundary" ];
            assert lib.hasInfix "/home/tester/.config/alma/mcp.json"
              hmEvalMcpMutable.config.home.activation.almaMcpConfig.data;
            pkgs.runCommandLocal "check-home-manager-eval" { nativeBuildInputs = [ pkgs.jq ]; } ''
              set -euo pipefail

              # Verify immutable mcp.json content and precedence.
              jq -e '
                .mcpServers.shared.command == "shared-cmd"
                and .mcpServers.overrideMe.command == "from-alma"
                and .mcpServers.localOnly.command == "local-cmd"
              ' ${hmEvalMcpImmutable.config.xdg.configFile."alma/mcp.json".source} > /dev/null

              # Verify mutable activation script: fresh creation.
              export XDG_CONFIG_HOME="$TMPDIR/cfg"
              ${hmEvalMcpMutableRun.config.home.activation.almaMcpConfig.data}
              target="$XDG_CONFIG_HOME/alma/mcp.json"
              test -f "$target"
              jq -e '
                .mcpServers.shared.command == "shared-cmd"
                and .mcpServers.overrideMe.command == "from-alma"
                and .mcpServers.localOnly.command == "local-cmd"
              ' "$target" > /dev/null

              # Verify mutable activation script: preserves unmanaged keys and servers.
              cat > "$target" <<'EOF'
              {"theme":"dark","mcpServers":{"guiServer":{"command":"gui-cmd"},"overrideMe":{"command":"stale"}}}
              EOF
              ${hmEvalMcpMutableRun.config.home.activation.almaMcpConfig.data}
              jq -e '
                .theme == "dark"
                and .mcpServers.guiServer.command == "gui-cmd"
                and .mcpServers.shared.command == "shared-cmd"
                and .mcpServers.overrideMe.command == "from-alma"
                and .mcpServers.localOnly.command == "local-cmd"
              ' "$target" > /dev/null

              # Verify mutable activation script: fails cleanly on invalid JSON without clobbering.
              printf '%s' '{invalid json' > "$target"
              if bash -c ${lib.escapeShellArg hmEvalMcpMutableRun.config.home.activation.almaMcpConfig.data} 2>/dev/null; then
                echo "Expected activation script to fail on invalid JSON" >&2
                exit 1
              fi
              test "$(cat "$target")" = '{invalid json'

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
              zstd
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
