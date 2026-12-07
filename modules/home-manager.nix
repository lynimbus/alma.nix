self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.alma;
  system = pkgs.stdenv.hostPlatform.system;
  flakePkgs = self.packages.${system} or { };
  defaultAlmaPkg = pkgs.alma or flakePkgs.alma or null;
  defaultBackupPkg = pkgs.alma-backup or flakePkgs.alma-backup or null;
  defaultDistillPkg = pkgs.alma-memory-distill or flakePkgs.alma-memory-distill or null;

  quoteSystemdArgs = lib.concatMapStringsSep " " (arg: ''"${lib.escape [ "\\" "\"" ] arg}"'');

  distillArgs = [
    "--api-url"
    cfg.memoryDistill.apiUrl
    "--model"
    cfg.memoryDistill.model
    "--rolling-days"
    (toString cfg.memoryDistill.rollingDays)
    "--max-rolling-chars"
    (toString cfg.memoryDistill.maxRollingChars)
    "--max-rolling-lines"
    (toString cfg.memoryDistill.maxRollingLines)
    "--max-total-chars"
    (toString cfg.memoryDistill.maxTotalChars)
    "--max-total-lines"
    (toString cfg.memoryDistill.maxTotalLines)
  ]
  ++ lib.optionals (cfg.memoryDistill.almaDir != null) [
    "--alma-dir"
    cfg.memoryDistill.almaDir
  ]
  ++ lib.optionals (cfg.memoryDistill.stateDir != null) [
    "--state-dir"
    cfg.memoryDistill.stateDir
  ]
  ++ lib.optional cfg.memoryDistill.writeDailyLog "--write-daily-log"
  ++ cfg.memoryDistill.extraArgs;
in
{
  options.programs.alma = {
    enable = lib.mkEnableOption "Alma agent harness and GUI client";

    package = lib.mkOption {
      type = lib.types.package;
      default = defaultAlmaPkg;
      defaultText = lib.literalExpression "pkgs.alma";
      description = "The Alma package to install.";
    };

    autostart.enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Whether to install an XDG autostart desktop entry for Alma on Linux.";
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
        default = "git@github.com:lynimbus/backup.git";
        description = "Git repository URL used by alma-backup.";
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
        default = "*-*-* 04:30:00";
        description = "Systemd OnCalendar schedule for alma-backup.";
      };

      randomizedDelaySec = lib.mkOption {
        type = lib.types.str;
        default = "10min";
        description = "Systemd RandomizedDelaySec for alma-backup.";
      };
    };

    memoryDistill = {
      enable = lib.mkEnableOption "periodic read-only memory distillation from chat_threads.db to MEMORY.md";

      package = lib.mkOption {
        type = lib.types.package;
        default = defaultDistillPkg;
        defaultText = lib.literalExpression "pkgs.alma-memory-distill";
        description = "The alma-memory-distill package to install.";
      };

      calendar = lib.mkOption {
        type = lib.types.str;
        default = "*-*-* 00/6:00:00";
        description = "Systemd OnCalendar schedule for alma-memory-distill.";
      };

      randomizedDelaySec = lib.mkOption {
        type = lib.types.str;
        default = "5min";
        description = "Systemd RandomizedDelaySec for alma-memory-distill.";
      };

      apiUrl = lib.mkOption {
        type = lib.types.str;
        default = "http://127.0.0.1:3425/v1/chat/completions";
        description = "OpenAI-compatible chat completions endpoint URL (Magpie).";
      };

      model = lib.mkOption {
        type = lib.types.str;
        default = "group/all-fast-pool";
        description = "Model identifier used for memory distillation.";
      };

      almaDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for Alma config directory.";
      };

      stateDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for alma-memory-distill state directory.";
      };

      rollingDays = lib.mkOption {
        type = lib.types.ints.positive;
        default = 7;
        description = "Number of days retained in the rolling summary section.";
      };

      maxRollingChars = lib.mkOption {
        type = lib.types.ints.positive;
        default = 2400;
        description = "Character budget for the rolling 7-day summary section.";
      };

      maxRollingLines = lib.mkOption {
        type = lib.types.ints.positive;
        default = 60;
        description = "Line budget for the rolling 7-day summary section.";
      };

      maxTotalChars = lib.mkOption {
        type = lib.types.ints.positive;
        default = 12000;
        description = "Total character budget for MEMORY.md.";
      };

      maxTotalLines = lib.mkOption {
        type = lib.types.ints.positive;
        default = 220;
        description = "Total line budget for MEMORY.md.";
      };

      writeDailyLog = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Whether to also append factual daily log bullets to memory/YYYY-MM-DD.md.";
      };

      extraArgs = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Additional CLI arguments passed to alma-memory-distill.";
      };
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      home.packages = [ cfg.package ];

      xdg.configFile."autostart/com.yetone.alma.desktop" =
        lib.mkIf (cfg.autostart.enable && pkgs.stdenv.hostPlatform.isLinux)
          {
            force = true;
            text = ''
              [Desktop Entry]
              Type=Application
              Name=Alma
              Exec="${cfg.package}/bin/alma-desktop" --mygo-opened-at-login
              Terminal=false
              X-GNOME-Autostart-enabled=true
            '';
          };
    })

    (lib.mkIf cfg.backup.enable {
      home.packages = [ cfg.backup.package ];

      systemd.user.services.alma-backup = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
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
          Environment = [
            "ALMA_BACKUP_REPO=${cfg.backup.repo}"
            "ALMA_BACKUP_BRANCH=${cfg.backup.branch}"
          ]
          ++ lib.optional (cfg.backup.almaDir != null) "ALMA_DIR=${cfg.backup.almaDir}"
          ++ lib.optional (cfg.backup.stateDir != null) "ALMA_BACKUP_STATE=${cfg.backup.stateDir}";
        };
      };

      systemd.user.timers.alma-backup = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        Unit.Description = "Daily backup of Alma data";
        Timer = {
          OnCalendar = cfg.backup.calendar;
          Persistent = true;
          RandomizedDelaySec = cfg.backup.randomizedDelaySec;
          AccuracySec = "1m";
        };
        Install.WantedBy = [ "timers.target" ];
      };
    })

    (lib.mkIf cfg.memoryDistill.enable {
      home.packages = [ cfg.memoryDistill.package ];

      systemd.user.services.alma-memory-distill = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        Unit = {
          Description = "Distill Alma chat history into MEMORY.md";
          After = [ "network-online.target" ];
        };
        Service = {
          Type = "oneshot";
          ExecStart = "${cfg.memoryDistill.package}/bin/alma-memory-distill ${quoteSystemdArgs distillArgs}";
        };
      };

      systemd.user.timers.alma-memory-distill = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        Unit.Description = "Periodic Alma memory distillation";
        Timer = {
          OnCalendar = cfg.memoryDistill.calendar;
          Persistent = true;
          RandomizedDelaySec = cfg.memoryDistill.randomizedDelaySec;
          AccuracySec = "1m";
        };
        Install.WantedBy = [ "timers.target" ];
      };
    })
  ];
}
