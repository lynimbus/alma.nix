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
  defaultMemoryPkg = pkgs.alma-memory or flakePkgs.alma-memory or null;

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

  memoryConfigJson = builtins.toJSON (
    lib.filterAttrs (_: v: v != null) {
      inherit (cfg.memory)
        almaDir
        memoryDir
        stateDir
        compiledMemoryPath
        ;
      hot = {
        inherit (cfg.memory.hot)
          maxHotChars
          profileLimitChars
          preferencesLimitChars
          decisionsLimitChars
          maxEntriesPerBlock
          profileTtlDays
          preferencesTtlDays
          decisionsTtlDays
          gitAuthorName
          gitAuthorEmail
          ;
      };
      cold = lib.filterAttrs (_: v: v != null) {
        inherit (cfg.memory.cold)
          contextBefore
          contextAfter
          obeliskDbPath
          ;
      };
      distill = {
        inherit (cfg.memory.distill)
          apiUrl
          model
          initialLookbackDays
          maxMsgChars
          maxInputChars
          timeout
          retries
          ;
      };
    }
  );

  memorySyncArgs = [
    "sync"
  ]
  ++ lib.optional cfg.memory.distill.archiveOnly "--archive-only"
  ++ cfg.memory.distill.extraArgs;

  mcpServerConfigJson = builtins.toJSON {
    mcpServers = {
      alma-memory = {
        command = "${cfg.memory.package}/bin/alma-memory-mcp";
        args = [ ];
      };
    };
  };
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

    memory = {
      enable = lib.mkEnableOption "tiered hot/cold Alma memory engine (Git MemFS + SQLite FTS5 + CLI/MCP)";

      package = lib.mkOption {
        type = lib.types.package;
        default = defaultMemoryPkg;
        defaultText = lib.literalExpression "pkgs.alma-memory";
        description = "The alma-memory package providing `alma-memory` CLI and `alma-memory-mcp` MCP server.";
      };

      almaDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for Alma config directory (defaults to ~/.config/alma).";
      };

      memoryDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for the Git-tracked MemFS directory (defaults to <almaDir>/memory).";
      };

      stateDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for runtime state and cold SQLite archive directory (defaults to ~/.local/state/alma-memory).";
      };

      compiledMemoryPath = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for the compiled MEMORY.md prompt projection (defaults to <almaDir>/MEMORY.md).";
      };

      distill = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Whether to enable the periodic systemd user timer for cold archiving and hot distillation on Linux.";
        };

        archiveOnly = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = "Only run lossless cold SQLite FTS5 indexing on the timer without calling the distillation LLM API.";
        };

        calendar = lib.mkOption {
          type = lib.types.str;
          default = "*-*-* 00/6:00:00";
          description = "Systemd OnCalendar schedule for alma-memory-sync.";
        };

        randomizedDelaySec = lib.mkOption {
          type = lib.types.str;
          default = "5min";
          description = "Systemd RandomizedDelaySec for alma-memory-sync.";
        };

        apiUrl = lib.mkOption {
          type = lib.types.str;
          default = "http://127.0.0.1:3425/v1/chat/completions";
          description = "OpenAI-compatible chat completions endpoint URL (Magpie).";
        };

        model = lib.mkOption {
          type = lib.types.str;
          default = "group/all-fast-pool";
          description = "Model identifier used for hot-layer distillation.";
        };

        initialLookbackDays = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 7;
          description = "Lookback window in days on first hot distillation when no cursor exists.";
        };

        maxMsgChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 1600;
          description = "Per-message char cap sent to the distillation prompt (cold archive remains lossless).";
        };

        maxInputChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 24000;
          description = "Maximum characters per distillation API request chunk.";
        };

        timeout = lib.mkOption {
          type = lib.types.ints.positive;
          default = 120;
          description = "HTTP request timeout in seconds for distillation calls.";
        };

        retries = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 1;
          description = "Retry count when model output fails strict JSON patch validation.";
        };

        extraArgs = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = "Additional CLI arguments appended to `alma-memory sync`.";
        };
      };

      hot = {
        maxHotChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 4800;
          description = "Combined character budget across all resident hot memory blocks.";
        };

        profileLimitChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 1600;
          description = "Character budget for system/profile.md.";
        };

        preferencesLimitChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 1400;
          description = "Character budget for system/preferences.md.";
        };

        decisionsLimitChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 1800;
          description = "Character budget for system/decisions.md.";
        };

        maxEntriesPerBlock = lib.mkOption {
          type = lib.types.ints.positive;
          default = 20;
          description = "Maximum active entries per resident hot block before oldest entries sink to archive/.";
        };

        profileTtlDays = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 365;
          description = "Staleness TTL in days for non-pinned profile entries (0 disables TTL).";
        };

        preferencesTtlDays = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 180;
          description = "Staleness TTL in days for non-pinned preferences entries (0 disables TTL).";
        };

        decisionsTtlDays = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 30;
          description = "Staleness TTL in days for non-pinned active decision entries before sinking to archive/.";
        };

        gitAuthorName = lib.mkOption {
          type = lib.types.str;
          default = "alma-memory";
          description = "Local git user.name configured inside the MemFS repository.";
        };

        gitAuthorEmail = lib.mkOption {
          type = lib.types.str;
          default = "alma-memory@local";
          description = "Local git user.email configured inside the MemFS repository.";
        };
      };

      cold = {
        contextBefore = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 2;
          description = "Default number of preceding verbatim turns included around cold search hits.";
        };

        contextAfter = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 2;
          description = "Default number of following verbatim turns included around cold search hits.";
        };

        obeliskDbPath = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional path to an external Obelisk SQLite DB (e.g. ~/.obelisk/obelisk.sqlite) for read-only federated queries.";
        };
      };

      mcp = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Whether to emit the declarative MCP server definition snippet at ~/.config/alma-memory/mcp-server.json.";
        };
      };
    };

    memoryDistill = {
      enable = lib.mkEnableOption "legacy periodic memory distillation (deprecated: migrate to programs.alma.memory)";

      package = lib.mkOption {
        type = lib.types.package;
        default = defaultDistillPkg;
        defaultText = lib.literalExpression "pkgs.alma-memory-distill";
        description = "The legacy alma-memory-distill package to install.";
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
    {
      assertions = [
        {
          assertion = !(cfg.memory.enable && cfg.memoryDistill.enable);
          message = "programs.alma.memory and legacy programs.alma.memoryDistill both write MEMORY.md and cannot be enabled at the same time; disable memoryDistill and run `alma-memory migrate` if importing an existing MEMORY.md.";
        }
      ];

      warnings = lib.optional cfg.memoryDistill.enable "programs.alma.memoryDistill is deprecated; switch to programs.alma.memory for Git-tracked hot memory blocks, cold FTS5 archive, and CLI/MCP entry points.";
    }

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

    (lib.mkIf cfg.memory.enable {
      home.packages = [ cfg.memory.package ];

      xdg.configFile."alma-memory/config.json".text = memoryConfigJson;

      xdg.configFile."alma-memory/mcp-server.json" = lib.mkIf cfg.memory.mcp.enable {
        text = mcpServerConfigJson;
      };

      systemd.user.services.alma-memory-sync =
        lib.mkIf (cfg.memory.distill.enable && pkgs.stdenv.hostPlatform.isLinux)
          {
            Unit = {
              Description = "Sync Alma cold FTS5 archive and distill hot Git MemFS blocks";
              After = lib.optional (!cfg.memory.distill.archiveOnly) "network-online.target";
            };
            Service = {
              Type = "oneshot";
              ExecStart = "${cfg.memory.package}/bin/alma-memory ${quoteSystemdArgs memorySyncArgs}";
            };
          };

      systemd.user.timers.alma-memory-sync =
        lib.mkIf (cfg.memory.distill.enable && pkgs.stdenv.hostPlatform.isLinux)
          {
            Unit.Description = "Periodic Alma hot/cold memory sync and distillation";
            Timer = {
              OnCalendar = cfg.memory.distill.calendar;
              Persistent = true;
              RandomizedDelaySec = cfg.memory.distill.randomizedDelaySec;
              AccuracySec = "1m";
            };
            Install.WantedBy = [ "timers.target" ];
          };
    })

    (lib.mkIf cfg.memoryDistill.enable {
      home.packages = [ cfg.memoryDistill.package ];

      systemd.user.services.alma-memory-distill = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        Unit = {
          Description = "Distill Alma chat history into MEMORY.md (legacy)";
          After = [ "network-online.target" ];
        };
        Service = {
          Type = "oneshot";
          ExecStart = "${cfg.memoryDistill.package}/bin/alma-memory-distill ${quoteSystemdArgs distillArgs}";
        };
      };

      systemd.user.timers.alma-memory-distill = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        Unit.Description = "Periodic Alma memory distillation (legacy)";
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
