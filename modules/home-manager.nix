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
  defaultMemoryPkg = pkgs.alma-memory or flakePkgs.alma-memory or null;

  quoteSystemdArgs = lib.concatMapStringsSep " " (arg: ''"${lib.escape [ "\\" "\"" ] arg}"'');

  mkDagAfter =
    after: data:
    if lib ? hm && lib.hm ? dag && lib.hm.dag ? entryAfter then
      lib.hm.dag.entryAfter after data
    else
      {
        inherit after data;
      };

  mcpCommand =
    if cfg.memory.mcp.command != null then
      cfg.memory.mcp.command
    else
      "${cfg.memory.package}/bin/alma-memory-mcp";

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
          workingStateLimitChars
          maxEntriesPerBlock
          workingStateMaxEntries
          profileTtlDays
          preferencesTtlDays
          decisionsTtlDays
          workingStateTtlHours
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
        selector = lib.filterAttrs (_: v: v != null) {
          enabled = cfg.memory.cold.selector.enable;
          inherit (cfg.memory.cold.selector)
            mode
            maxCandidates
            maxSelected
            snippetChars
            minScore
            apiUrl
            model
            timeout
            ;
        };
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
      mcp = {
        inherit (cfg.memory.mcp)
          serverName
          selectorTimeout
          includeMemories
          almaApiUrl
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
      ${cfg.memory.mcp.serverName} = {
        command = mcpCommand;
        args = [ ];
      };
    };
  };

  almaMemorySettingsJson = builtins.toJSON {
    memory = {
      enabled = true;
      source = "mcp";
      mcpServer = cfg.memory.mcp.serverName;
      autoRetrieve = cfg.memory.mcp.configureAlmaMemory.autoRetrieve;
      autoSummarize = false;
      maxRetrievedMemories = cfg.memory.mcp.configureAlmaMemory.maxRetrievedMemories;
    };
  };

  syncAlmaArgs = [
    "sync-alma"
    "--server-name"
    cfg.memory.mcp.serverName
    "--command"
    mcpCommand
    "--alma-api-url"
    cfg.memory.mcp.almaApiUrl
  ]
  ++ lib.optionals (cfg.memory.almaDir != null) [
    "--alma-dir"
    cfg.memory.almaDir
  ]
  ++ lib.optional (!cfg.memory.mcp.syncAlmaMcpJson) "--no-mcp-json"
  ++ lib.optionals cfg.memory.mcp.configureAlmaMemory.enable (
    [
      "--configure-alma-memory"
      "--max-retrieved"
      (toString cfg.memory.mcp.configureAlmaMemory.maxRetrievedMemories)
    ]
    ++ lib.optional (!cfg.memory.mcp.configureAlmaMemory.autoRetrieve) "--no-auto-retrieve"
  );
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

        workingStateLimitChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 600;
          description = "Dedicated character budget for rolling 72h system/working_state.md (independent from slow-variable maxHotChars).";
        };

        maxEntriesPerBlock = lib.mkOption {
          type = lib.types.ints.positive;
          default = 20;
          description = "Maximum active entries per resident hot block before oldest entries sink to archive/.";
        };

        workingStateMaxEntries = lib.mkOption {
          type = lib.types.ints.positive;
          default = 8;
          description = "Maximum active entries in rolling system/working_state.md.";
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

        workingStateTtlHours = lib.mkOption {
          type = lib.types.ints.positive;
          default = 72;
          description = "Rolling retention window in hours for system/working_state.md (expired entries are dropped without archiving).";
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
          description = "Optional path to an external Obelisk SQLite DB (e.g. ~/.obelisk/obelisk.sqlite) automatically federated read-only as a cold-layer retrieval supplement.";
        };

        selector = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Whether to enable Claude Code memorySelector-style lightweight relevance filtering and summary on cold search.";
          };

          mode = lib.mkOption {
            type = lib.types.enum [
              "auto"
              "heuristic"
              "llm"
              "off"
            ];
            default = "auto";
            description = "Relevance selector mode: 'auto' tries the fast LLM side-query with automatic local heuristic fallback, 'heuristic' runs purely locally with zero API calls, 'llm' uses LLM selection, and 'off' disables selection.";
          };

          maxCandidates = lib.mkOption {
            type = lib.types.ints.positive;
            default = 20;
            description = "Maximum cold candidate hits fetched across local archive and external Obelisk DB before relevance filtering.";
          };

          maxSelected = lib.mkOption {
            type = lib.types.ints.positive;
            default = 5;
            description = "Maximum relevant cold hits kept by the selector.";
          };

          snippetChars = lib.mkOption {
            type = lib.types.ints.positive;
            default = 240;
            description = "Maximum snippet characters per candidate included in the lightweight selector manifest.";
          };

          minScore = lib.mkOption {
            type = lib.types.float;
            default = 0.35;
            description = "Minimum heuristic relevance score threshold (0.0 to 1.0) for filtering weak keyword matches.";
          };

          apiUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Optional override for the selector OpenAI-compatible chat completions URL (defaults to distill.apiUrl).";
          };

          model = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Optional override for the fast model used by the selector side-query (defaults to distill.model).";
          };

          timeout = lib.mkOption {
            type = lib.types.ints.positive;
            default = 15;
            description = "HTTP timeout in seconds for the lightweight LLM selector side-query.";
          };
        };
      };

      mcp = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Whether to emit the declarative MCP server snippet (~/.config/alma-memory/mcp-server.json) and Alma memory settings snippet (~/.config/alma-memory/alma-memory-settings.json).";
        };

        serverName = lib.mkOption {
          type = lib.types.str;
          default = "alma-memory";
          description = "MCP server name matching Alma's `settings.memory.mcpServer` and `~/.config/alma/mcp.json`.";
        };

        command = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional override for the MCP executable command (defaults to `<alma-memory>/bin/alma-memory-mcp`; set to `\"alma-memory-mcp\"` to resolve via PATH).";
        };

        selectorTimeout = lib.mkOption {
          type = lib.types.ints.positive;
          default = 5;
          description = "HTTP timeout cap in seconds for the LLM selector inside MCP `memory_search`, kept under Alma's 8-second MCP memory retrieval timeout so `auto` mode degrades cleanly to heuristic.";
        };

        includeMemories = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Whether MCP `memory_search` also includes matching structured memories (hot/archive/obelisk) in the returned `memories` list alongside cold conversation hits.";
        };

        almaApiUrl = lib.mkOption {
          type = lib.types.str;
          default = "http://127.0.0.1:23001";
          description = "Local Alma HTTP API base URL used by `alma-memory sync-alma`.";
        };

        syncAlmaMcpJson = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Whether to non-destructively register/update `mcpServers.<serverName>` in `~/.config/alma/mcp.json` on Home Manager activation (preserving all other MCP servers and env vars to prevent Nix store-path drift).";
        };

        configureAlmaMemory = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Whether to also configure Alma's `settings.memory` (`source = \"mcp\"`, `mcpServer = <serverName>`, `autoRetrieve`, `autoSummarize = false`) via Alma's local HTTP API during activation when Alma is running.";
          };

          autoRetrieve = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Value written to Alma's `settings.memory.autoRetrieve` when `configureAlmaMemory.enable` is true (and in the emitted `alma-memory-settings.json` snippet).";
          };

          maxRetrievedMemories = lib.mkOption {
            type = lib.types.ints.between 1 20;
            default = 5;
            description = "Value written to Alma's `settings.memory.maxRetrievedMemories` (1-20) when `configureAlmaMemory.enable` is true.";
          };
        };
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

      xdg.configFile."alma-memory/alma-memory-settings.json" = lib.mkIf cfg.memory.mcp.enable {
        text = almaMemorySettingsJson;
      };

      home.activation.almaMemorySyncAlma =
        lib.mkIf
          (
            cfg.memory.mcp.enable
            && (cfg.memory.mcp.syncAlmaMcpJson || cfg.memory.mcp.configureAlmaMemory.enable)
          )
          (
            mkDagAfter [ "writeBoundary" ] ''
              if [ -n "''${DRY_RUN:-}" ]; then
                ${lib.escapeShellArg "${cfg.memory.package}/bin/alma-memory"} ${lib.escapeShellArgs syncAlmaArgs} --dry-run
              else
                ${lib.escapeShellArg "${cfg.memory.package}/bin/alma-memory"} ${lib.escapeShellArgs syncAlmaArgs}
              fi
            ''
          );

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
  ];
}
