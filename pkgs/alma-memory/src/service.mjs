/**
 * Orchestration layer for alma-memory:
 *   - Cold lossless archive sync (chat_threads.db -> archive.sqlite FTS5)
 *   - Hot memory distillation (incremental messages -> MemFS blocks -> Git commit -> MEMORY.md)
 *   - Manual / MCP upserts, retirements, staleness sweeps, rollbacks, migration, and status
 */

import fs from "node:fs";
import path from "node:path";

import {
  createObeliskQueryApi,
  getColdArchiveStats,
  getExternalObeliskOverview,
  ingestIntoColdArchive,
  syncHotStateToColdMemories,
  withColdDb,
} from "./cold-store.mjs";
import { fetchAlmaMessagesLossless, withReadonlyDb } from "./db.mjs";
import { callHotDistillApi, chunkMessagesForDistill, mergeHotPatches } from "./distill.mjs";
import { MemoryError } from "./errors.mjs";
import {
  buildCommitMessage,
  commitMemoryChanges,
  ensureGitRepo,
  getHeadCommit,
  getMemoryHistory,
  rollbackMemoryToCommit,
} from "./git-store.mjs";
import {
  ALL_HOT_BLOCKS,
  WORKING_STATE_BLOCK,
  applyHotPatch,
  buildMigrationPatchFromLegacyMemory,
  compileHotMemoryMarkdown,
  isRollingBlock,
  loadHotState,
  renderHotBlockBody,
  saveHotState,
} from "./hot-store.mjs";
import {
  atomicWriteText,
  formatLocalIsoOffset,
  formatUtcIsoSeconds,
  withLock,
} from "./utils.mjs";

export function loadStateFile(statePath) {
  if (!fs.existsSync(statePath)) {
    return {
      version: 2,
      archive_cursor: null,
      distill_cursor: null,
      last_archive_at: null,
      last_distill_at: null,
      last_archived_count: 0,
      last_distilled_count: 0,
      last_commit: null,
    };
  }
  const data = JSON.parse(fs.readFileSync(statePath, "utf8"));
  return {
    version: 2,
    archive_cursor: data?.archive_cursor ?? null,
    distill_cursor: data?.distill_cursor ?? null,
    last_archive_at: data?.last_archive_at ?? null,
    last_distill_at: data?.last_distill_at ?? null,
    last_archived_count: Number(data?.last_archived_count ?? 0),
    last_distilled_count: Number(data?.last_distilled_count ?? 0),
    last_commit: data?.last_commit ?? null,
  };
}

export function saveStateFile(statePath, state) {
  atomicWriteText(statePath, `${JSON.stringify({ ...state, version: 2 }, null, 2)}\n`);
}

function persistAndPublishHotState(
  cfg,
  hotState,
  action,
  summary,
  { commitMessage = null, now = new Date() } = {},
) {
  ensureGitRepo(cfg.memoryDir, cfg.hot);
  const writtenFiles = saveHotState(cfg.memoryDir, hotState);

  let coldStats = null;
  withColdDb(cfg.archiveDbPath, (db) => {
    syncHotStateToColdMemories(db, hotState, { now });
    coldStats = getColdArchiveStats(db);
  });
  if (coldStats && cfg.cold.obeliskDbPath) {
    coldStats.externalObelisk = getExternalObeliskOverview(cfg.cold.obeliskDbPath);
  }

  const compiled = compileHotMemoryMarkdown(hotState, {
    coldStats,
    hotConfig: cfg.hot,
  });
  const prevCompiled = fs.existsSync(cfg.compiledMemoryPath)
    ? fs.readFileSync(cfg.compiledMemoryPath, "utf8")
    : null;
  if (prevCompiled !== compiled) {
    atomicWriteText(cfg.compiledMemoryPath, compiled);
  }

  const msg = commitMessage ?? buildCommitMessage(action, summary);
  const gitResult = commitMemoryChanges(cfg.memoryDir, msg, { hotConfig: cfg.hot });

  return {
    writtenFiles,
    compiled,
    compiledChanged: prevCompiled !== compiled,
    coldStats,
    git: gitResult,
  };
}

/**
 * Incrementally ingest new messages from Alma's chat_threads.db into the cold SQLite FTS5 archive.
 * Pure local SQLite I/O, zero LLM calls.
 */
export function runArchive(cfg, { fullHistory = false, dryRun = false, now = new Date() } = {}) {
  if (!fs.existsSync(cfg.dbPath)) {
    return {
      skipped: true,
      reason: `database not found at ${cfg.dbPath}`,
      sessionsUpserted: 0,
      messagesInserted: 0,
      newCursor: null,
    };
  }

  const state = loadStateFile(cfg.statePath);
  const cursor = fullHistory ? null : state.archive_cursor;

  const { sessions, messages, newCursor } = withReadonlyDb(cfg.dbPath, (roDb) =>
    fetchAlmaMessagesLossless(roDb, cursor, { initialLookbackDays: 0, nowUtc: now }),
  );

  if (newCursor === null) {
    return {
      skipped: false,
      sessionsUpserted: 0,
      messagesInserted: 0,
      newCursor: null,
    };
  }

  if (dryRun) {
    return {
      dryRun: true,
      sessionsFound: sessions.length,
      messagesFound: messages.length,
      newCursor,
    };
  }

  const ingested = withColdDb(cfg.archiveDbPath, (coldDb) =>
    ingestIntoColdArchive(coldDb, { sessions, messages }),
  );

  state.archive_cursor = newCursor;
  state.last_archive_at = formatLocalIsoOffset(now);
  state.last_archived_count = ingested.messagesInserted;
  saveStateFile(cfg.statePath, state);

  return {
    skipped: false,
    ...ingested,
    newCursor,
  };
}

/**
 * Run incremental hot-layer distillation + expiry/staleness/budget sinking + Git commit + MEMORY.md compilation.
 */
export async function runDistill(
  cfg,
  { fullHistory = false, dryRun = false, callApi = callHotDistillApi, now = new Date() } = {},
) {
  const hotStateBefore = loadHotState(cfg.memoryDir, cfg.hot);

  if (!fs.existsSync(cfg.dbPath)) {
    return {
      skipped: true,
      reason: `database not found at ${cfg.dbPath}`,
      messagesProcessed: 0,
      changed: false,
    };
  }

  const state = loadStateFile(cfg.statePath);
  const cursor = fullHistory ? null : state.distill_cursor;

  const { messages, newCursor } = withReadonlyDb(cfg.dbPath, (roDb) =>
    fetchAlmaMessagesLossless(roDb, cursor, {
      initialLookbackDays: fullHistory ? 0 : cfg.distill.initialLookbackDays,
      nowUtc: now,
    }),
  );

  const chunks = chunkMessagesForDistill(messages, {
    maxInputChars: cfg.distill.maxInputChars,
    maxMsgChars: cfg.distill.maxMsgChars,
  });

  let mergedPatch = { upserts: [], retire: [], working_state: null };
  if (chunks.length > 0) {
    const patches = [];
    // Pre-sweep expired rolling entries before presenting current hot blocks to the LLM.
    let workingHot = applyHotPatch(hotStateBefore, {}, { now, hotConfig: cfg.hot }).state;
    for (const chunk of chunks) {
      const patch = await callApi(chunk, workingHot, {
        apiUrl: cfg.distill.apiUrl,
        model: cfg.distill.model,
        apiKey: cfg.distill.apiKey,
        timeout: cfg.distill.timeout,
        retries: cfg.distill.retries,
        now,
        workingStateTtlHours: cfg.hot.workingStateTtlHours,
        workingStateLimitChars: cfg.hot.workingStateLimitChars,
      });
      patches.push(patch);
      // Reflect patch in-memory for subsequent chunks in the same run so keys & working_state stay consistent.
      workingHot = applyHotPatch(workingHot, patch, { now, hotConfig: cfg.hot }).state;
    }
    mergedPatch = mergeHotPatches(patches);
  }

  const { state: nextHotState, changed, summary } = applyHotPatch(hotStateBefore, mergedPatch, {
    now,
    hotConfig: cfg.hot,
  });

  if (dryRun) {
    const coldStats = fs.existsSync(cfg.archiveDbPath)
      ? withColdDb(cfg.archiveDbPath, (db) => getColdArchiveStats(db))
      : null;
    if (coldStats && cfg.cold.obeliskDbPath) {
      coldStats.externalObelisk = getExternalObeliskOverview(cfg.cold.obeliskDbPath);
    }
    const compiledPreview = compileHotMemoryMarkdown(nextHotState, {
      coldStats,
      hotConfig: cfg.hot,
    });
    return {
      dryRun: true,
      messagesProcessed: messages.length,
      chunks: chunks.length,
      newCursor,
      changed,
      patch: mergedPatch,
      summary,
      compiledPreview,
    };
  }

  // Publish hot state whenever blocks changed, or when compiled MEMORY.md / initial MemFS doesn't exist yet.
  const needsInit =
    !fs.existsSync(path.join(cfg.memoryDir, "system", "profile.md")) ||
    !fs.existsSync(path.join(cfg.memoryDir, "system", `${WORKING_STATE_BLOCK}.md`));
  const needsCompile = !fs.existsSync(cfg.compiledMemoryPath);
  let publish = null;
  if (changed || needsInit || needsCompile) {
    publish = persistAndPublishHotState(cfg, nextHotState, "distill", summary, { now });
  }

  if (newCursor !== null) {
    state.distill_cursor = newCursor;
    state.last_distill_at = formatLocalIsoOffset(now);
    state.last_distilled_count = messages.length;
    if (publish?.git?.commit) {
      state.last_commit = publish.git.commit;
    }
    saveStateFile(cfg.statePath, state);
  }

  return {
    skipped: false,
    messagesProcessed: messages.length,
    chunks: chunks.length,
    newCursor,
    changed,
    summary,
    git: publish?.git ?? null,
    compiledChanged: publish?.compiledChanged ?? false,
  };
}

/**
 * Full sync pipeline: cold lossless archive + hot distillation (under process lock).
 */
export async function runSync(
  cfg,
  {
    archiveOnly = false,
    distillOnly = false,
    fullHistory = false,
    dryRun = false,
    callApi = callHotDistillApi,
    now = new Date(),
  } = {},
) {
  return await withLock(
    cfg.lockPath,
    async () => {
      const archive = distillOnly ? null : runArchive(cfg, { fullHistory, dryRun, now });
      const distill = archiveOnly
        ? null
        : await runDistill(cfg, { fullHistory, dryRun, callApi, now });
      return { archive, distill };
    },
    { enabled: !dryRun },
  );
}

/**
 * Manually / programmatically upsert a single hot entry with explicit override,
 * Git auto-commit, and MEMORY.md compilation.
 */
export function upsertHotEntry(cfg, entry, { now = new Date() } = {}) {
  return withLock(cfg.lockPath, () => {
    const nowDt = now instanceof Date ? now : new Date(now);
    const current = loadHotState(cfg.memoryDir, cfg.hot);
    const observed_at = entry.observed_at ?? entry.timestamp ?? formatUtcIsoSeconds(nowDt);
    const patch = {
      upserts: [
        {
          block: entry.block,
          key: entry.key,
          content: entry.content,
          observed_at,
          valid_from: entry.valid_from ?? null,
          supersedes: entry.supersedes ?? [],
          expires_at: entry.expires_at ?? null,
          pinned: Boolean(entry.pinned),
          source: entry.source ?? null,
          force: Boolean(entry.force),
        },
      ],
      retire: [],
    };
    const { state: next, changed, summary } = applyHotPatch(current, patch, {
      now: nowDt,
      hotConfig: cfg.hot,
    });
    const publish = persistAndPublishHotState(cfg, next, "set", summary, { now: nowDt });
    return { changed, summary, git: publish.git, state: next };
  });
}

/**
 * Explicitly retire/invalidate an active hot entry and move it to archive/.
 */
export function retireHotEntry(cfg, retireOp, { now = new Date() } = {}) {
  return withLock(cfg.lockPath, () => {
    const nowDt = now instanceof Date ? now : new Date(now);
    const current = loadHotState(cfg.memoryDir, cfg.hot);
    const patch = {
      upserts: [],
      retire: [
        {
          block: retireOp.block ?? null,
          key: retireOp.key,
          reason: retireOp.reason || "invalidated",
          retired_at: retireOp.retired_at ?? retireOp.timestamp ?? formatUtcIsoSeconds(nowDt),
        },
      ],
    };
    const { state: next, changed, summary } = applyHotPatch(current, patch, {
      now: nowDt,
      hotConfig: cfg.hot,
    });
    const publish = persistAndPublishHotState(cfg, next, "retire", summary, { now: nowDt });
    return { changed, summary, git: publish.git, state: next };
  });
}

/**
 * Sweep expired, stale (TTL), and over-budget entries out of the resident hot layer.
 */
export function sweepHotMemory(cfg, { now = new Date(), dryRun = false } = {}) {
  return withLock(
    cfg.lockPath,
    () => {
      const nowDt = now instanceof Date ? now : new Date(now);
      const current = loadHotState(cfg.memoryDir, cfg.hot);
      const { state: next, changed, summary } = applyHotPatch(
        current,
        { upserts: [], retire: [] },
        { now: nowDt, hotConfig: cfg.hot },
      );
      if (dryRun) {
        return { dryRun: true, changed, summary };
      }
      const publish = persistAndPublishHotState(cfg, next, "sweep", summary, { now: nowDt });
      return { changed, summary, git: publish.git };
    },
    { enabled: !dryRun },
  );
}

/**
 * Recompile MEMORY.md from the current MemFS system blocks (useful after manual edits).
 */
export function compileMemoryBlocks(cfg, { commitManualEdits = false } = {}) {
  return withLock(cfg.lockPath, () => {
    const current = loadHotState(cfg.memoryDir, cfg.hot);
    let coldStats = null;
    if (fs.existsSync(cfg.archiveDbPath)) {
      withColdDb(cfg.archiveDbPath, (db) => {
        syncHotStateToColdMemories(db, current);
        coldStats = getColdArchiveStats(db);
      });
    }
    if (coldStats && cfg.cold.obeliskDbPath) {
      coldStats.externalObelisk = getExternalObeliskOverview(cfg.cold.obeliskDbPath);
    }
    const compiled = compileHotMemoryMarkdown(current, { coldStats, hotConfig: cfg.hot });
    atomicWriteText(cfg.compiledMemoryPath, compiled);

    let git = null;
    if (commitManualEdits) {
      git = commitMemoryChanges(cfg.memoryDir, "memory(manual): commit manual block edits", {
        hotConfig: cfg.hot,
      });
    }
    return { compiledMemoryPath: cfg.compiledMemoryPath, compiled, git };
  });
}

/**
 * Roll back hot MemFS blocks to a previous Git commit and recompile MEMORY.md.
 */
export function rollbackHotMemory(cfg, commitRef) {
  return withLock(cfg.lockPath, () => {
    const rollbackResult = rollbackMemoryToCommit(cfg.memoryDir, commitRef, {
      hotConfig: cfg.hot,
    });
    const restored = loadHotState(cfg.memoryDir, cfg.hot);
    let coldStats = null;
    withColdDb(cfg.archiveDbPath, (db) => {
      syncHotStateToColdMemories(db, restored);
      coldStats = getColdArchiveStats(db);
    });
    if (coldStats && cfg.cold.obeliskDbPath) {
      coldStats.externalObelisk = getExternalObeliskOverview(cfg.cold.obeliskDbPath);
    }
    const compiled = compileHotMemoryMarkdown(restored, { coldStats, hotConfig: cfg.hot });
    atomicWriteText(cfg.compiledMemoryPath, compiled);
    return {
      ...rollbackResult,
      compiledMemoryPath: cfg.compiledMemoryPath,
      hotState: restored,
    };
  });
}

/**
 * Import a pre-existing monolithic MEMORY.md into hot MemFS blocks.
 * Backs up the original file before overwriting MEMORY.md with the compiled projection.
 */
export function migrateLegacyMemory(
  cfg,
  { legacyMemoryPath = null, dryRun = false, now = new Date() } = {},
) {
  const sourcePath = legacyMemoryPath ?? cfg.compiledMemoryPath;
  if (!fs.existsSync(sourcePath)) {
    throw new MemoryError(`legacy MEMORY.md not found at ${sourcePath}`);
  }
  const raw = fs.readFileSync(sourcePath, "utf8");
  if (raw.includes("<memory_blocks>") && raw.includes("# Alma Memory (Hot Layer)")) {
    return {
      skipped: true,
      reason: "MEMORY.md is already compiled by alma-memory",
    };
  }

  return withLock(
    cfg.lockPath,
    () => {
      const current = loadHotState(cfg.memoryDir, cfg.hot);
      const patch = buildMigrationPatchFromLegacyMemory(raw, { now });
      const { state: next, changed, summary } = applyHotPatch(current, patch, {
        now,
        hotConfig: cfg.hot,
      });

      if (dryRun) {
        return { dryRun: true, importedCount: patch.upserts.length, patch, summary };
      }

      const backupPath = `${sourcePath}.legacy.bak`;
      if (!fs.existsSync(backupPath)) {
        atomicWriteText(backupPath, raw);
      }

      const publish = persistAndPublishHotState(cfg, next, "migrate", summary, {
        commitMessage: `memory(migrate): import ${patch.upserts.length} entries from legacy MEMORY.md`,
        now,
      });
      return {
        skipped: false,
        importedCount: patch.upserts.length,
        backupPath,
        changed,
        summary,
        git: publish.git,
      };
    },
    { enabled: !dryRun },
  );
}

function inspectAlmaMcpRegistration(almaDir, serverName) {
  const mcpJsonPath = path.join(almaDir, "mcp.json");
  if (!fs.existsSync(mcpJsonPath)) {
    return { mcpJsonPath, registered: false, command: null, args: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpJsonPath, "utf8"));
    const entry = parsed?.mcpServers?.[serverName];
    if (!entry || typeof entry !== "object") {
      return { mcpJsonPath, registered: false, command: null, args: null };
    }
    return {
      mcpJsonPath,
      registered: true,
      command: typeof entry.command === "string" ? entry.command : null,
      args: Array.isArray(entry.args) ? entry.args : [],
    };
  } catch (err) {
    return {
      mcpJsonPath,
      registered: false,
      command: null,
      args: null,
      error: err?.message || String(err),
    };
  }
}

/**
 * Safely and idempotently synchronize `alma-memory` with Alma's native MCP memory source:
 *   1. Upserts `mcpServers[serverName]` inside `<almaDir>/mcp.json` while preserving all
 *      other user-installed MCP servers and existing env vars on the entry.
 *   2. Optionally updates Alma's `settings.memory` (`source = "mcp"`, `mcpServer = serverName`,
 *      `autoRetrieve`, `autoSummarize = false`, `maxRetrievedMemories`) via Alma's local HTTP API
 *      when Alma is running (skips cleanly if Alma is offline).
 */
export async function syncAlmaIntegration(
  cfg,
  {
    serverName = cfg.mcp?.serverName || "alma-memory",
    command = "alma-memory-mcp",
    args = [],
    env = null,
    syncMcpJson = true,
    configureSettings = false,
    autoRetrieve = true,
    maxRetrievedMemories = 5,
    almaApiUrl = cfg.mcp?.almaApiUrl || "http://127.0.0.1:23001",
    dryRun = false,
    fetchImpl = fetch,
  } = {},
) {
  const cleanName = String(serverName || "alma-memory").trim();
  if (!cleanName) {
    throw new MemoryError("MCP serverName cannot be empty");
  }
  const cleanCommand = String(command || "").trim();
  if (!cleanCommand) {
    throw new MemoryError("MCP server command cannot be empty");
  }
  const cleanArgs = Array.isArray(args) ? args.map(String) : [];

  const result = {
    serverName: cleanName,
    dryRun: Boolean(dryRun),
    mcpJson: { skipped: !syncMcpJson, changed: false, path: path.join(cfg.almaDir, "mcp.json") },
    almaSettings: { skipped: !configureSettings, changed: false, apiUrl: almaApiUrl },
  };

  if (syncMcpJson) {
    const mcpJsonPath = path.join(cfg.almaDir, "mcp.json");
    let doc = { mcpServers: {} };
    if (fs.existsSync(mcpJsonPath)) {
      const raw = fs.readFileSync(mcpJsonPath, "utf8").trim();
      if (raw) {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          throw new MemoryError(`invalid JSON in ${mcpJsonPath}: ${err.message}`, { cause: err });
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new MemoryError(`expected top-level JSON object in ${mcpJsonPath}`);
        }
        doc = { ...parsed };
      }
    }
    const existingServers =
      doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
        ? { ...doc.mcpServers }
        : {};
    const prevEntry =
      existingServers[cleanName] && typeof existingServers[cleanName] === "object"
        ? existingServers[cleanName]
        : null;

    const mergedEnv = {
      ...(prevEntry?.env && typeof prevEntry.env === "object" ? prevEntry.env : {}),
      ...(env && typeof env === "object" ? env : {}),
    };
    const nextEntry = {
      ...(prevEntry ?? {}),
      command: cleanCommand,
      args: cleanArgs,
    };
    if (Object.keys(mergedEnv).length > 0) {
      nextEntry.env = mergedEnv;
    } else {
      delete nextEntry.env;
    }

    existingServers[cleanName] = nextEntry;
    doc.mcpServers = existingServers;

    const nextText = `${JSON.stringify(doc, null, 2)}\n`;
    const prevText = fs.existsSync(mcpJsonPath) ? fs.readFileSync(mcpJsonPath, "utf8") : null;
    const changed = prevText === null || JSON.stringify(prevEntry) !== JSON.stringify(nextEntry);

    if (changed && !dryRun) {
      atomicWriteText(mcpJsonPath, nextText);
    }
    result.mcpJson = {
      skipped: false,
      changed,
      path: mcpJsonPath,
      entry: nextEntry,
    };
  }

  if (configureSettings) {
    const baseUrl = String(almaApiUrl || "http://127.0.0.1:23001").replace(/\/+$/, "");
    const settingsUrl = `${baseUrl}/api/settings`;
    const clampedMax = Math.max(1, Math.min(20, Number(maxRetrievedMemories) || 5));

    try {
      const getResp = await fetchImpl(settingsUrl, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
      if (!getResp.ok) {
        result.almaSettings = {
          skipped: true,
          changed: false,
          apiUrl: settingsUrl,
          reason: `GET ${settingsUrl} returned HTTP ${getResp.status}`,
        };
        return result;
      }
      const currentSettings = await getResp.json();
      const prevMemory =
        currentSettings?.memory && typeof currentSettings.memory === "object"
          ? currentSettings.memory
          : {};
      const desiredMemory = {
        ...prevMemory,
        enabled: true,
        source: "mcp",
        mcpServer: cleanName,
        autoRetrieve: Boolean(autoRetrieve),
        autoSummarize: false,
        maxRetrievedMemories: clampedMax,
      };

      const changed =
        prevMemory.enabled !== desiredMemory.enabled ||
        prevMemory.source !== desiredMemory.source ||
        prevMemory.mcpServer !== desiredMemory.mcpServer ||
        prevMemory.autoRetrieve !== desiredMemory.autoRetrieve ||
        prevMemory.autoSummarize !== desiredMemory.autoSummarize ||
        prevMemory.maxRetrievedMemories !== desiredMemory.maxRetrievedMemories;

      if (changed && !dryRun) {
        const putResp = await fetchImpl(settingsUrl, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...currentSettings, memory: desiredMemory }),
          signal: AbortSignal.timeout(3000),
        });
        if (!putResp.ok) {
          throw new MemoryError(`PUT ${settingsUrl} failed with HTTP ${putResp.status}`);
        }
      }

      result.almaSettings = {
        skipped: false,
        changed,
        apiUrl: settingsUrl,
        memory: desiredMemory,
      };
    } catch (err) {
      if (err instanceof MemoryError) {
        throw err;
      }
      result.almaSettings = {
        skipped: true,
        changed: false,
        apiUrl: settingsUrl,
        reason: `Alma API unreachable: ${err?.message || String(err)}`,
      };
    }
  }

  return result;
}

export function getMemoryStatus(cfg) {
  const hotState = loadHotState(cfg.memoryDir, cfg.hot);
  const state = loadStateFile(cfg.statePath);
  const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
    obeliskDbPath: cfg.cold.obeliskDbPath,
  });

  const blocks = {};
  let totalHotChars = 0;
  let workingStateChars = 0;
  for (const name of ALL_HOT_BLOCKS) {
    const body = renderHotBlockBody(hotState.hot[name]);
    const chars = hotState.hot[name].entries.length === 0 ? 0 : body.length;
    const rolling = isRollingBlock(name);
    if (rolling) {
      workingStateChars += chars;
    } else {
      totalHotChars += chars;
    }
    blocks[name] = {
      entries: hotState.hot[name].entries.length,
      limitEntries: hotState.hot[name].meta.limit_entries,
      chars,
      limitChars: hotState.hot[name].meta.limit_chars,
      ...(rolling
        ? { mode: "rolling", ttlHours: hotState.hot[name].meta.ttl_hours }
        : { ttlDays: hotState.hot[name].meta.ttl_days }),
      updatedAt: hotState.hot[name].meta.updated_at,
      archivedEntries: rolling ? 0 : hotState.archive[name].entries.length,
    };
  }

  const coldOverview = fs.existsSync(cfg.archiveDbPath)
    ? obelisk.overview({ includeObelisk: Boolean(cfg.cold.obeliskDbPath) })
    : {
        archiveDbPath: cfg.archiveDbPath,
        sessionCount: 0,
        messageCount: 0,
        earliestMessageAt: null,
        latestMessageAt: null,
        sources: [],
        hotMemoryCount: 0,
        archivedMemoryCount: 0,
        externalObelisk: cfg.cold.obeliskDbPath
          ? getExternalObeliskOverview(cfg.cold.obeliskDbPath)
          : null,
      };

  const serverName = cfg.mcp?.serverName || "alma-memory";
  return {
    paths: {
      almaDir: cfg.almaDir,
      memoryDir: cfg.memoryDir,
      stateDir: cfg.stateDir,
      dbPath: cfg.dbPath,
      archiveDbPath: cfg.archiveDbPath,
      compiledMemoryPath: cfg.compiledMemoryPath,
      obeliskDbPath: cfg.cold.obeliskDbPath,
    },
    hot: {
      totalChars: totalHotChars,
      maxHotChars: cfg.hot.maxHotChars,
      workingStateChars,
      workingStateLimitChars: cfg.hot.workingStateLimitChars,
      blocks,
      gitHead: getHeadCommit(cfg.memoryDir),
      recentCommits: getMemoryHistory(cfg.memoryDir, { limit: 5 }),
    },
    cold: coldOverview,
    mcp: {
      serverName,
      selectorTimeout: cfg.mcp?.selectorTimeout ?? 5,
      includeMemories: cfg.mcp?.includeMemories ?? true,
      almaApiUrl: cfg.mcp?.almaApiUrl ?? "http://127.0.0.1:23001",
      registration: inspectAlmaMcpRegistration(cfg.almaDir, serverName),
    },
    cursors: {
      archive: state.archive_cursor,
      distill: state.distill_cursor,
      lastArchiveAt: state.last_archive_at,
      lastDistillAt: state.last_distill_at,
    },
  };
}
