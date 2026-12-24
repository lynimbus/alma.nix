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
        default = "*-*-* 04:30:00";
        description = "Systemd OnCalendar schedule for alma-backup.";
      };

      randomizedDelaySec = lib.mkOption {
        type = lib.types.str;
        default = "10min";
        description = "Systemd RandomizedDelaySec for alma-backup.";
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
              Exec=alma-desktop --mygo-opened-at-login
              Terminal=false
              X-GNOME-Autostart-enabled=true
            '';
          };
    })

    (lib.mkIf cfg.backup.enable {
      assertions = [
        {
          assertion = cfg.backup.repo != "";
          message = "programs.alma.backup.repo must be set when programs.alma.backup.enable is true.";
        }
      ];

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
  ];
}
