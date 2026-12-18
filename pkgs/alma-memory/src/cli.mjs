/**
 * Command-line interface for alma-memory.
 * Supports: sync, archive, distill, sweep, compile, blocks, set, retire,
 * search, context, obelisk, history, rollback, migrate, status, mcp.
 */

import { parseArgs } from "node:util";

import { createObeliskQueryApi } from "./cold-store.mjs";
import { resolveConfig } from "./config.mjs";
import { MemoryError } from "./errors.mjs";
import { getMemoryHistory } from "./git-store.mjs";
import {
  ALL_HOT_BLOCKS,
  formatHotEntryLine,
  isRollingBlock,
  loadHotState,
  projectHotBlocksAsOf,
} from "./hot-store.mjs";
import { startMcpServer } from "./mcp.mjs";
import { searchColdWithSelector } from "./selector.mjs";
import {
  compileMemoryBlocks,
  getMemoryStatus,
  migrateLegacyMemory,
  retireHotEntry,
  rollbackHotMemory,
  runSync,
  sweepHotMemory,
  syncAlmaIntegration,
  upsertHotEntry,
} from "./service.mjs";

function parseIntOpt(raw, name) {
  const val = Number.parseInt(raw, 10);
  if (!Number.isFinite(val)) {
    throw new MemoryError(`invalid integer for --${name}: ${raw}`);
  }
  return val;
}

function parseFloatOpt(raw, name) {
  const val = Number.parseFloat(raw);
  if (!Number.isFinite(val) || val <= 0) {
    throw new MemoryError(`invalid number for --${name}: ${raw}`);
  }
  return val;
}

export function printHelp() {
  console.log(`Usage: alma-memory <command> [options]

Tiered hot/cold memory engine for Alma (Git MemFS blocks + Node 24 SQLite FTS5 archive + MCP).

Commands:
  sync                  Sync cold lossless archive + distill hot blocks + Git commit + compile MEMORY.md
  archive               Index chat_threads.db into cold SQLite FTS5 archive only (no LLM calls)
  distill               Run hot-layer LLM distillation only
  sweep                 Sink expired / stale / over-budget hot entries to archive/ and recompile MEMORY.md
  compile               Recompile MEMORY.md from memory/system/*.md
  blocks [block]        Show active hot blocks (profile | preferences | decisions | working_state)
  set                   Add or explicitly override a hot block entry (auto Git commit)
  retire                Explicitly invalidate and sink a hot block entry to archive/
  search [query]        Search cold FTS5 archive by keyword, file path, project, or time range
  context               Fetch verbatim surrounding turns or slice a session by turn/time/grep
  ls [virtual-path]     Browse raw archived conversation logs like a filesystem (/, /dates/YYYY-MM-DD, /projects/<name>)
  cat <path-or-session> Read a raw archived session log directly (supports #L<start>-L<end>, --from-turn/--to-turn, --grep)
  obelisk <action>      Obelisk-compatible query CLI (overview|sessions|search|messages|memories|fs|sql)
  history               Show Git commit history for hot memory blocks
  rollback <commit>     Safely restore hot blocks to a previous Git commit and recompile MEMORY.md
  migrate               Import legacy monolithic MEMORY.md into hot MemFS blocks
  sync-alma             Register/update alma-memory in ~/.config/alma/mcp.json (and optionally Alma memory settings)
  status                Show hot budgets, Git HEAD, cold archive stats, MCP status, and cursors
  mcp                   Run MCP JSON-RPC 2.0 server over stdio

Global Options:
  --config <path>                Config JSON path (default: ~/.config/alma-memory/config.json)
  --ignore-config-file           Ignore ~/.config/alma-memory/config.json
  --alma-dir <path>              Alma config directory (default: ~/.config/alma)
  --memory-dir <path>            Git-tracked MemFS directory (default: <alma-dir>/memory)
  --state-dir <path>             Runtime state & cold archive dir (default: ~/.local/state/alma-memory)
  --db-path <path>               Override path to Alma chat_threads.db
  --archive-db <path>            Override path to cold archive.sqlite
  --compiled-memory-path <path>  Override output MEMORY.md path
  --obelisk-db <path>            Optional external Obelisk SQLite DB path (read-only, auto-federated)
  --local-only / --no-obelisk    Query local cold archive only even if obeliskDbPath is configured
  --selector-mode <mode>         Cold relevance selector mode: auto | heuristic | llm | off
  --no-selector                  Disable cold relevance selector
  --summary-only                 Emit lightweight relevance summaries without full context turns
  --json                         Emit machine-readable JSON output
  -h, --help                     Show this help message`);
}

export function parseCli(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      json: { type: "boolean", default: false },
      config: { type: "string" },
      "ignore-config-file": { type: "boolean", default: false },
      "alma-dir": { type: "string" },
      "memory-dir": { type: "string" },
      "state-dir": { type: "string" },
      "db-path": { type: "string" },
      "archive-db": { type: "string" },
      "compiled-memory-path": { type: "string" },
      "obelisk-db": { type: "string" },

      // Sync / distill options
      "api-url": { type: "string" },
      model: { type: "string" },
      "api-key": { type: "string" },
      timeout: { type: "string" },
      retries: { type: "string" },
      "initial-lookback-days": { type: "string" },
      "max-msg-chars": { type: "string" },
      "max-input-chars": { type: "string" },
      "full-history": { type: "boolean", default: false },
      "archive-only": { type: "boolean", default: false },
      "distill-only": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },

      // Hot block tuning / mutations
      "max-hot-chars": { type: "string" },
      "max-entries-per-block": { type: "string" },
      "profile-limit-chars": { type: "string" },
      "preferences-limit-chars": { type: "string" },
      "decisions-limit-chars": { type: "string" },
      "working-state-limit-chars": { type: "string" },
      "working-state-max-entries": { type: "string" },
      "profile-ttl-days": { type: "string" },
      "preferences-ttl-days": { type: "string" },
      "decisions-ttl-days": { type: "string" },
      "working-state-ttl-hours": { type: "string" },
      block: { type: "string" },
      key: { type: "string" },
      content: { type: "string" },
      timestamp: { type: "string" },
      "valid-from": { type: "string" },
      supersedes: { type: "string", multiple: true },
      expires: { type: "string" },
      pinned: { type: "boolean", default: false },
      source: { type: "string" },
      reason: { type: "string" },
      force: { type: "boolean", default: false },
      archived: { type: "boolean", default: false },
      "as-of": { type: "string" },
      "include-superseded": { type: "boolean", default: false },
      "active-only": { type: "boolean", default: false },
      commit: { type: "boolean", default: false },
      "legacy-memory": { type: "string" },

      // Cold search / Obelisk / virtual log FS & selector options
      query: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      project: { type: "string" },
      file: { type: "string" },
      session: { type: "string" },
      message: { type: "string" },
      turn: { type: "string" },
      "from-turn": { type: "string" },
      "to-turn": { type: "string" },
      grep: { type: "string" },
      role: { type: "string" },
      tier: { type: "string" },
      target: { type: "string" },
      before: { type: "string" },
      after: { type: "string" },
      limit: { type: "string" },
      offset: { type: "string" },
      "include-obelisk": { type: "boolean", default: false },
      "no-obelisk": { type: "boolean", default: false },
      "local-only": { type: "boolean", default: false },
      "selector-mode": { type: "string" },
      "no-selector": { type: "boolean", default: false },
      "max-selected": { type: "string" },
      "max-candidates": { type: "string" },
      "context-hint": { type: "string" },
      "exclude-id": { type: "string", multiple: true },
      "summary-only": { type: "boolean", default: false },
      "raw-fts": { type: "boolean", default: false },

      // Alma native MCP integration options (sync-alma)
      "server-name": { type: "string" },
      command: { type: "string" },
      "alma-api-url": { type: "string" },
      "no-mcp-json": { type: "boolean", default: false },
      "configure-alma-memory": { type: "boolean", default: false },
      "no-auto-retrieve": { type: "boolean", default: false },
      "max-retrieved": { type: "string" },
    },
  });

  const hotOverrides = {};
  if (values["max-hot-chars"]) hotOverrides.maxHotChars = parseIntOpt(values["max-hot-chars"], "max-hot-chars");
  if (values["max-entries-per-block"])
    hotOverrides.maxEntriesPerBlock = parseIntOpt(values["max-entries-per-block"], "max-entries-per-block");
  if (values["profile-limit-chars"])
    hotOverrides.profileLimitChars = parseIntOpt(values["profile-limit-chars"], "profile-limit-chars");
  if (values["preferences-limit-chars"])
    hotOverrides.preferencesLimitChars = parseIntOpt(values["preferences-limit-chars"], "preferences-limit-chars");
  if (values["decisions-limit-chars"])
    hotOverrides.decisionsLimitChars = parseIntOpt(values["decisions-limit-chars"], "decisions-limit-chars");
  if (values["working-state-limit-chars"])
    hotOverrides.workingStateLimitChars = parseIntOpt(
      values["working-state-limit-chars"],
      "working-state-limit-chars",
    );
  if (values["working-state-max-entries"])
    hotOverrides.workingStateMaxEntries = parseIntOpt(
      values["working-state-max-entries"],
      "working-state-max-entries",
    );
  if (values["profile-ttl-days"]) hotOverrides.profileTtlDays = parseIntOpt(values["profile-ttl-days"], "profile-ttl-days");
  if (values["preferences-ttl-days"])
    hotOverrides.preferencesTtlDays = parseIntOpt(values["preferences-ttl-days"], "preferences-ttl-days");
  if (values["decisions-ttl-days"])
    hotOverrides.decisionsTtlDays = parseIntOpt(values["decisions-ttl-days"], "decisions-ttl-days");
  if (values["working-state-ttl-hours"])
    hotOverrides.workingStateTtlHours = parseIntOpt(
      values["working-state-ttl-hours"],
      "working-state-ttl-hours",
    );

  const coldOverrides = {};
  if (values["obelisk-db"]) coldOverrides.obeliskDbPath = values["obelisk-db"];
  if (values.before !== undefined) coldOverrides.contextBefore = parseIntOpt(values.before, "before");
  if (values.after !== undefined) coldOverrides.contextAfter = parseIntOpt(values.after, "after");
  const selectorOverrides = {};
  if (values["selector-mode"]) selectorOverrides.mode = values["selector-mode"];
  if (values["no-selector"]) selectorOverrides.enabled = false;
  if (values["max-selected"])
    selectorOverrides.maxSelected = parseIntOpt(values["max-selected"], "max-selected");
  if (values["max-candidates"])
    selectorOverrides.maxCandidates = parseIntOpt(values["max-candidates"], "max-candidates");
  if (Object.keys(selectorOverrides).length > 0) {
    coldOverrides.selector = selectorOverrides;
  }

  const distillOverrides = {};
  if (values["api-url"]) distillOverrides.apiUrl = values["api-url"];
  if (values.model) distillOverrides.model = values.model;
  if (values["api-key"]) distillOverrides.apiKey = values["api-key"];
  if (values.timeout) distillOverrides.timeout = parseFloatOpt(values.timeout, "timeout");
  if (values.retries) distillOverrides.retries = parseIntOpt(values.retries, "retries");
  if (values["initial-lookback-days"])
    distillOverrides.initialLookbackDays = parseIntOpt(values["initial-lookback-days"], "initial-lookback-days");
  if (values["max-msg-chars"]) distillOverrides.maxMsgChars = parseIntOpt(values["max-msg-chars"], "max-msg-chars");
  if (values["max-input-chars"])
    distillOverrides.maxInputChars = parseIntOpt(values["max-input-chars"], "max-input-chars");

  const cfg = resolveConfig({
    configPath: values.config ?? null,
    ignoreConfigFile: values["ignore-config-file"],
    almaDir: values["alma-dir"] ?? null,
    memoryDir: values["memory-dir"] ?? null,
    stateDir: values["state-dir"] ?? null,
    dbPath: values["db-path"] ?? null,
    archiveDbPath: values["archive-db"] ?? null,
    compiledMemoryPath: values["compiled-memory-path"] ?? null,
    hot: hotOverrides,
    cold: coldOverrides,
    distill: distillOverrides,
  });

  return {
    command: positionals[0] || (values.help ? "help" : "help"),
    args: positionals.slice(1),
    values,
    cfg,
  };
}

function resolveIncludeObeliskFlag(values) {
  if (values["no-obelisk"] || values["local-only"]) {
    return false;
  }
  if (values["include-obelisk"]) {
    return true;
  }
  return undefined;
}

function formatSearchResultsHuman(result, { summaryOnly = false } = {}) {
  const hits = Array.isArray(result) ? result : result?.hits ?? [];
  const lines = [];
  if (!Array.isArray(result) && result?.summary) {
    const modeTag = result.selector?.mode ? `mode=${result.selector.mode}` : "";
    const fbTag = result.selector?.fallback ? ", fallback=heuristic" : "";
    lines.push(`[冷层检索摘要${modeTag ? ` (${modeTag}${fbTag})` : ""}]`);
    lines.push(result.summary);
    lines.push("");
  }
  if (hits.length === 0) {
    return lines.length > 0 ? lines.join("\n").trimEnd() : "No matching archived turns found.";
  }
  hits.forEach((hit, idx) => {
    const scoreStr =
      hit.selection?.score !== null && hit.selection?.score !== undefined
        ? ` | score=${hit.selection.score}`
        : "";
    lines.push(
      `=== [${idx + 1}] ${hit.session_title || "(untitled)"} (${hit.source} | session=${hit.session_id} | match=${hit.match.message_id}${scoreStr}) ===`,
    );
    if (hit.selection?.reason) {
      lines.push(`    相关性：${hit.selection.reason}`);
    }
    if (hit.selection?.summary) {
      lines.push(`    摘要：${hit.selection.summary}`);
    }
    if (!summaryOnly && Array.isArray(hit.context)) {
      for (const turn of hit.context) {
        const marker = turn.is_match ? ">>>" : "   ";
        lines.push(`${marker} [#${turn.turn_index} ${turn.created_at}] ${turn.role}: ${turn.content}`);
      }
    }
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const { command, args, values, cfg } = parseCli(argv);
  const log = deps.log ?? console.log;
  const now = deps.now ?? (() => new Date());

  if (values.help || command === "help") {
    printHelp();
    return 0;
  }

  switch (command) {
    case "sync":
    case "archive":
    case "distill": {
      const archiveOnly = command === "archive" || values["archive-only"];
      const distillOnly = command === "distill" || values["distill-only"];
      const res = await runSync(cfg, {
        archiveOnly,
        distillOnly,
        fullHistory: values["full-history"],
        dryRun: values["dry-run"],
        callApi: deps.callApi,
        now: now(),
      });
      if (values.json) {
        log(JSON.stringify(res, null, 2));
      } else {
        if (res.archive) {
          if (res.archive.dryRun) {
            log(
              `[dry-run] cold archive: ${res.archive.messagesFound} messages across ${res.archive.sessionsFound} sessions`,
            );
          } else if (res.archive.skipped) {
            log(`cold archive skipped: ${res.archive.reason}`);
          } else {
            log(
              `cold archive: indexed ${res.archive.messagesInserted} messages (${res.archive.sessionsUpserted} sessions updated)`,
            );
          }
        }
        if (res.distill) {
          if (res.distill.dryRun) {
            log(`[dry-run] hot distill: ${res.distill.messagesProcessed} messages (${res.distill.chunks} chunks)`);
            log(res.distill.compiledPreview);
          } else if (res.distill.skipped) {
            log(`hot distill skipped: ${res.distill.reason}`);
          } else {
            const commitStr = res.distill.git?.committed ? ` (commit ${res.distill.git.commit.slice(0, 7)})` : "";
            log(
              `hot distill: processed ${res.distill.messagesProcessed} messages, changed=${res.distill.changed}${commitStr}`,
            );
          }
        }
      }
      return 0;
    }

    case "sweep": {
      const res = sweepHotMemory(cfg, { now: now(), dryRun: values["dry-run"] });
      log(values.json ? JSON.stringify(res, null, 2) : `sweep: changed=${res.changed}, demoted=${res.summary.demoted.length}`);
      return 0;
    }

    case "compile": {
      const res = compileMemoryBlocks(cfg, { commitManualEdits: values.commit });
      log(
        values.json
          ? JSON.stringify({ compiledMemoryPath: res.compiledMemoryPath, git: res.git }, null, 2)
          : `compiled ${res.compiledMemoryPath}`,
      );
      return 0;
    }

    case "blocks": {
      const state = loadHotState(cfg.memoryDir, cfg.hot);
      const targetBlock = args[0] ?? values.block ?? null;
      if (targetBlock && !ALL_HOT_BLOCKS.includes(targetBlock)) {
        throw new MemoryError(`unknown block: ${targetBlock}`);
      }
      if (values["as-of"]) {
        const projected = projectHotBlocksAsOf(state, values["as-of"], { hotConfig: cfg.hot });
        const selected = targetBlock
          ? [targetBlock].filter((b) => !isRollingBlock(b))
          : Object.keys(projected.blocks);
        if (values.json) {
          const out = { as_of: projected.as_of, blocks: {} };
          for (const b of selected) {
            out.blocks[b] = projected.blocks[b];
          }
          log(JSON.stringify(out, null, 2));
        } else {
          log(`# Hot Memory Snapshot (as_of=${projected.as_of})`);
          for (const b of selected) {
            const blk = projected.blocks[b];
            log(`## ${b} (${blk.meta.title}) [${blk.entries.length}]`);
            if (blk.entries.length === 0) {
              log("  (empty)");
            } else {
              for (const e of blk.entries) {
                const span = `${e.valid_from}..${e.valid_until ?? "present"}`;
                log(`  - [${e.key}] (${span} | ${e.tier}) ${e.content}`);
              }
            }
          }
        }
        return 0;
      }
      const selected = targetBlock ? [targetBlock] : ALL_HOT_BLOCKS;
      if (values.json) {
        const out = {};
        for (const b of selected) {
          out[b] = {
            meta: state.hot[b].meta,
            entries: state.hot[b].entries,
            ...(values.archived && !isRollingBlock(b) ? { archived: state.archive[b].entries } : {}),
          };
        }
        log(JSON.stringify(out, null, 2));
      } else {
        for (const b of selected) {
          log(`## ${b} (${state.hot[b].meta.title}) [${state.hot[b].entries.length}/${state.hot[b].meta.limit_entries}]`);
          if (state.hot[b].entries.length === 0) {
            log("  (empty)");
          } else {
            for (const e of state.hot[b].entries) {
              log(`  ${formatHotEntryLine(e)}`);
            }
          }
          if (values.archived && !isRollingBlock(b) && state.archive[b].entries.length > 0) {
            log(`  --- archived (${state.archive[b].entries.length}) ---`);
            for (const a of state.archive[b].entries) {
              log(`  - [${a.key}] (${a.observed_at} -> ${a.retired_at} | ${a.reason}) ${a.content}`);
            }
          }
        }
      }
      return 0;
    }

    case "set": {
      const supersedes = (values.supersedes ?? []).flatMap((s) =>
        s
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      );
      const res = upsertHotEntry(
        cfg,
        {
          block: values.block,
          key: values.key,
          content: values.content ?? args.join(" "),
          timestamp: values.timestamp,
          valid_from: values["valid-from"],
          supersedes,
          expires_at: values.expires,
          pinned: values.pinned,
          source: values.source,
          force: values.force,
        },
        { now: now() },
      );
      log(
        values.json
          ? JSON.stringify({ changed: res.changed, summary: res.summary, git: res.git }, null, 2)
          : `set ${values.block}:${values.key} (changed=${res.changed}, commit=${res.git?.commit?.slice(0, 7) ?? "none"})`,
      );
      return 0;
    }

    case "retire": {
      const res = retireHotEntry(
        cfg,
        {
          block: values.block,
          key: values.key ?? args[0],
          reason: values.reason,
          timestamp: values.timestamp,
        },
        { now: now() },
      );
      log(
        values.json
          ? JSON.stringify({ changed: res.changed, summary: res.summary, git: res.git }, null, 2)
          : `retire ${values.key ?? args[0]} (changed=${res.changed}, retired=${res.summary.retired.length})`,
      );
      return 0;
    }

    case "search": {
      const query = values.query ?? args.join(" ");
      const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
        obeliskDbPath: cfg.cold.obeliskDbPath,
      });
      const result = await searchColdWithSelector(obelisk, query, cfg, {
        contextHint: values["context-hint"] ?? "",
        since: values.since,
        until: values.until,
        asOf: values["as-of"],
        includeSuperseded: values["include-superseded"],
        project: values.project,
        file: values.file,
        sessionId: values.session,
        role: values.role,
        source: values.source,
        before: values.before !== undefined ? parseIntOpt(values.before, "before") : cfg.cold.contextBefore,
        after: values.after !== undefined ? parseIntOpt(values.after, "after") : cfg.cold.contextAfter,
        limit: values.limit ? parseIntOpt(values.limit, "limit") : undefined,
        maxSelected: values["max-selected"] ? parseIntOpt(values["max-selected"], "max-selected") : undefined,
        maxCandidates: values["max-candidates"]
          ? parseIntOpt(values["max-candidates"], "max-candidates")
          : undefined,
        includeObelisk: resolveIncludeObeliskFlag(values),
        select: values["no-selector"] ? false : undefined,
        selectorMode: values["selector-mode"],
        excludeMessageIds: values["exclude-id"] ?? [],
        summaryOnly: values["summary-only"],
        rawFts: values["raw-fts"],
        callSelectorApi: deps.callSelectorApi,
        fetchImpl: deps.fetchImpl,
        now: now(),
      });
      log(
        values.json
          ? JSON.stringify(result, null, 2)
          : formatSearchResultsHuman(result, { summaryOnly: values["summary-only"] }),
      );
      return 0;
    }

    case "context": {
      const sessionId = values.session ?? args[0];
      const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
        obeliskDbPath: cfg.cold.obeliskDbPath,
      });
      const ctx = obelisk.messages(sessionId, {
        messageId: values.message ?? null,
        turnIndex: values.turn !== undefined ? parseIntOpt(values.turn, "turn") : null,
        fromTurn: values["from-turn"] !== undefined ? parseIntOpt(values["from-turn"], "from-turn") : null,
        toTurn: values["to-turn"] !== undefined ? parseIntOpt(values["to-turn"], "to-turn") : null,
        since: values.since ?? null,
        until: values.until ?? null,
        role: values.role ?? null,
        grep: values.grep ?? null,
        source: values.source,
        before: values.before !== undefined ? parseIntOpt(values.before, "before") : cfg.cold.contextBefore,
        after: values.after !== undefined ? parseIntOpt(values.after, "after") : cfg.cold.contextAfter,
        limit: values.limit ? parseIntOpt(values.limit, "limit") : 20,
        offset: values.offset ? parseIntOpt(values.offset, "offset") : 0,
        includeObelisk: resolveIncludeObeliskFlag(values),
      });
      if (!ctx) {
        throw new MemoryError(`session or message not found: ${sessionId}`);
      }
      if (values.json) {
        log(JSON.stringify(ctx, null, 2));
      } else {
        log(`=== ${ctx.session.title || "(untitled)"} (${ctx.session.source} | ${ctx.session.id}) ===`);
        for (const m of ctx.messages) {
          const marker = m.is_match ? ">>>" : "   ";
          log(`${marker} [#${m.turn_index} ${m.created_at}] ${m.role}: ${m.content}`);
        }
      }
      return 0;
    }

    case "ls":
    case "cat": {
      const targetPath = args[0] ?? (command === "ls" ? "/" : null);
      if (command === "cat" && !targetPath) {
        throw new MemoryError("cat requires a virtual log path or session ID");
      }
      const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
        obeliskDbPath: cfg.cold.obeliskDbPath,
      });
      const fsRes = obelisk.fs(targetPath, {
        project: values.project,
        file: values.file,
        source: values.source,
        since: values.since,
        until: values.until,
        fromTurn: values["from-turn"] !== undefined ? parseIntOpt(values["from-turn"], "from-turn") : null,
        toTurn: values["to-turn"] !== undefined ? parseIntOpt(values["to-turn"], "to-turn") : null,
        role: values.role,
        grep: values.grep,
        limit: values.limit ? parseIntOpt(values.limit, "limit") : 50,
        offset: values.offset ? parseIntOpt(values.offset, "offset") : 0,
        includeObelisk: resolveIncludeObeliskFlag(values),
      });
      if (fsRes.kind === "not_found") {
        throw new MemoryError(`log path or session not found: ${targetPath}`);
      }
      if (values.json) {
        log(JSON.stringify(fsRes, null, 2));
      } else if (fsRes.kind === "file") {
        log(fsRes.markdown.trimEnd());
      } else {
        log(`# ${fsRes.path}`);
        if (!fsRes.entries?.length) {
          log("  (empty)");
        } else {
          for (const e of fsRes.entries) {
            if (e.type === "dir") {
              const info =
                e.session_count !== undefined
                  ? `(${e.session_count} sessions, ${e.message_count} msgs${e.project ? ` | ${e.project}` : ""})`
                  : e.description || `(${e.count ?? 0})`;
              log(`  ${e.path}  ${info}`);
            } else {
              log(
                `  ${e.path}  [${e.source} | ${e.message_count} turns${e.project ? ` | ${e.project}` : ""}] ${e.title}`,
              );
            }
          }
        }
      }
      return 0;
    }

    case "obelisk": {
      const action = args[0];
      if (!action) {
        throw new MemoryError("obelisk requires an action: overview|sessions|search|messages|memories|fs|sql");
      }
      const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
        obeliskDbPath: cfg.cold.obeliskDbPath,
      });
      const includeObelisk = resolveIncludeObeliskFlag(values);
      let result;
      if (action === "overview") {
        result = obelisk.overview({ includeObelisk });
      } else if (action === "sessions") {
        result = obelisk.sessions({
          source: values.source,
          since: values.since,
          until: values.until,
          project: values.project,
          file: values.file,
          query: values.query ?? args.slice(1).join(" "),
          limit: values.limit ? parseIntOpt(values.limit, "limit") : 20,
          offset: values.offset ? parseIntOpt(values.offset, "offset") : 0,
          includeObelisk,
        });
      } else if (action === "search") {
        result = await searchColdWithSelector(obelisk, values.query ?? args.slice(1).join(" "), cfg, {
          contextHint: values["context-hint"] ?? "",
          since: values.since,
          until: values.until,
          asOf: values["as-of"],
          includeSuperseded: values["include-superseded"],
          project: values.project,
          file: values.file,
          sessionId: values.session,
          role: values.role,
          source: values.source,
          before: values.before !== undefined ? parseIntOpt(values.before, "before") : cfg.cold.contextBefore,
          after: values.after !== undefined ? parseIntOpt(values.after, "after") : cfg.cold.contextAfter,
          limit: values.limit ? parseIntOpt(values.limit, "limit") : undefined,
          maxSelected: values["max-selected"] ? parseIntOpt(values["max-selected"], "max-selected") : undefined,
          maxCandidates: values["max-candidates"]
            ? parseIntOpt(values["max-candidates"], "max-candidates")
            : undefined,
          includeObelisk,
          select: values["no-selector"] ? false : undefined,
          selectorMode: values["selector-mode"],
          excludeMessageIds: values["exclude-id"] ?? [],
          summaryOnly: values["summary-only"],
          rawFts: values["raw-fts"],
          callSelectorApi: deps.callSelectorApi,
          fetchImpl: deps.fetchImpl,
          now: now(),
        });
      } else if (action === "messages") {
        result = obelisk.messages(values.session ?? args[1], {
          messageId: values.message ?? null,
          turnIndex: values.turn !== undefined ? parseIntOpt(values.turn, "turn") : null,
          fromTurn: values["from-turn"] !== undefined ? parseIntOpt(values["from-turn"], "from-turn") : null,
          toTurn: values["to-turn"] !== undefined ? parseIntOpt(values["to-turn"], "to-turn") : null,
          since: values.since ?? null,
          until: values.until ?? null,
          role: values.role ?? null,
          grep: values.grep ?? null,
          source: values.source,
          before: values.before !== undefined ? parseIntOpt(values.before, "before") : cfg.cold.contextBefore,
          after: values.after !== undefined ? parseIntOpt(values.after, "after") : cfg.cold.contextAfter,
          limit: values.limit ? parseIntOpt(values.limit, "limit") : 20,
          offset: values.offset ? parseIntOpt(values.offset, "offset") : 0,
          includeObelisk,
        });
      } else if (action === "memories") {
        result = obelisk.memories({
          tier: values.tier,
          block: values.block,
          query: values.query ?? args.slice(1).join(" "),
          activeOnly: values["active-only"],
          asOf: values["as-of"],
          since: values.since,
          until: values.until,
          now: now(),
          limit: values.limit ? parseIntOpt(values.limit, "limit") : 50,
          includeObelisk,
        });
      } else if (action === "fs") {
        result = obelisk.fs(args[1] ?? "/", {
          project: values.project,
          file: values.file,
          source: values.source,
          since: values.since,
          until: values.until,
          fromTurn: values["from-turn"] !== undefined ? parseIntOpt(values["from-turn"], "from-turn") : null,
          toTurn: values["to-turn"] !== undefined ? parseIntOpt(values["to-turn"], "to-turn") : null,
          role: values.role,
          grep: values.grep,
          limit: values.limit ? parseIntOpt(values.limit, "limit") : 50,
          offset: values.offset ? parseIntOpt(values.offset, "offset") : 0,
          includeObelisk,
        });
      } else if (action === "sql") {
        const sqlText = values.query ?? args.slice(1).join(" ");
        result = obelisk.sql(sqlText, [], { target: values.target ?? "local" });
      } else {
        throw new MemoryError(`unknown obelisk action: ${action}`);
      }
      log(JSON.stringify(result, null, 2));
      return 0;
    }

    case "history": {
      const commits = getMemoryHistory(cfg.memoryDir, {
        limit: values.limit ? parseIntOpt(values.limit, "limit") : 20,
      });
      if (values.json) {
        log(JSON.stringify(commits, null, 2));
      } else if (commits.length === 0) {
        log("No commits yet.");
      } else {
        for (const c of commits) {
          log(`${c.shortHash} ${c.date} ${c.subject}`);
        }
      }
      return 0;
    }

    case "rollback": {
      const target = args[0];
      const res = rollbackHotMemory(cfg, target);
      log(
        values.json
          ? JSON.stringify(
              {
                targetCommit: res.targetCommit,
                committed: res.committed,
                commit: res.commit,
                message: res.message,
              },
              null,
              2,
            )
          : `rolled back to ${res.shortTarget} (new commit: ${res.commit?.slice(0, 7) ?? "no-op"})`,
      );
      return 0;
    }

    case "migrate": {
      const res = migrateLegacyMemory(cfg, {
        legacyMemoryPath: values["legacy-memory"] ?? null,
        dryRun: values["dry-run"],
        now: now(),
      });
      log(JSON.stringify(res, null, 2));
      return 0;
    }

    case "sync-alma": {
      const res = await syncAlmaIntegration(cfg, {
        serverName: values["server-name"] ?? cfg.mcp?.serverName ?? "alma-memory",
        command: values.command ?? "alma-memory-mcp",
        syncMcpJson: !values["no-mcp-json"],
        configureSettings: Boolean(values["configure-alma-memory"]),
        autoRetrieve: !values["no-auto-retrieve"],
        maxRetrievedMemories: values["max-retrieved"]
          ? parseIntOpt(values["max-retrieved"], "max-retrieved")
          : 5,
        almaApiUrl: values["alma-api-url"] ?? cfg.mcp?.almaApiUrl ?? "http://127.0.0.1:23001",
        dryRun: values["dry-run"],
        fetchImpl: deps.fetchImpl,
      });
      if (values.json) {
        log(JSON.stringify(res, null, 2));
      } else {
        const mcpMsg = res.mcpJson.skipped
          ? "mcp.json skipped"
          : `mcp.json (${res.mcpJson.path}): changed=${res.mcpJson.changed}`;
        const setMsg = res.almaSettings.skipped
          ? `alma settings skipped${res.almaSettings.reason ? ` (${res.almaSettings.reason})` : ""}`
          : `alma settings (${res.almaSettings.apiUrl}): changed=${res.almaSettings.changed}`;
        log(`${res.dryRun ? "[dry-run] " : ""}${mcpMsg}; ${setMsg}`);
      }
      return 0;
    }

    case "status": {
      const status = getMemoryStatus(cfg);
      log(JSON.stringify(status, null, 2));
      return 0;
    }

    case "mcp": {
      return await startMcpServer({
        cfg,
        input: deps.input ?? process.stdin,
        output: deps.output ?? process.stdout,
        now,
        callSelectorApi: deps.callSelectorApi,
        fetchImpl: deps.fetchImpl,
      });
    }

    default:
      throw new MemoryError(`unknown command: ${command}`);
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    return await runCli(argv, deps);
  } catch (err) {
    const errLog = deps.errorLog ?? console.error;
    errLog(`alma-memory: error: ${err?.message || err}`);
    return 1;
  }
}
