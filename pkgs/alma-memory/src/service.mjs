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
  CORE_BLOCKS,
  applyHotPatch,
  buildMigrationPatchFromLegacyMemory,
  compileHotMemoryMarkdown,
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

function persistAndPublishHotState(cfg, hotState, action, summary, { commitMessage = null } = {}) {
  ensureGitRepo(cfg.memoryDir, cfg.hot);
  const writtenFiles = saveHotState(cfg.memoryDir, hotState);

  let coldStats = null;
  withColdDb(cfg.archiveDbPath, (db) => {
    syncHotStateToColdMemories(db, hotState);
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

  let mergedPatch = { upserts: [], retire: [] };
  if (chunks.length > 0) {
    const patches = [];
    let workingHot = hotStateBefore;
    for (const chunk of chunks) {
      const patch = await callApi(chunk, workingHot, {
        apiUrl: cfg.distill.apiUrl,
        model: cfg.distill.model,
        apiKey: cfg.distill.apiKey,
        timeout: cfg.distill.timeout,
        retries: cfg.distill.retries,
      });
      patches.push(patch);
      // Reflect patch in-memory for subsequent chunks in the same run so keys stay consistent.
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
  const needsInit = !fs.existsSync(path.join(cfg.memoryDir, "system", "profile.md"));
  const needsCompile = !fs.existsSync(cfg.compiledMemoryPath);
  let publish = null;
  if (changed || needsInit || needsCompile) {
    publish = persistAndPublishHotState(cfg, nextHotState, "distill", summary);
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
    const publish = persistAndPublishHotState(cfg, next, "set", summary);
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
    const publish = persistAndPublishHotState(cfg, next, "retire", summary);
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
      const publish = persistAndPublishHotState(cfg, next, "sweep", summary);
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

export function getMemoryStatus(cfg) {
  const hotState = loadHotState(cfg.memoryDir, cfg.hot);
  const state = loadStateFile(cfg.statePath);
  const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
    obeliskDbPath: cfg.cold.obeliskDbPath,
  });

  const blocks = {};
  let totalHotChars = 0;
  for (const name of CORE_BLOCKS) {
    const body = renderHotBlockBody(hotState.hot[name]);
    const chars = hotState.hot[name].entries.length === 0 ? 0 : body.length;
    totalHotChars += chars;
    blocks[name] = {
      entries: hotState.hot[name].entries.length,
      limitEntries: hotState.hot[name].meta.limit_entries,
      chars,
      limitChars: hotState.hot[name].meta.limit_chars,
      ttlDays: hotState.hot[name].meta.ttl_days,
      updatedAt: hotState.hot[name].meta.updated_at,
      archivedEntries: hotState.archive[name].entries.length,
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
      blocks,
      gitHead: getHeadCommit(cfg.memoryDir),
      recentCommits: getMemoryHistory(cfg.memoryDir, { limit: 5 }),
    },
    cold: coldOverview,
    cursors: {
      archive: state.archive_cursor,
      distill: state.distill_cursor,
      lastArchiveAt: state.last_archive_at,
      lastDistillAt: state.last_distill_at,
    },
  };
}
