self:
{
  config,
  lib,
  options,
  pkgs,
  ...
}:
let
  cfg = config.programs.alma;
  system = pkgs.stdenv.hostPlatform.system;
  isLinux = pkgs.stdenv.hostPlatform.isLinux;
  isDarwin = pkgs.stdenv.hostPlatform.isDarwin;
  flakePkgs = self.packages.${system} or { };
  defaultAlmaPkg = pkgs.alma or flakePkgs.alma or null;
  defaultBackupPkg = pkgs.alma-backup or flakePkgs.alma-backup or null;

  jsonFormat = pkgs.formats.json { };

  mcpCfg = config.programs.mcp or { };
  mcpEnabled = mcpCfg.enable or false;
  sharedMcpServers = lib.optionalAttrs (cfg.enableMcpIntegration && mcpEnabled) (
    mcpCfg.servers or { }
  );
  effectiveMcpServers = sharedMcpServers // cfg.mcpServers;
  hasMcpServers = effectiveMcpServers != { };
  declarativeMcpJson = jsonFormat.generate "alma-mcp.json" {
    mcpServers = effectiveMcpServers;
  };
  mcpTargetExpr =
    if config ? xdg && config.xdg ? configHome && config.xdg.configHome != null then
      lib.escapeShellArg "${config.xdg.configHome}/alma/mcp.json"
    else
      ''"''${XDG_CONFIG_HOME:-$HOME/.config}/alma/mcp.json"'';
  entryAfter =
    if lib ? hm && lib.hm ? dag && lib.hm.dag ? entryAfter then
      lib.hm.dag.entryAfter
    else
      after: data: {
        inherit after data;
        before = [ ];
      };

  defaultCalendar = "*-*-* 04:30:00";
  defaultRandomizedDelaySec = "10min";
  defaultLaunchdCalendarInterval = {
    Hour = 4;
    Minute = 30;
  };
  packageExplicitlySet = options.programs.alma.package.highestPrio < 1500;
  launchdIntervalExplicitlySet =
    options.programs.alma.backup.launchd.calendarInterval.highestPrio < 1500;

  hasEmbeddedCredentials =
    builtins.match "^https?://[^/@]+@.*" cfg.backup.repo != null
    || builtins.match "^[a-zA-Z][a-zA-Z0-9+.-]*://[^/@]*:[^/@]+@.*" cfg.backup.repo != null;

  backupEnv = {
    ALMA_BACKUP_REPO = cfg.backup.repo;
    ALMA_BACKUP_BRANCH = cfg.backup.branch;
  }
  // lib.optionalAttrs (cfg.backup.almaDir != null) {
    ALMA_DIR = cfg.backup.almaDir;
  }
  // lib.optionalAttrs (cfg.backup.stateDir != null) {
    ALMA_BACKUP_STATE = cfg.backup.stateDir;
  };

  systemdBackupEnv =
    backupEnv
    // lib.optionalAttrs (config ? xdg && config.xdg ? configHome && config.xdg.configHome != null) {
      XDG_CONFIG_HOME = config.xdg.configHome;
    }
    // lib.optionalAttrs (config ? xdg && config.xdg ? stateHome && config.xdg.stateHome != null) {
      XDG_STATE_HOME = config.xdg.stateHome;
    };
in
{
  options.programs.alma = {
    enable = lib.mkEnableOption "Alma agent harness and GUI client";

    package = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = defaultAlmaPkg;
      defaultText = lib.literalExpression "pkgs.alma or null";
      description = "The Alma package to install. Set to null to manage Alma configuration without installing a package.";
    };

    autostart.enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Whether to install an XDG autostart desktop entry for Alma on Linux.";
    };

    mcpServers = lib.mkOption {
      type = lib.types.attrsOf jsonFormat.type;
      default = { };
      description = "Declarative MCP server definitions to merge into Alma's mcp.json.";
    };

    enableMcpIntegration = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Whether to integrate MCP server definitions from programs.mcp.servers into Alma's mcp.json.";
    };

    mutableMcpConfig = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Whether to merge declarative MCP servers into a mutable mcp.json via a Home Manager activation script instead of linking an immutable Nix store file.";
    };

    backup = {
      enable = lib.mkEnableOption "daily backup of Alma data via alma-backup";

      package = lib.mkOption {
        type = lib.types.package;
        default = defaultBackupPkg;
        defaultText = lib.literalExpression "pkgs.alma-backup";
        description = "The alma-backup package to install.";
      };

      repo = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "Git repository URL used by alma-backup (e.g. git@github.com:user/backup.git).";
      };

      branch = lib.mkOption {
        type = lib.types.str;
        default = "main";
        description = "Git branch used by alma-backup.";
      };

      almaDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for ALMA_DIR passed to alma-backup.";
      };

      stateDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for ALMA_BACKUP_STATE passed to alma-backup.";
      };

      calendar = lib.mkOption {
        type = lib.types.str;
        default = defaultCalendar;
        description = "Systemd OnCalendar schedule for alma-backup on Linux.";
      };

      randomizedDelaySec = lib.mkOption {
        type = lib.types.str;
        default = defaultRandomizedDelaySec;
        description = "Systemd RandomizedDelaySec for alma-backup on Linux.";
      };

      launchd = {
        calendarInterval = lib.mkOption {
          type =
            let
              calendarDict = lib.types.attrsOf lib.types.int;
            in
            lib.types.either calendarDict (lib.types.listOf calendarDict);
          default = defaultLaunchdCalendarInterval;
          description = "macOS launchd StartCalendarInterval schedule for alma-backup (a calendar dictionary or list of dictionaries).";
        };

        standardOutPath = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional path for the macOS launchd agent StandardOutPath log file.";
        };

        standardErrorPath = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional path for the macOS launchd agent StandardErrorPath log file.";
        };
      };
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      assertions = [
        {
          assertion = cfg.package != null || packageExplicitlySet;
          message = ''
            programs.alma.enable is true on ${system}, but no default Alma package is available (supported platforms: x86_64-linux, aarch64-linux, x86_64-darwin, aarch64-darwin).
            Disable programs.alma.enable, set programs.alma.package to a custom package, or explicitly set programs.alma.package = null for config-only management.
          '';
        }
      ];

      home.packages = lib.optional (cfg.package != null) cfg.package;

      xdg.configFile = lib.mkMerge [
        (lib.mkIf (cfg.autostart.enable && isLinux && cfg.package != null) {
          "autostart/com.yetone.alma.desktop" = {
            force = true;
            text = ''
              [Desktop Entry]
              Type=Application
              Name=Alma
              Exec=alma-desktop --mygo-opened-at-login
              Terminal=false
              X-GNOME-Autostart-enabled=true
            '';
          };
        })
        (lib.mkIf (!cfg.mutableMcpConfig && hasMcpServers) {
          "alma/mcp.json".source = declarativeMcpJson;
        })
      ];

      home.activation.almaMcpConfig = lib.mkIf (cfg.mutableMcpConfig && hasMcpServers) (
        entryAfter [ "writeBoundary" ] ''
          (
            set -euo pipefail
            target=${mcpTargetExpr}
            declarative=${lib.escapeShellArg declarativeMcpJson}
            jq_bin=${lib.escapeShellArg (lib.getExe pkgs.jq)}

            if [[ -n "''${DRY_RUN:-}" ]]; then
              echo "alma: would update $target"
              exit 0
            fi

            umask 0077
            mkdir -p "$(dirname "$target")"
            tmp="$(mktemp "$target.XXXXXX")"
            trap 'rm -f "$tmp"' EXIT

            if [[ -e "$target" ]]; then
              if ! "$jq_bin" --slurpfile decl "$declarative" '
                if type != "object" then
                  error("expected top-level JSON object")
                elif (.mcpServers != null and (.mcpServers | type) != "object") then
                  error("expected mcpServers to be a JSON object")
                else
                  .mcpServers = ((.mcpServers // {}) + $decl[0].mcpServers)
                end
              ' "$target" > "$tmp"; then
                echo "alma: failed to merge MCP config because $target is not valid JSON; leaving existing file untouched" >&2
                exit 1
              fi
            else
              cp "$declarative" "$tmp"
            fi

            chmod 0600 "$tmp"
            mv -f "$tmp" "$target"
            trap - EXIT
          )
        ''
      );
    })

    (lib.mkIf cfg.backup.enable {
      assertions = [
        {
          assertion = cfg.backup.repo != "";
          message = "programs.alma.backup.repo must be set when programs.alma.backup.enable is true.";
        }
        {
          assertion = !hasEmbeddedCredentials;
          message = "programs.alma.backup.repo must not embed credentials in the URL because it is stored in the Nix store and service configuration; use SSH keys or a Git credential helper instead.";
        }
      ];

      warnings =
        lib.optional
          (
            isDarwin
            && (
              cfg.backup.calendar != defaultCalendar || cfg.backup.randomizedDelaySec != defaultRandomizedDelaySec
            )
            && !launchdIntervalExplicitlySet
          )
          ''
            programs.alma.backup.calendar and programs.alma.backup.randomizedDelaySec are Linux systemd-only options and are ignored on macOS.
            Set programs.alma.backup.launchd.calendarInterval to customize the macOS backup schedule.
          ''
        ++ lib.optional (!isLinux && !isDarwin) ''
          programs.alma.backup.enable is true on ${system}, where automatic backup scheduling is unavailable (supported on Linux via systemd and macOS via launchd).
          The alma-backup package will still be installed for manual execution.
        '';

      home.packages = [ cfg.backup.package ];

      systemd.user.services.alma-backup = lib.mkIf isLinux {
        Unit = {
          Description = "Back up Alma data";
          After = [ "network-online.target" ];
          StartLimitIntervalSec = "2h";
          StartLimitBurst = 3;
        };
        Service = {
          Type = "oneshot";
          ExecStart = "${cfg.backup.package}/bin/alma-backup";
          Restart = "on-failure";
          RestartSec = "10min";
          UMask = "0077";
          NoNewPrivileges = true;
          Environment = lib.mapAttrsToList (name: value: "${name}=${value}") systemdBackupEnv;
        };
      };

      systemd.user.timers.alma-backup = lib.mkIf isLinux {
        Unit.Description = "Daily backup of Alma data";
        Timer = {
          OnCalendar = cfg.backup.calendar;
          Persistent = true;
          RandomizedDelaySec = cfg.backup.randomizedDelaySec;
          AccuracySec = "1m";
        };
        Install.WantedBy = [ "timers.target" ];
      };

      launchd.agents.alma-backup = lib.mkIf isDarwin {
        enable = true;
        config = {
          ProgramArguments = [ "${cfg.backup.package}/bin/alma-backup" ];
          ProcessType = "Background";
          StartCalendarInterval = cfg.backup.launchd.calendarInterval;
          EnvironmentVariables = backupEnv;
          Umask = 63;
        }
        // lib.optionalAttrs (cfg.backup.launchd.standardOutPath != null) {
          StandardOutPath = cfg.backup.launchd.standardOutPath;
        }
        // lib.optionalAttrs (cfg.backup.launchd.standardErrorPath != null) {
          StandardErrorPath = cfg.backup.launchd.standardErrorPath;
        };
      };
    })
  ];
}
