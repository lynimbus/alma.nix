/**
 * Cold-layer lossless conversation archive using Node 24 native node:sqlite + FTS5,
 * with an Obelisk-compatible canonical schema and query interface
 * (overview / sessions / search / messages / memories / sql) plus optional
 * read-only federation with an external Obelisk SQLite database.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { withReadonlyDb } from "./db.mjs";
import { MemoryError, MemoryValidationError } from "./errors.mjs";
import { buildTemporalMemoryRecords, parseArchiveReason } from "./hot-store.mjs";
import {
  buildRelaxedFtsQuery,
  buildSafeFtsQuery,
  DATE_KEY_RE,
  evaluateConceptMatch,
  extractFileMatchPatterns,
  extractSalientQueryTerms,
  isLowInformationQuery,
  matchesFileReference,
  normalizeKey,
  parseStrictTimestamp,
  parseTimeBoundMs,
  sanitizeSessionTitle,
  segmentForFts,
  stripSystemWrappers,
} from "./utils.mjs";

export const COLD_SCHEMA_VERSION = 2;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS archive_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'alma',
  title TEXT NOT NULL DEFAULT '',
  project TEXT,
  git_branch TEXT,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  metadata TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  parent_uuid TEXT,
  turn_index INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'alma',
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  search_text TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  model TEXT,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  timestamp TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_messages_created_ms ON messages(created_at_ms, id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated_ms ON sessions(updated_at_ms);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  session_id UNINDEXED,
  source UNINDEXED,
  role UNINDEXED,
  title,
  content,
  search_text,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  tier TEXT NOT NULL,
  block TEXT NOT NULL,
  key TEXT NOT NULL,
  content TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  valid_from TEXT,
  valid_from_ms INTEGER,
  valid_until TEXT,
  valid_until_ms INTEGER,
  retired_at TEXT,
  reason TEXT,
  validity_status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  source TEXT,
  pinned INTEGER NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  tier UNINDEXED,
  block UNINDEXED,
  key,
  content,
  search_text,
  tokenize = 'unicode61'
);
`;

function ensureColdSchemaMigrations(db) {
  const memCols = new Set(db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name));
  const missingCols = [
    ["valid_from", "TEXT"],
    ["valid_from_ms", "INTEGER"],
    ["valid_until", "TEXT"],
    ["valid_until_ms", "INTEGER"],
    ["validity_status", "TEXT NOT NULL DEFAULT 'active'"],
    ["superseded_by", "TEXT"],
  ];
  for (const [col, def] of missingCols) {
    if (!memCols.has(col)) {
      db.exec(`ALTER TABLE memories ADD COLUMN ${col} ${def};`);
    }
  }

  // Backfill v1 rows in-place so existing archive.sqlite files upgrade losslessly.
  const unmigrated = db
    .prepare(
      `SELECT id, tier, block, observed_at, observed_at_ms, retired_at, reason
       FROM memories
       WHERE valid_from IS NULL OR valid_from_ms IS NULL`,
    )
    .all();
  if (unmigrated.length > 0) {
    const updateStmt = db.prepare(`
      UPDATE memories
      SET valid_from = ?,
          valid_from_ms = ?,
          valid_until = ?,
          valid_until_ms = ?,
          validity_status = ?,
          superseded_by = ?
      WHERE id = ?
    `);
    db.exec("BEGIN IMMEDIATE;");
    try {
      for (const row of unmigrated) {
        const validFrom = row.observed_at;
        const validFromMs = Number(row.observed_at_ms);
        let validityStatus = "active";
        let supersededBy = null;
        let validUntil = null;
        let validUntilMs = null;

        if (row.tier === "archive") {
          const parsed = parseArchiveReason(row.reason, row.block);
          validityStatus = parsed.validity_status;
          supersededBy = parsed.superseded_by;
          if (validityStatus !== "demoted" && row.retired_at) {
            validUntil = row.retired_at;
            validUntilMs = toTimestampMsSafe(row.retired_at);
          }
        }
        updateStmt.run(
          validFrom,
          validFromMs,
          validUntil,
          validUntilMs,
          validityStatus,
          supersededBy,
          row.id,
        );
      }
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors.
      }
      throw err;
    }
  }

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_memories_validity ON memories(validity_status, valid_from_ms, valid_until_ms);",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);");
}

export function openColdDb(archiveDbPath) {
  fs.mkdirSync(path.dirname(archiveDbPath), { recursive: true });
  const db = new DatabaseSync(archiveDbPath, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  ensureColdSchemaMigrations(db);
  db.prepare("INSERT OR REPLACE INTO archive_meta (key, value) VALUES ('schema_version', ?)").run(
    String(COLD_SCHEMA_VERSION),
  );
  return db;
}

export function withColdDb(archiveDbPath, fn) {
  const db = openColdDb(archiveDbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Losslessly ingest sessions & messages into the cold SQLite + FTS5 archive.
 * Idempotent: already-indexed message IDs are skipped cleanly.
 */
export function ingestIntoColdArchive(db, { sessions = [], messages = [] }) {
  if (sessions.length === 0 && messages.length === 0) {
    return { sessionsUpserted: 0, messagesInserted: 0 };
  }

  const upsertSessionStmt = db.prepare(`
    INSERT INTO sessions (
      id, source, title, project, git_branch,
      created_at, created_at_ms, updated_at, updated_at_ms, message_count, metadata
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE sessions.title END,
      project = COALESCE(excluded.project, sessions.project),
      git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
      updated_at = CASE WHEN excluded.updated_at_ms >= sessions.updated_at_ms THEN excluded.updated_at ELSE sessions.updated_at END,
      updated_at_ms = MAX(sessions.updated_at_ms, excluded.updated_at_ms),
      metadata = excluded.metadata
  `);

  const msgExistsStmt = db.prepare("SELECT 1 FROM messages WHERE id = ?");
  const maxTurnStmt = db.prepare(
    "SELECT COALESCE(MAX(turn_index), -1) AS max_turn FROM messages WHERE session_id = ?",
  );
  const sessionTitleStmt = db.prepare("SELECT title FROM sessions WHERE id = ?");
  const insertMsgStmt = db.prepare(`
    INSERT INTO messages (
      id, session_id, parent_uuid, turn_index, source, role,
      content, search_text, raw_json, model,
      created_at, created_at_ms, timestamp, metadata
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFtsStmt = db.prepare(`
    INSERT INTO messages_fts (
      message_id, session_id, source, role, title, content, search_text
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const updateCountStmt = db.prepare(`
    UPDATE sessions
    SET message_count = (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id)
    WHERE id = ?
  `);

  let sessionsUpserted = 0;
  let messagesInserted = 0;
  const touchedSessions = new Set();
  const nextTurnBySession = new Map();
  const titleBySession = new Map();

  db.exec("BEGIN IMMEDIATE;");
  try {
    for (const s of sessions) {
      const createdMs = s.created_at_ms ?? parseStrictTimestamp(s.created_at, "created_at").getTime();
      const updatedMs =
        s.updated_at_ms ?? parseStrictTimestamp(s.updated_at || s.created_at, "updated_at").getTime();
      const cleanTitle = sanitizeSessionTitle(s.title || "");
      upsertSessionStmt.run(
        s.id,
        s.source || "alma",
        cleanTitle,
        s.project ?? null,
        s.git_branch ?? null,
        s.created_at,
        createdMs,
        s.updated_at || s.created_at,
        updatedMs,
        typeof s.metadata === "string" ? s.metadata : JSON.stringify(s.metadata ?? {}),
      );
      titleBySession.set(s.id, cleanTitle);
      sessionsUpserted += 1;
    }

    for (const m of messages) {
      if (msgExistsStmt.get(m.id)) {
        continue;
      }

      const cleanedContent = stripSystemWrappers(m.content);
      if (!cleanedContent) {
        continue;
      }

      if (!titleBySession.has(m.session_id)) {
        const row = sessionTitleStmt.get(m.session_id);
        if (!row) {
          // Ensure parent session exists even if caller only passed messages.
          const createdMs =
            m.created_at_ms ?? parseStrictTimestamp(m.created_at, "created_at").getTime();
          const cleanThreadTitle = sanitizeSessionTitle(m.thread_title || "");
          upsertSessionStmt.run(
            m.session_id,
            m.source || "alma",
            cleanThreadTitle,
            null,
            null,
            m.created_at,
            createdMs,
            m.created_at,
            createdMs,
            "{}",
          );
          titleBySession.set(m.session_id, cleanThreadTitle);
          sessionsUpserted += 1;
        } else {
          titleBySession.set(m.session_id, sanitizeSessionTitle(row.title || ""));
        }
      }

      let nextTurn = nextTurnBySession.get(m.session_id);
      if (nextTurn === undefined) {
        const row = maxTurnStmt.get(m.session_id);
        nextTurn = Number(row?.max_turn ?? -1) + 1;
      }
      nextTurnBySession.set(m.session_id, nextTurn + 1);

      const createdMs =
        m.created_at_ms ?? parseStrictTimestamp(m.timestamp || m.created_at, "created_at").getTime();
      const searchText = segmentForFts(cleanedContent);
      const sessionTitle =
        titleBySession.get(m.session_id) || sanitizeSessionTitle(m.thread_title || "");
      const titleSegmented = segmentForFts(sessionTitle);

      insertMsgStmt.run(
        m.id,
        m.session_id,
        m.parent_uuid ?? null,
        nextTurn,
        m.source || "alma",
        m.role,
        cleanedContent,
        searchText,
        m.raw_json ?? JSON.stringify({ id: m.id, role: m.role, content: m.content }),
        m.model ?? null,
        m.created_at,
        createdMs,
        m.timestamp || m.created_at,
        typeof m.metadata === "string" ? m.metadata : JSON.stringify(m.metadata ?? {}),
      );

      insertFtsStmt.run(
        m.id,
        m.session_id,
        m.source || "alma",
        m.role,
        titleSegmented,
        cleanedContent,
        searchText,
      );

      touchedSessions.add(m.session_id);
      messagesInserted += 1;
    }

    for (const sid of touchedSessions) {
      updateCountStmt.run(sid);
    }

    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw err;
  }

  return { sessionsUpserted, messagesInserted };
}

/**
 * Sync the current hot & archived memory blocks into the cold DB's `memories`
 * and `memories_fts` tables with explicit temporal validity intervals and supersession edges.
 */
export function syncHotStateToColdMemories(db, hotState, { now = new Date() } = {}) {
  const insertMem = db.prepare(`
    INSERT INTO memories (
      id, tier, block, key, content, observed_at, observed_at_ms,
      valid_from, valid_from_ms, valid_until, valid_until_ms,
      retired_at, reason, validity_status, superseded_by, source, pinned
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO memories_fts (memory_id, tier, block, key, content, search_text)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const records = buildTemporalMemoryRecords(hotState, { now });

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.exec("DELETE FROM memories;");
    db.exec("DELETE FROM memories_fts;");

    for (const r of records) {
      insertMem.run(
        r.id,
        r.tier,
        r.block,
        r.key,
        r.content,
        r.observed_at,
        r.observed_at_ms,
        r.valid_from,
        r.valid_from_ms,
        r.valid_until,
        r.valid_until_ms,
        r.retired_at,
        r.reason,
        r.validity_status,
        r.superseded_by,
        r.source,
        r.pinned,
      );
      insertFts.run(
        r.id,
        r.tier,
        r.block,
        r.key,
        r.content,
        segmentForFts(`${r.key} ${r.content} ${r.reason || ""}`),
      );
    }

    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw err;
  }
}

/**
 * Collect source provenance (`session_id/message_id`) of superseded, retired, or expired
 * structured memories so cold-layer recall can isolate or label outdated conversation turns.
 */
export function getSupersededSources(db) {
  const rows = db
    .prepare(
      `SELECT block, key, valid_until, retired_at, validity_status, superseded_by, source
       FROM memories
       WHERE validity_status IN ('superseded', 'retired', 'expired')
         AND source IS NOT NULL AND source != ''`,
    )
    .all();

  const bySessionMsg = new Map();
  const byExactSource = new Map();
  for (const r of rows) {
    const src = String(r.source || "").trim();
    if (!src) continue;
    const info = {
      block: r.block,
      key: r.key,
      validity_status: r.validity_status,
      valid_until: r.valid_until || r.retired_at || null,
      superseded_by: r.superseded_by || null,
    };
    byExactSource.set(src, info);
    const slashIdx = src.indexOf("/");
    if (slashIdx > 0 && slashIdx < src.length - 1) {
      bySessionMsg.set(src, info);
    }
  }
  return { bySessionMsg, byExactSource };
}

export function getColdArchiveStats(db) {
  const sessionRow = db
    .prepare(
      `SELECT COUNT(*) AS count, MIN(created_at) AS earliest, MAX(updated_at) AS latest FROM sessions`,
    )
    .get();
  const messageRow = db
    .prepare(
      `SELECT COUNT(*) AS count, MIN(created_at) AS earliest, MAX(created_at) AS latest FROM messages`,
    )
    .get();
  const sources = db
    .prepare(`SELECT source, COUNT(*) AS message_count FROM messages GROUP BY source ORDER BY source`)
    .all()
    .map((r) => ({ source: r.source, messageCount: Number(r.message_count) }));
  const memoryRow = db
    .prepare(
      `SELECT
        SUM(CASE WHEN tier = 'hot' THEN 1 ELSE 0 END) AS hot_count,
        SUM(CASE WHEN tier = 'archive' THEN 1 ELSE 0 END) AS archive_count
       FROM memories`,
    )
    .get();

  return {
    sessionCount: Number(sessionRow?.count ?? 0),
    messageCount: Number(messageRow?.count ?? 0),
    earliestMessageAt: messageRow?.earliest ?? null,
    latestMessageAt: messageRow?.latest ?? null,
    sources,
    hotMemoryCount: Number(memoryRow?.hot_count ?? 0),
    archivedMemoryCount: Number(memoryRow?.archive_count ?? 0),
  };
}

function matchesProjectFilter(projectValue, filterStr) {
  if (!filterStr || !String(filterStr).trim()) {
    return true;
  }
  if (!projectValue || !String(projectValue).trim()) {
    return false;
  }
  const proj = String(projectValue).trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const filt = String(filterStr).trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  if (!filt) return true;
  if (proj === filt || proj.endsWith(`/${filt}`)) {
    return true;
  }
  const base = path.posix.basename(proj);
  if (base === filt) {
    return true;
  }
  return proj.includes(filt);
}

function buildFileFtsOrExpr(filePatterns, { segmentCjk = true } = {}) {
  if (!filePatterns?.ftsTerms?.length) {
    return "";
  }
  const clauses = [];
  for (const term of filePatterns.ftsTerms) {
    const expr = segmentCjk ? segmentForFts(term) : term;
    if (!expr) continue;
    clauses.push(`"${expr.replaceAll('"', '""')}"`);
  }
  return clauses.join(" OR ");
}

/**
 * Retrieve verbatim surrounding turns around a specific message_id or turn_index in a session,
 * or slice by explicit turn range (`fromTurn..toTurn`), time window (`since..until`), `role`, or `grep`.
 */
export function getSessionContext(
  db,
  sessionId,
  {
    messageId = null,
    turnIndex = null,
    fromTurn = null,
    toTurn = null,
    since = null,
    until = null,
    role = null,
    grep = null,
    before = 2,
    after = 2,
    limit = 20,
    offset = 0,
    includeRaw = false,
  } = {},
) {
  if (!sessionId) {
    throw new MemoryValidationError("sessionId is required");
  }
  const session = db
    .prepare(
      "SELECT id, source, title, project, git_branch, created_at, updated_at, message_count FROM sessions WHERE id = ?",
    )
    .get(sessionId);
  if (!session) {
    return null;
  }

  let anchorTurn = turnIndex;
  let anchorMsgId = messageId;
  if (messageId) {
    const anchor = db
      .prepare("SELECT id, turn_index FROM messages WHERE session_id = ? AND id = ?")
      .get(sessionId, messageId);
    if (!anchor) {
      return null;
    }
    anchorTurn = Number(anchor.turn_index);
    anchorMsgId = anchor.id;
  }

  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const grepLower = grep && String(grep).trim() ? String(grep).trim().toLowerCase() : null;
  const hasExplicitRange =
    (fromTurn !== null && fromTurn !== undefined && Number.isFinite(Number(fromTurn))) ||
    (toTurn !== null && toTurn !== undefined && Number.isFinite(Number(toTurn)));
  const hasIntraFilter = Boolean(sinceMs !== null || untilMs !== null || role || grepLower);

  let rows;
  const selectCols = includeRaw
    ? "id, session_id, parent_uuid, turn_index, source, role, content, raw_json, model, created_at, created_at_ms, timestamp"
    : "id, session_id, parent_uuid, turn_index, source, role, content, model, created_at, created_at_ms, timestamp";

  if (anchorTurn !== null && anchorTurn !== undefined && Number.isFinite(Number(anchorTurn))) {
    const t = Number(anchorTurn);
    const minTurn = Math.max(0, t - Math.max(0, Number(before) || 0));
    const maxTurn = t + Math.max(0, Number(after) || 0);
    rows = db
      .prepare(
        `SELECT ${selectCols}
         FROM messages
         WHERE session_id = ? AND turn_index >= ? AND turn_index <= ?
         ORDER BY turn_index ASC`,
      )
      .all(sessionId, minTurn, maxTurn);
  } else if (hasExplicitRange) {
    const minTurn =
      fromTurn !== null && fromTurn !== undefined && Number.isFinite(Number(fromTurn))
        ? Math.max(0, Number(fromTurn))
        : 0;
    const whereParts = ["session_id = ?", "turn_index >= ?"];
    const params = [sessionId, minTurn];
    if (toTurn !== null && toTurn !== undefined && Number.isFinite(Number(toTurn))) {
      whereParts.push("turn_index <= ?");
      params.push(Math.max(minTurn, Number(toTurn)));
    }
    rows = db
      .prepare(
        `SELECT ${selectCols}
         FROM messages
         WHERE ${whereParts.join(" AND ")}
         ORDER BY turn_index ASC`,
      )
      .all(...params);
  } else if (hasIntraFilter) {
    const whereParts = ["session_id = ?"];
    const params = [sessionId];
    if (sinceMs !== null) {
      whereParts.push("created_at_ms >= ?");
      params.push(sinceMs);
    }
    if (untilMs !== null) {
      whereParts.push("created_at_ms <= ?");
      params.push(untilMs);
    }
    if (role) {
      whereParts.push("role = ?");
      params.push(role);
    }
    rows = db
      .prepare(
        `SELECT ${selectCols}
         FROM messages
         WHERE ${whereParts.join(" AND ")}
         ORDER BY turn_index ASC`,
      )
      .all(...params);
  } else {
    rows = db
      .prepare(
        `SELECT ${selectCols}
         FROM messages
         WHERE session_id = ?
         ORDER BY turn_index ASC
         LIMIT ? OFFSET ?`,
      )
      .all(sessionId, Math.max(1, Number(limit) || 20), Math.max(0, Number(offset) || 0));
  }

  let mapped = rows
    .map((r) => {
      const isMatch = anchorMsgId
        ? r.id === anchorMsgId
        : anchorTurn !== null && Number(r.turn_index) === Number(anchorTurn);
      const cleanedContent = stripSystemWrappers(r.content);
      return {
        message_id: r.id,
        session_id: r.session_id,
        parent_uuid: r.parent_uuid ?? null,
        turn_index: Number(r.turn_index),
        source: r.source,
        role: r.role,
        content: cleanedContent,
        model: r.model ?? null,
        created_at: r.created_at,
        _created_at_ms: Number(r.created_at_ms ?? 0),
        timestamp: r.timestamp,
        is_match: isMatch,
        ...(includeRaw ? { raw_json: r.raw_json } : {}),
      };
    })
    .filter((m) => {
      if (!m.is_match && m.content.length === 0) return false;
      if (sinceMs !== null && m._created_at_ms < sinceMs) return false;
      if (untilMs !== null && m._created_at_ms > untilMs) return false;
      if (role && m.role !== role) return false;
      if (grepLower && !m.content.toLowerCase().includes(grepLower)) return false;
      return true;
    })
    .map(({ _created_at_ms, ...rest }) => rest);

  if (!anchorMsgId && (anchorTurn === null || anchorTurn === undefined) && !hasExplicitRange && hasIntraFilter) {
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Number(limit) || 20);
    mapped = mapped.slice(safeOffset, safeOffset + safeLimit);
  }

  return {
    session: {
      id: session.id,
      source: session.source,
      title: sanitizeSessionTitle(session.title),
      project: session.project ?? null,
      git_branch: session.git_branch ?? null,
      created_at: session.created_at,
      updated_at: session.updated_at,
      message_count: Number(session.message_count),
    },
    anchor_message_id: anchorMsgId,
    anchor_turn_index: anchorTurn,
    messages: mapped,
  };
}

/**
 * Search the cold lossless FTS5 archive by keyword, file reference, project, and/or time range,
 * returning each hit together with `before`/`after` verbatim surrounding turns.
 */
export function searchColdArchive(
  db,
  {
    query = "",
    since = null,
    until = null,
    sessionId = null,
    role = null,
    source = null,
    project = null,
    file = null,
    before = 2,
    after = 2,
    limit = 10,
    rawFts = false,
  } = {},
) {
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
  const safeBefore = Math.max(0, Number(before) || 0);
  const safeAfter = Math.max(0, Number(after) || 0);
  const filePatterns = extractFileMatchPatterns(file);
  const cleanProject = project && String(project).trim() ? String(project).trim() : null;

  const trimmedQuery = String(query ?? "").trim();
  if (trimmedQuery && !rawFts && isLowInformationQuery(trimmedQuery)) {
    return [];
  }

  const queryFtsExpr = buildSafeFtsQuery(trimmedQuery, { rawFts });
  const fileFtsExpr = filePatterns ? buildFileFtsOrExpr(filePatterns, { segmentCjk: true }) : "";
  const effectiveFtsExpr = queryFtsExpr || fileFtsExpr;

  const where = [];
  const params = [];

  if (sinceMs !== null) {
    where.push("m.created_at_ms >= ?");
    params.push(sinceMs);
  }
  if (untilMs !== null) {
    where.push("m.created_at_ms <= ?");
    params.push(untilMs);
  }
  if (sessionId) {
    where.push("m.session_id = ?");
    params.push(sessionId);
  }
  if (role) {
    where.push("m.role = ?");
    params.push(role);
  }
  if (source) {
    where.push("m.source = ?");
    params.push(source);
  }
  if (cleanProject) {
    const projectToken = cleanProject.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    where.push("LOWER(COALESCE(s.project, '')) LIKE ?");
    params.push(`%${projectToken}%`);
  }

  let matchedRows;
  let usedRelaxedFallback = false;
  const fetchLimit = rawFts ? safeLimit : Math.max(safeLimit * (filePatterns ? 6 : 3), filePatterns ? 48 : 24);
  if (effectiveFtsExpr) {
    const filterSql = where.length > 0 ? `AND ${where.join(" AND ")}` : "";
    const sql = `
      SELECT
        m.id AS message_id,
        m.session_id AS session_id,
        m.turn_index AS turn_index,
        m.source AS source,
        m.role AS role,
        m.content AS content,
        m.model AS model,
        m.created_at AS created_at,
        m.created_at_ms AS created_at_ms,
        COALESCE(s.title, '') AS session_title,
        s.project AS project,
        s.git_branch AS git_branch,
        bm25(messages_fts, 0.0, 0.0, 0.0, 0.0, 2.0, 1.0, 1.0) AS rank
      FROM messages_fts
      JOIN messages m ON m.id = messages_fts.message_id
      JOIN sessions s ON s.id = m.session_id
      WHERE messages_fts MATCH ?
      ${filterSql}
      ORDER BY rank ASC, m.created_at_ms DESC
      LIMIT ?
    `;
    try {
      matchedRows = db.prepare(sql).all(effectiveFtsExpr, ...params, fetchLimit);
    } catch (err) {
      throw new MemoryValidationError(`invalid FTS5 query ${JSON.stringify(query)}: ${err.message}`, {
        cause: err,
      });
    }
    if (matchedRows.length === 0 && queryFtsExpr && !rawFts) {
      const relaxedExpr = buildRelaxedFtsQuery(trimmedQuery, { segmentCjk: true });
      if (relaxedExpr && relaxedExpr !== queryFtsExpr) {
        usedRelaxedFallback = true;
        try {
          matchedRows = db.prepare(sql).all(relaxedExpr, ...params, fetchLimit);
        } catch {
          matchedRows = [];
        }
      }
    }
  } else {
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const sql = `
      SELECT
        m.id AS message_id,
        m.session_id AS session_id,
        m.turn_index AS turn_index,
        m.source AS source,
        m.role AS role,
        m.content AS content,
        m.model AS model,
        m.created_at AS created_at,
        m.created_at_ms AS created_at_ms,
        COALESCE(s.title, '') AS session_title,
        s.project AS project,
        s.git_branch AS git_branch,
        NULL AS rank
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      ${whereSql}
      ORDER BY m.created_at_ms DESC, m.turn_index DESC
      LIMIT ?
    `;
    matchedRows = db.prepare(sql).all(...params, fetchLimit);
  }

  // Clean legacy wrappers and enforce concept-level & file/project precision on matches.
  const cleanedRows = [];
  for (const row of matchedRows) {
    if (cleanProject && !matchesProjectFilter(row.project, cleanProject)) {
      continue;
    }
    const cleanedContent = stripSystemWrappers(row.content);
    if (!cleanedContent) {
      continue;
    }
    const cleanedTitle = sanitizeSessionTitle(row.session_title);
    if (filePatterns && !matchesFileReference(cleanedContent, cleanedTitle, row.project || "", filePatterns)) {
      continue;
    }
    let conceptEval = null;
    if (trimmedQuery && !rawFts) {
      conceptEval = evaluateConceptMatch(cleanedContent, cleanedTitle, trimmedQuery, {
        relaxed: usedRelaxedFallback,
      });
      if (!conceptEval.passed) {
        continue;
      }
    }
    cleanedRows.push({
      ...row,
      content: cleanedContent,
      session_title: cleanedTitle,
      _eval: conceptEval,
    });
  }

  if (usedRelaxedFallback && cleanedRows.length > 1) {
    cleanedRows.sort((a, b) => {
      const mcDiff = (b._eval?.matchedConcepts ?? 0) - (a._eval?.matchedConcepts ?? 0);
      if (mcDiff !== 0) return mcDiff;
      const covDiff = (b._eval?.coverage ?? 0) - (a._eval?.coverage ?? 0);
      if (Math.abs(covDiff) > 1e-6) return covDiff;
      const rankA = a.rank === null ? 0 : Number(a.rank);
      const rankB = b.rank === null ? 0 : Number(b.rank);
      if (rankA !== rankB) return rankA - rankB;
      return Number(b.created_at_ms ?? 0) - Number(a.created_at_ms ?? 0);
    });
  }

  const finalRows = cleanedRows.slice(0, safeLimit);

  const contextStmt = db.prepare(`
    SELECT id, turn_index, role, content, model, created_at
    FROM messages
    WHERE session_id = ? AND turn_index >= ? AND turn_index <= ?
    ORDER BY turn_index ASC
  `);

  return finalRows.map((row) => {
    const minTurn = Math.max(0, Number(row.turn_index) - safeBefore);
    const maxTurn = Number(row.turn_index) + safeAfter;
    const ctxRows = contextStmt.all(row.session_id, minTurn, maxTurn);
    return {
      source: row.source,
      session_id: row.session_id,
      session_title: row.session_title,
      ...(row.project ? { project: row.project } : {}),
      ...(row.git_branch ? { git_branch: row.git_branch } : {}),
      match: {
        message_id: row.message_id,
        turn_index: Number(row.turn_index),
        role: row.role,
        created_at: row.created_at,
        content: row.content,
        model: row.model ?? null,
        rank: row.rank === null ? null : Number(row.rank),
      },
      context: ctxRows
        .map((c) => {
          const isMatch = c.id === row.message_id;
          return {
            message_id: c.id,
            turn_index: Number(c.turn_index),
            role: c.role,
            created_at: c.created_at,
            content: isMatch ? row.content : stripSystemWrappers(c.content),
            model: c.model ?? null,
            is_match: isMatch,
          };
        })
        .filter((c) => c.is_match || c.content.length > 0),
    };
  });
}

export function listColdSessions(
  db,
  { source = null, since = null, until = null, query = null, project = null, file = null, limit = 20, offset = 0 } = {},
) {
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const cleanProject = project && String(project).trim() ? String(project).trim() : null;
  const filePatterns = extractFileMatchPatterns(file);
  const safeLimit = Math.max(1, Number(limit) || 20);
  const safeOffset = Math.max(0, Number(offset) || 0);

  if (filePatterns) {
    const hits = searchColdArchive(db, {
      file,
      source,
      since,
      until,
      project: cleanProject,
      before: 0,
      after: 0,
      limit: Math.min(100, Math.max(40, (safeLimit + safeOffset) * 3)),
    });
    const matchedSessionIds = new Set(hits.map((h) => h.session_id));
    if (matchedSessionIds.size === 0) {
      return [];
    }
    const placeholders = [...matchedSessionIds].map(() => "?").join(", ");
    const where = [`id IN (${placeholders})`];
    const params = [...matchedSessionIds];
    if (query && query.trim()) {
      where.push("(title LIKE ? OR COALESCE(project, '') LIKE ?)");
      params.push(`%${query.trim()}%`, `%${query.trim()}%`);
    }
    return db
      .prepare(
        `SELECT id, source, title, project, git_branch, created_at, updated_at, message_count
         FROM sessions
         WHERE ${where.join(" AND ")}
         ORDER BY updated_at_ms DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, safeLimit, safeOffset)
      .map((r) => ({
        id: r.id,
        source: r.source,
        title: sanitizeSessionTitle(r.title),
        project: r.project ?? null,
        git_branch: r.git_branch ?? null,
        created_at: r.created_at,
        updated_at: r.updated_at,
        message_count: Number(r.message_count),
      }));
  }

  const where = [];
  const params = [];

  if (source) {
    where.push("source = ?");
    params.push(source);
  }
  if (sinceMs !== null) {
    where.push("updated_at_ms >= ?");
    params.push(sinceMs);
  }
  if (untilMs !== null) {
    where.push("created_at_ms <= ?");
    params.push(untilMs);
  }
  if (cleanProject) {
    const projectToken = cleanProject.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    where.push("LOWER(COALESCE(project, '')) LIKE ?");
    params.push(`%${projectToken}%`);
  }
  if (query && query.trim()) {
    where.push("(title LIKE ? OR COALESCE(project, '') LIKE ?)");
    params.push(`%${query.trim()}%`, `%${query.trim()}%`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const fetchLimit = cleanProject ? Math.max((safeLimit + safeOffset) * 2, 40) : safeLimit;
  const fetchOffset = cleanProject ? 0 : safeOffset;
  let rows = db
    .prepare(
      `SELECT id, source, title, project, git_branch, created_at, updated_at, message_count
       FROM sessions
       ${whereSql}
       ORDER BY updated_at_ms DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, fetchLimit, fetchOffset)
    .map((r) => ({
      id: r.id,
      source: r.source,
      title: sanitizeSessionTitle(r.title),
      project: r.project ?? null,
      git_branch: r.git_branch ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
      message_count: Number(r.message_count),
    }));

  if (cleanProject) {
    rows = rows.filter((r) => matchesProjectFilter(r.project, cleanProject)).slice(safeOffset, safeOffset + safeLimit);
  }
  return rows;
}

function deduplicateMemoryRowsByKey(rows) {
  const bestByBlockKey = new Map();
  const order = [];
  for (const row of rows) {
    const bk = `${row.block}:${row.key}`;
    const prev = bestByBlockKey.get(bk);
    if (!prev) {
      bestByBlockKey.set(bk, row);
      order.push(bk);
      continue;
    }
    const rowIsHot = row.tier === "hot" && row.validity_status === "active";
    const prevIsHot = prev.tier === "hot" && prev.validity_status === "active";
    const rowFrom = toTimestampMsSafe(row.valid_from || row.observed_at) ?? 0;
    const prevFrom = toTimestampMsSafe(prev.valid_from || prev.observed_at) ?? 0;
    if ((rowIsHot && !prevIsHot) || (rowIsHot === prevIsHot && rowFrom > prevFrom)) {
      bestByBlockKey.set(bk, row);
    }
  }
  return order.map((bk) => bestByBlockKey.get(bk));
}

export function queryColdMemories(
  db,
  {
    tier = null,
    block = null,
    query = null,
    activeOnly = false,
    asOf = null,
    since = null,
    until = null,
    now = new Date(),
    limit = 50,
  } = {},
) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const trimmedQuery = String(query ?? "").trim();
  if (trimmedQuery && isLowInformationQuery(trimmedQuery)) {
    return [];
  }

  const asOfMs = asOf ? parseTimeBoundMs(asOf, { isEnd: true }) : null;
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const nowMs = (now instanceof Date ? now : parseStrictTimestamp(String(now), "now")).getTime();

  const where = [];
  const params = [];
  if (tier) {
    where.push("m.tier = ?");
    params.push(tier);
  }
  if (block) {
    where.push("m.block = ?");
    params.push(block);
  }
  if (asOfMs !== null) {
    where.push("COALESCE(m.valid_from_ms, m.observed_at_ms) <= ?");
    params.push(asOfMs);
    where.push("(m.valid_until_ms IS NULL OR m.valid_until_ms > ?)");
    params.push(asOfMs);
  } else if (activeOnly) {
    where.push("m.validity_status IN ('active', 'demoted')");
    where.push("(m.valid_until_ms IS NULL OR m.valid_until_ms > ?)");
    params.push(nowMs);
  }
  if (sinceMs !== null) {
    where.push("(m.valid_until_ms IS NULL OR m.valid_until_ms >= ?)");
    params.push(sinceMs);
  }
  if (untilMs !== null) {
    where.push("COALESCE(m.valid_from_ms, m.observed_at_ms) <= ?");
    params.push(untilMs);
  }

  const selectCols = `m.id, m.tier, m.block, m.key, m.content, m.observed_at,
    COALESCE(m.valid_from, m.observed_at) AS valid_from,
    m.valid_until,
    m.retired_at, m.reason, m.validity_status, m.superseded_by, m.source, m.pinned`;

  const ftsExpr = buildSafeFtsQuery(trimmedQuery);
  let resultRows;
  if (ftsExpr) {
    const extraWhere = where.length > 0 ? `AND ${where.join(" AND ")}` : "";
    const memSql = `SELECT ${selectCols}
       FROM memories_fts
       JOIN memories m ON m.id = memories_fts.memory_id
       WHERE memories_fts MATCH ?
       ${extraWhere}
       ORDER BY bm25(memories_fts) ASC, COALESCE(m.valid_from_ms, m.observed_at_ms) DESC
       LIMIT ?`;
    let usedRelaxed = false;
    let rows = db.prepare(memSql).all(ftsExpr, ...params, Math.max(safeLimit * 3, 24));
    if (rows.length === 0) {
      const relaxedExpr = buildRelaxedFtsQuery(trimmedQuery, { segmentCjk: true });
      if (relaxedExpr && relaxedExpr !== ftsExpr) {
        usedRelaxed = true;
        try {
          rows = db.prepare(memSql).all(relaxedExpr, ...params, Math.max(safeLimit * 3, 24));
        } catch {
          rows = [];
        }
      }
    }
    resultRows = rows.filter(
      (r) => evaluateConceptMatch(r.content, r.key, trimmedQuery, { relaxed: usedRelaxed }).passed,
    );
  } else {
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    resultRows = db
      .prepare(
        `SELECT ${selectCols}
         FROM memories m
         ${whereSql}
         ORDER BY COALESCE(m.valid_from_ms, m.observed_at_ms) DESC
         LIMIT ?`,
      )
      .all(...params, Math.max(safeLimit * 2, 20));
  }

  if (asOfMs !== null || activeOnly) {
    resultRows = deduplicateMemoryRowsByKey(resultRows);
  }
  return resultRows.slice(0, safeLimit);
}

// ---------------------------------------------------------------------------
// External Obelisk SQLite compatibility adapter (read-only federation)
// ---------------------------------------------------------------------------

function inspectExternalObeliskSchema(db) {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
      .all()
      .map((r) => r.name),
  );
  if (!tables.has("sessions") || !tables.has("messages")) {
    return null;
  }
  const sessionCols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((r) => r.name));
  const msgCols = new Set(db.prepare("PRAGMA table_info(messages)").all().map((r) => r.name));
  const ftsCols = tables.has("messages_fts")
    ? new Set(db.prepare("PRAGMA table_info(messages_fts)").all().map((r) => r.name))
    : new Set();
  const memCols = tables.has("memories")
    ? new Set(db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name))
    : new Set();
  const memFtsCols = tables.has("memories_fts")
    ? new Set(db.prepare("PRAGMA table_info(memories_fts)").all().map((r) => r.name))
    : new Set();

  return {
    tables,
    sessionCols,
    msgCols,
    ftsCols,
    memCols,
    memFtsCols,
    msgIdCol: msgCols.has("id") ? "id" : msgCols.has("uuid") ? "uuid" : "rowid",
    msgSessionCol: msgCols.has("session_id") ? "session_id" : "thread_id",
    msgTextCol: msgCols.has("content") ? "content" : msgCols.has("text") ? "text" : null,
    msgTsCol: msgCols.has("created_at") ? "created_at" : msgCols.has("timestamp") ? "timestamp" : null,
    msgRoleCol: msgCols.has("role") ? "role" : null,
    msgModelCol: msgCols.has("model") ? "model" : null,
    msgParentCol: msgCols.has("parent_uuid")
      ? "parent_uuid"
      : msgCols.has("parent_id")
        ? "parent_id"
        : null,
    msgTurnCol: msgCols.has("turn_index") ? "turn_index" : null,
    msgIsMetaCol: msgCols.has("is_meta") ? "is_meta" : null,
    sessionTitleCol: sessionCols.has("title") ? "title" : null,
    sessionSourceCol: sessionCols.has("source") ? "source" : null,
    sessionProjectCol: sessionCols.has("project")
      ? "project"
      : sessionCols.has("cwd")
        ? "cwd"
        : null,
    sessionBranchCol: sessionCols.has("git_branch") ? "git_branch" : null,
    sessionVisibilityCol: sessionCols.has("visibility") ? "visibility" : null,
    sessionCreatedCol: sessionCols.has("created_at")
      ? "created_at"
      : sessionCols.has("started_at")
        ? "started_at"
        : null,
    sessionUpdatedCol: sessionCols.has("updated_at")
      ? "updated_at"
      : sessionCols.has("ended_at")
        ? "ended_at"
        : null,
    memIdCol: memCols.has("id") ? "id" : "rowid",
    memKeyCol: memCols.has("key")
      ? "key"
      : memCols.has("title")
        ? "title"
        : memCols.has("name")
          ? "name"
          : null,
    memBlockCol: memCols.has("block")
      ? "block"
      : memCols.has("type")
        ? "type"
        : memCols.has("category")
          ? "category"
          : null,
    memContentCol: memCols.has("content")
      ? "content"
      : memCols.has("summary")
        ? "summary"
        : memCols.has("text")
          ? "text"
          : null,
    memTsCol: memCols.has("observed_at")
      ? "observed_at"
      : memCols.has("updated_at")
        ? "updated_at"
        : memCols.has("created_at")
          ? "created_at"
          : null,
    memDeletedCol: memCols.has("deleted_at") ? "deleted_at" : null,
    memSourceCol: memCols.has("source")
      ? "source"
      : memCols.has("session_id")
        ? "session_id"
        : null,
  };
}

function toTimestampMsSafe(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const dt = new Date(raw.trim());
    if (!Number.isNaN(dt.getTime())) {
      return dt.getTime();
    }
  }
  return null;
}

function normalizeSourceRouting(source) {
  if (!source || !String(source).trim()) {
    return { queryLocal: true, localSource: null, queryExternal: true, externalSource: null };
  }
  const s = String(source).trim();
  if (s === "alma") {
    return { queryLocal: true, localSource: "alma", queryExternal: false, externalSource: null };
  }
  if (s === "obelisk") {
    return { queryLocal: false, localSource: null, queryExternal: true, externalSource: null };
  }
  if (s.startsWith("obelisk:")) {
    return {
      queryLocal: false,
      localSource: null,
      queryExternal: true,
      externalSource: s.slice("obelisk:".length) || null,
    };
  }
  return { queryLocal: true, localSource: s, queryExternal: true, externalSource: s };
}

function runExternalObeliskSafe(obeliskDbPath, fn, fallbackValue) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
    return fallbackValue;
  }
  try {
    return withReadonlyDb(obeliskDbPath, fn);
  } catch {
    return fallbackValue;
  }
}

export function getExternalObeliskOverview(obeliskDbPath) {
  if (!obeliskDbPath) {
    return null;
  }
  if (!fs.existsSync(obeliskDbPath)) {
    return {
      path: obeliskDbPath,
      available: false,
      reason: "file not found",
    };
  }
  try {
    return withReadonlyDb(obeliskDbPath, (odb) => {
      const schema = inspectExternalObeliskSchema(odb);
      if (!schema) {
        return {
          path: obeliskDbPath,
          available: false,
          reason: "missing sessions or messages tables",
        };
      }
      const visClause = schema.sessionVisibilityCol
        ? `WHERE COALESCE(${schema.sessionVisibilityCol}, 'visible') != 'hidden'`
        : "";
      const metaClause = schema.msgIsMetaCol ? `WHERE COALESCE(${schema.msgIsMetaCol}, 0) = 0` : "";

      const sessionCount = Number(
        odb.prepare(`SELECT COUNT(*) AS c FROM sessions ${visClause}`).get()?.c ?? 0,
      );
      const messageCount = Number(
        odb.prepare(`SELECT COUNT(*) AS c FROM messages ${metaClause}`).get()?.c ?? 0,
      );

      let memoryCount = 0;
      if (schema.tables.has("memories")) {
        const memWhere = schema.memDeletedCol ? `WHERE ${schema.memDeletedCol} IS NULL` : "";
        memoryCount = Number(
          odb.prepare(`SELECT COUNT(*) AS c FROM memories ${memWhere}`).get()?.c ?? 0,
        );
      }

      const sourceExpr = schema.sessionSourceCol
        ? `COALESCE(s.${schema.sessionSourceCol}, 'obelisk')`
        : "'obelisk'";
      const sources = odb
        .prepare(
          `SELECT ${sourceExpr} AS source, COUNT(*) AS message_count
           FROM messages m
           LEFT JOIN sessions s ON s.id = m.${schema.msgSessionCol}
           ${schema.msgIsMetaCol ? `WHERE COALESCE(m.${schema.msgIsMetaCol}, 0) = 0` : ""}
           GROUP BY ${sourceExpr}
           ORDER BY ${sourceExpr}`,
        )
        .all()
        .map((r) => ({ source: `obelisk:${r.source}`, messageCount: Number(r.message_count) }));

      let earliestMessageAt = null;
      let latestMessageAt = null;
      if (schema.msgTsCol) {
        const bounds = odb
          .prepare(
            `SELECT MIN(${schema.msgTsCol}) AS earliest, MAX(${schema.msgTsCol}) AS latest
             FROM messages ${metaClause}`,
          )
          .get();
        earliestMessageAt = bounds?.earliest ? String(bounds.earliest) : null;
        latestMessageAt = bounds?.latest ? String(bounds.latest) : null;
      }

      return {
        path: obeliskDbPath,
        available: true,
        sessionCount,
        messageCount,
        memoryCount,
        sources,
        earliestMessageAt,
        latestMessageAt,
      };
    });
  } catch (err) {
    return {
      path: obeliskDbPath,
      available: false,
      reason: err?.message || "unreadable SQLite database",
    };
  }
}

export function searchExternalObeliskDb(
  obeliskDbPath,
  {
    query = "",
    since = null,
    until = null,
    sessionId = null,
    role = null,
    source = null,
    project = null,
    file = null,
    before = 2,
    after = 2,
    limit = 10,
    rawFts = false,
  } = {},
) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
    return [];
  }

  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
  const safeBefore = Math.max(0, Number(before) || 0);
  const safeAfter = Math.max(0, Number(after) || 0);
  const cleanProject = project && String(project).trim() ? String(project).trim() : null;
  const filePatterns = extractFileMatchPatterns(file);
  const normalizedSource =
    source && String(source).startsWith("obelisk:")
      ? String(source).slice("obelisk:".length)
      : source;

  return runExternalObeliskSafe(
    obeliskDbPath,
    (db) => {
      const schema = inspectExternalObeliskSchema(db);
      if (!schema || !schema.msgTextCol) {
        return [];
      }
      if (cleanProject && !schema.sessionProjectCol) {
        return [];
      }

      const titleExpr = schema.sessionTitleCol ? `COALESCE(s.${schema.sessionTitleCol}, '')` : "''";
      const sourceExpr = schema.sessionSourceCol
        ? `COALESCE(s.${schema.sessionSourceCol}, 'obelisk')`
        : "'obelisk'";
      const projectExpr = schema.sessionProjectCol ? `s.${schema.sessionProjectCol}` : "NULL";
      const branchExpr = schema.sessionBranchCol ? `s.${schema.sessionBranchCol}` : "NULL";
      const roleExpr = schema.msgRoleCol ? `COALESCE(m.${schema.msgRoleCol}, 'unknown')` : "'unknown'";
      const modelExpr = schema.msgModelCol ? `m.${schema.msgModelCol}` : "NULL";
      const tsExpr = schema.msgTsCol ? `m.${schema.msgTsCol}` : "''";

      const where = [];
      const params = [];
      if (schema.msgIsMetaCol) {
        where.push(`COALESCE(m.${schema.msgIsMetaCol}, 0) = 0`);
      }
      if (schema.sessionVisibilityCol) {
        where.push(`COALESCE(s.${schema.sessionVisibilityCol}, 'visible') != 'hidden'`);
      }
      if (sessionId) {
        where.push(`m.${schema.msgSessionCol} = ?`);
        params.push(sessionId);
      }
      if (role && schema.msgRoleCol) {
        where.push(`m.${schema.msgRoleCol} = ?`);
        params.push(role);
      }
      if (normalizedSource && schema.sessionSourceCol) {
        where.push(`s.${schema.sessionSourceCol} = ?`);
        params.push(normalizedSource);
      }
      if (cleanProject && schema.sessionProjectCol) {
        const projectToken = cleanProject.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
        where.push(`LOWER(COALESCE(s.${schema.sessionProjectCol}, '')) LIKE ?`);
        params.push(`%${projectToken}%`);
      }

      const trimmedQuery = String(query ?? "").trim();
      if (trimmedQuery && !rawFts && isLowInformationQuery(trimmedQuery)) {
        return [];
      }

      let candidateRows = [];
      let usedRelaxedFallback = false;
      const overFetch = Math.max(safeLimit * 6, 48);
      const canUseFts =
        (trimmedQuery || filePatterns) &&
        schema.tables.has("messages_fts") &&
        (schema.ftsCols.has("content") || schema.ftsCols.has("text"));

      if (canUseFts) {
        // Try Obelisk FTS5 match via message_id/uuid/rowid join, falling back to LIKE for CJK terms.
        const ftsMatchExpr = trimmedQuery
          ? rawFts
            ? trimmedQuery
            : trimmedQuery
                .split(/\s+/)
                .filter(Boolean)
                .map((t) => `"${t.replaceAll('"', '""')}"`)
                .join(" AND ")
          : buildFileFtsOrExpr(filePatterns, { segmentCjk: false });
        const joinSql = schema.ftsCols.has("message_id")
          ? `JOIN messages m ON m.${schema.msgIdCol} = messages_fts.message_id`
          : schema.ftsCols.has("uuid") && schema.msgCols.has("uuid")
            ? `JOIN messages m ON m.uuid = messages_fts.uuid`
            : `JOIN messages m ON m.rowid = messages_fts.rowid`;
        const extraWhere = where.length > 0 ? `AND ${where.join(" AND ")}` : "";
        const extFtsSql = `SELECT
             m.rowid AS _rowid,
             m.${schema.msgIdCol} AS message_id,
             m.${schema.msgSessionCol} AS session_id,
             ${roleExpr} AS role,
             m.${schema.msgTextCol} AS content,
             ${modelExpr} AS model,
             ${tsExpr} AS created_at,
             ${titleExpr} AS session_title,
             ${sourceExpr} AS source,
             ${projectExpr} AS project,
             ${branchExpr} AS git_branch,
             bm25(messages_fts) AS rank
           FROM messages_fts
           ${joinSql}
           LEFT JOIN sessions s ON s.id = m.${schema.msgSessionCol}
           WHERE messages_fts MATCH ?
           ${extraWhere}
           ORDER BY rank ASC, m.rowid DESC
           LIMIT ?`;
        try {
          candidateRows = db.prepare(extFtsSql).all(ftsMatchExpr, ...params, overFetch);
        } catch {
          candidateRows = [];
        }
        if (candidateRows.length === 0 && trimmedQuery && !rawFts) {
          const relaxedExtFts = buildRelaxedFtsQuery(trimmedQuery, { segmentCjk: false });
          if (relaxedExtFts && relaxedExtFts !== ftsMatchExpr) {
            usedRelaxedFallback = true;
            try {
              candidateRows = db.prepare(extFtsSql).all(relaxedExtFts, ...params, overFetch);
            } catch {
              candidateRows = [];
            }
          }
        }
      }

      if (candidateRows.length === 0) {
        const runLike = (tokens, joinOp) => {
          const likeWhere = [...where];
          const likeParams = [...params];
          if (tokens.length > 0) {
            const clauses = [];
            for (const token of tokens) {
              if (schema.sessionTitleCol) {
                clauses.push(`(m.${schema.msgTextCol} LIKE ? OR s.${schema.sessionTitleCol} LIKE ?)`);
                likeParams.push(`%${token}%`, `%${token}%`);
              } else {
                clauses.push(`m.${schema.msgTextCol} LIKE ?`);
                likeParams.push(`%${token}%`);
              }
            }
            likeWhere.push(`(${clauses.join(` ${joinOp} `)})`);
          }
          const whereSql = likeWhere.length > 0 ? `WHERE ${likeWhere.join(" AND ")}` : "";
          return db
            .prepare(
              `SELECT
                 m.rowid AS _rowid,
                 m.${schema.msgIdCol} AS message_id,
                 m.${schema.msgSessionCol} AS session_id,
                 ${roleExpr} AS role,
                 m.${schema.msgTextCol} AS content,
                 ${modelExpr} AS model,
                 ${tsExpr} AS created_at,
                 ${titleExpr} AS session_title,
                 ${sourceExpr} AS source,
                 ${projectExpr} AS project,
                 ${branchExpr} AS git_branch,
                 NULL AS rank
               FROM messages m
               LEFT JOIN sessions s ON s.id = m.${schema.msgSessionCol}
               ${whereSql}
               ORDER BY m.rowid DESC
               LIMIT ?`,
            )
            .all(...likeParams, overFetch);
        };

        if (!trimmedQuery) {
          candidateRows = filePatterns
            ? runLike(filePatterns.ftsTerms, "OR")
            : runLike([], "AND");
        } else {
          const rawTokens = trimmedQuery.split(/\s+/).filter(Boolean);
          usedRelaxedFallback = false;
          candidateRows = runLike(rawTokens, "AND");
          if (candidateRows.length === 0 && !rawFts) {
            const salientTerms = extractSalientQueryTerms(trimmedQuery, { maxTerms: 8 });
            if (salientTerms.length > 0) {
              usedRelaxedFallback = true;
              candidateRows = runLike(salientTerms, "OR");
            }
          }
        }
      }

      // Clean system prefixes/context shells from read-only external Obelisk messages and
      // re-verify query match against the cleaned dialogue body so hits inside injected
      // `[Context: ...]`, `TODAY'S TIME-CLUE REFERENCES`, or `## Relevant Memories` are dropped.
      const cleanedCandidates = [];
      for (const row of candidateRows) {
        if (cleanProject && !matchesProjectFilter(row.project, cleanProject)) {
          continue;
        }
        if (sinceMs !== null || untilMs !== null) {
          const tsMs = toTimestampMsSafe(row.created_at);
          if (tsMs === null) continue;
          if (sinceMs !== null && tsMs < sinceMs) continue;
          if (untilMs !== null && tsMs > untilMs) continue;
        }
        const cleanedContent = stripSystemWrappers(row.content);
        if (!cleanedContent) {
          continue;
        }
        const cleanedTitle = sanitizeSessionTitle(row.session_title);
        if (filePatterns && !matchesFileReference(cleanedContent, cleanedTitle, row.project || "", filePatterns)) {
          continue;
        }
        let conceptEval = null;
        if (trimmedQuery && !rawFts) {
          conceptEval = evaluateConceptMatch(cleanedContent, cleanedTitle, trimmedQuery, {
            relaxed: usedRelaxedFallback,
          });
          if (!conceptEval.passed) {
            continue;
          }
        }
        cleanedCandidates.push({
          ...row,
          content: cleanedContent,
          session_title: cleanedTitle,
          _eval: conceptEval,
        });
      }

      if (usedRelaxedFallback && cleanedCandidates.length > 1) {
        cleanedCandidates.sort((a, b) => {
          const mcDiff = (b._eval?.matchedConcepts ?? 0) - (a._eval?.matchedConcepts ?? 0);
          if (mcDiff !== 0) return mcDiff;
          const covDiff = (b._eval?.coverage ?? 0) - (a._eval?.coverage ?? 0);
          if (Math.abs(covDiff) > 1e-6) return covDiff;
          const rankA = a.rank === null || a.rank === undefined ? 0 : Number(a.rank);
          const rankB = b.rank === null || b.rank === undefined ? 0 : Number(b.rank);
          if (rankA !== rankB) return rankA - rankB;
          return Number(b._rowid ?? 0) - Number(a._rowid ?? 0);
        });
      }

      const filtered = cleanedCandidates.slice(0, safeLimit);

      const orderSql = schema.msgTurnCol ? `ORDER BY m.${schema.msgTurnCol} ASC, m.rowid ASC` : `ORDER BY m.rowid ASC`;
      const metaFilter = schema.msgIsMetaCol ? `AND COALESCE(m.${schema.msgIsMetaCol}, 0) = 0` : "";
      const sessionMsgsStmt = db.prepare(
        `SELECT
           m.rowid AS _rowid,
           m.${schema.msgIdCol} AS message_id,
           ${roleExpr} AS role,
           m.${schema.msgTextCol} AS content,
           ${modelExpr} AS model,
           ${tsExpr} AS created_at
         FROM messages m
         WHERE m.${schema.msgSessionCol} = ?
         ${metaFilter}
         ${orderSql}`,
      );

      const sessionCache = new Map();
      return filtered.map((row) => {
        let allMsgs = sessionCache.get(row.session_id);
        if (!allMsgs) {
          allMsgs = sessionMsgsStmt.all(row.session_id);
          sessionCache.set(row.session_id, allMsgs);
        }
        const matchPos = allMsgs.findIndex((m) => String(m.message_id) === String(row.message_id));
        const start = Math.max(0, (matchPos >= 0 ? matchPos : 0) - safeBefore);
        const end = Math.min(allMsgs.length - 1, (matchPos >= 0 ? matchPos : 0) + safeAfter);
        const windowRows = matchPos >= 0 ? allMsgs.slice(start, end + 1) : [row];

        return {
          source: `obelisk:${row.source}`,
          session_id: String(row.session_id),
          session_title: row.session_title,
          ...(row.project ? { project: row.project } : {}),
          ...(row.git_branch ? { git_branch: row.git_branch } : {}),
          match: {
            message_id: String(row.message_id),
            turn_index: matchPos >= 0 ? matchPos : 0,
            role: row.role,
            created_at: String(row.created_at ?? ""),
            content: row.content,
            model: row.model ?? null,
            rank: row.rank === null || row.rank === undefined ? null : Number(row.rank),
          },
          context: windowRows
            .map((c, i) => {
              const isMatch = String(c.message_id) === String(row.message_id);
              return {
                message_id: String(c.message_id),
                turn_index: start + i,
                role: c.role,
                created_at: String(c.created_at ?? ""),
                content: isMatch ? row.content : stripSystemWrappers(c.content),
                model: c.model ?? null,
                is_match: isMatch,
              };
            })
            .filter((c) => c.is_match || c.content.length > 0),
        };
      });
    },
    [],
  );
}

export function getExternalObeliskSessionContext(
  obeliskDbPath,
  sessionId,
  {
    messageId = null,
    turnIndex = null,
    fromTurn = null,
    toTurn = null,
    since = null,
    until = null,
    role = null,
    grep = null,
    before = 2,
    after = 2,
    limit = 20,
    offset = 0,
  } = {},
) {
  if (!sessionId || !obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
    return null;
  }

  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const grepLower = grep && String(grep).trim() ? String(grep).trim().toLowerCase() : null;
  const hasExplicitRange =
    (fromTurn !== null && fromTurn !== undefined && Number.isFinite(Number(fromTurn))) ||
    (toTurn !== null && toTurn !== undefined && Number.isFinite(Number(toTurn)));
  const hasIntraFilter = Boolean(sinceMs !== null || untilMs !== null || role || grepLower);

  return runExternalObeliskSafe(
    obeliskDbPath,
    (db) => {
      const schema = inspectExternalObeliskSchema(db);
      if (!schema || !schema.msgTextCol) {
        return null;
      }

      const titleExpr = schema.sessionTitleCol ? `COALESCE(s.${schema.sessionTitleCol}, '')` : "''";
      const sourceExpr = schema.sessionSourceCol
        ? `COALESCE(s.${schema.sessionSourceCol}, 'obelisk')`
        : "'obelisk'";
      const createdExpr = schema.sessionCreatedCol ? `s.${schema.sessionCreatedCol}` : "''";
      const updatedExpr = schema.sessionUpdatedCol ? `s.${schema.sessionUpdatedCol}` : createdExpr;
      const projectExpr = schema.sessionProjectCol ? `s.${schema.sessionProjectCol}` : "NULL";
      const branchExpr = schema.sessionBranchCol ? `s.${schema.sessionBranchCol}` : "NULL";

      const session = db
        .prepare(
          `SELECT
             s.id AS id,
             ${sourceExpr} AS source,
             ${titleExpr} AS title,
             ${projectExpr} AS project,
             ${branchExpr} AS git_branch,
             ${createdExpr} AS created_at,
             ${updatedExpr} AS updated_at
           FROM sessions s
           WHERE s.id = ?`,
        )
        .get(sessionId);
      if (!session) {
        return null;
      }

      const roleExpr = schema.msgRoleCol ? `COALESCE(m.${schema.msgRoleCol}, 'unknown')` : "'unknown'";
      const modelExpr = schema.msgModelCol ? `m.${schema.msgModelCol}` : "NULL";
      const parentExpr = schema.msgParentCol ? `m.${schema.msgParentCol}` : "NULL";
      const tsExpr = schema.msgTsCol ? `m.${schema.msgTsCol}` : "''";
      const metaFilter = schema.msgIsMetaCol ? `AND COALESCE(m.${schema.msgIsMetaCol}, 0) = 0` : "";
      const orderSql = schema.msgTurnCol ? `ORDER BY m.${schema.msgTurnCol} ASC, m.rowid ASC` : `ORDER BY m.rowid ASC`;

      const allMsgs = db
        .prepare(
          `SELECT
             m.rowid AS _rowid,
             m.${schema.msgIdCol} AS message_id,
             ${parentExpr} AS parent_uuid,
             ${roleExpr} AS role,
             m.${schema.msgTextCol} AS content,
             ${modelExpr} AS model,
             ${tsExpr} AS created_at
           FROM messages m
           WHERE m.${schema.msgSessionCol} = ?
           ${metaFilter}
           ${orderSql}`,
        )
        .all(sessionId);

      let anchorTurn = turnIndex;
      let anchorMsgId = messageId;
      if (messageId) {
        const pos = allMsgs.findIndex((m) => String(m.message_id) === String(messageId));
        if (pos < 0) {
          return null;
        }
        anchorTurn = pos;
        anchorMsgId = String(allMsgs[pos].message_id);
      }

      let windowStart = 0;
      let windowMsgs;
      if (anchorTurn !== null && anchorTurn !== undefined && Number.isFinite(Number(anchorTurn))) {
        const t = Number(anchorTurn);
        windowStart = Math.max(0, t - Math.max(0, Number(before) || 0));
        const windowEnd = Math.min(allMsgs.length - 1, t + Math.max(0, Number(after) || 0));
        windowMsgs = allMsgs.slice(windowStart, windowEnd + 1);
      } else if (hasExplicitRange) {
        windowStart =
          fromTurn !== null && fromTurn !== undefined && Number.isFinite(Number(fromTurn))
            ? Math.max(0, Number(fromTurn))
            : 0;
        const windowEnd =
          toTurn !== null && toTurn !== undefined && Number.isFinite(Number(toTurn))
            ? Math.min(allMsgs.length - 1, Math.max(windowStart, Number(toTurn)))
            : allMsgs.length - 1;
        windowMsgs = windowStart < allMsgs.length ? allMsgs.slice(windowStart, windowEnd + 1) : [];
      } else if (hasIntraFilter) {
        windowStart = 0;
        windowMsgs = allMsgs;
      } else {
        windowStart = Math.max(0, Number(offset) || 0);
        const safeLimit = Math.max(1, Number(limit) || 20);
        windowMsgs = allMsgs.slice(windowStart, windowStart + safeLimit);
      }

      const fullSource = `obelisk:${session.source}`;
      let mapped = windowMsgs
        .map((r, i) => {
          const turnIdx = windowStart + i;
          const isMatch = anchorMsgId
            ? String(r.message_id) === String(anchorMsgId)
            : anchorTurn !== null && turnIdx === Number(anchorTurn);
          return {
            message_id: String(r.message_id),
            session_id: String(session.id),
            parent_uuid: r.parent_uuid ?? null,
            turn_index: turnIdx,
            source: fullSource,
            role: r.role,
            content: stripSystemWrappers(r.content),
            model: r.model ?? null,
            created_at: String(r.created_at ?? ""),
            timestamp: String(r.created_at ?? ""),
            is_match: isMatch,
          };
        })
        .filter((m) => {
          if (!m.is_match && m.content.length === 0) return false;
          if (sinceMs !== null || untilMs !== null) {
            const tsMs = toTimestampMsSafe(m.created_at);
            if (tsMs === null) return false;
            if (sinceMs !== null && tsMs < sinceMs) return false;
            if (untilMs !== null && tsMs > untilMs) return false;
          }
          if (role && m.role !== role) return false;
          if (grepLower && !m.content.toLowerCase().includes(grepLower)) return false;
          return true;
        });

      if (!anchorMsgId && (anchorTurn === null || anchorTurn === undefined) && !hasExplicitRange && hasIntraFilter) {
        const safeOffset = Math.max(0, Number(offset) || 0);
        const safeLimit = Math.max(1, Number(limit) || 20);
        mapped = mapped.slice(safeOffset, safeOffset + safeLimit);
      }

      return {
        session: {
          id: String(session.id),
          source: fullSource,
          title: sanitizeSessionTitle(session.title),
          project: session.project ?? null,
          git_branch: session.git_branch ?? null,
          created_at: String(session.created_at ?? ""),
          updated_at: String(session.updated_at ?? ""),
          message_count: allMsgs.length,
        },
        anchor_message_id: anchorMsgId,
        anchor_turn_index: anchorTurn,
        messages: mapped,
      };
    },
    null,
  );
}

export function listExternalObeliskSessions(
  obeliskDbPath,
  {
    source = null,
    since = null,
    until = null,
    query = null,
    project = null,
    file = null,
    limit = 20,
    offset = 0,
  } = {},
) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
    return [];
  }
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const cleanProject = project && String(project).trim() ? String(project).trim() : null;
  const filePatterns = extractFileMatchPatterns(file);
  const normalizedSource =
    source && String(source).startsWith("obelisk:")
      ? String(source).slice("obelisk:".length)
      : source;

  let allowedSessionIds = null;
  if (filePatterns) {
    const fileHits = searchExternalObeliskDb(obeliskDbPath, {
      file,
      source,
      since,
      until,
      project: cleanProject,
      before: 0,
      after: 0,
      limit: Math.min(100, Math.max(40, (safeLimit + safeOffset) * 3)),
    });
    allowedSessionIds = new Set(fileHits.map((h) => h.session_id));
    if (allowedSessionIds.size === 0) {
      return [];
    }
  }

  return runExternalObeliskSafe(
    obeliskDbPath,
    (db) => {
      const schema = inspectExternalObeliskSchema(db);
      if (!schema) return [];
      if (cleanProject && !schema.sessionProjectCol) return [];

      const titleExpr = schema.sessionTitleCol ? `COALESCE(s.${schema.sessionTitleCol}, '')` : "''";
      const sourceExpr = schema.sessionSourceCol
        ? `COALESCE(s.${schema.sessionSourceCol}, 'obelisk')`
        : "'obelisk'";
      const projectExpr = schema.sessionProjectCol ? `s.${schema.sessionProjectCol}` : "NULL";
      const branchExpr = schema.sessionBranchCol ? `s.${schema.sessionBranchCol}` : "NULL";
      const createdExpr = schema.sessionCreatedCol ? `s.${schema.sessionCreatedCol}` : "''";
      const updatedExpr = schema.sessionUpdatedCol ? `s.${schema.sessionUpdatedCol}` : createdExpr;

      const where = [];
      const params = [];
      if (schema.sessionVisibilityCol) {
        where.push(`COALESCE(s.${schema.sessionVisibilityCol}, 'visible') != 'hidden'`);
      }
      if (normalizedSource && schema.sessionSourceCol) {
        where.push(`s.${schema.sessionSourceCol} = ?`);
        params.push(normalizedSource);
      }
      if (cleanProject && schema.sessionProjectCol) {
        const projectToken = cleanProject.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
        where.push(`LOWER(COALESCE(s.${schema.sessionProjectCol}, '')) LIKE ?`);
        params.push(`%${projectToken}%`);
      }
      if (query && query.trim()) {
        if (schema.sessionTitleCol && schema.sessionProjectCol) {
          where.push(`(s.${schema.sessionTitleCol} LIKE ? OR COALESCE(s.${schema.sessionProjectCol}, '') LIKE ?)`);
          params.push(`%${query.trim()}%`, `%${query.trim()}%`);
        } else if (schema.sessionTitleCol) {
          where.push(`s.${schema.sessionTitleCol} LIKE ?`);
          params.push(`%${query.trim()}%`);
        }
      }
      if (allowedSessionIds) {
        const placeholders = [...allowedSessionIds].map(() => "?").join(", ");
        where.push(`s.id IN (${placeholders})`);
        params.push(...allowedSessionIds);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      const msgCountMeta = schema.msgIsMetaCol ? `AND COALESCE(m.${schema.msgIsMetaCol}, 0) = 0` : "";
      const rows = db
        .prepare(
          `SELECT
             s.id AS id,
             ${sourceExpr} AS source,
             ${titleExpr} AS title,
             ${projectExpr} AS project,
             ${branchExpr} AS git_branch,
             ${createdExpr} AS created_at,
             ${updatedExpr} AS updated_at,
             (SELECT COUNT(*) FROM messages m WHERE m.${schema.msgSessionCol} = s.id ${msgCountMeta}) AS message_count
           FROM sessions s
           ${whereSql}
           ORDER BY s.rowid DESC
           LIMIT ?`,
        )
        .all(...params, Math.max((safeLimit + safeOffset) * 3, 60));

      return rows
        .filter((r) => {
          if (cleanProject && !matchesProjectFilter(r.project, cleanProject)) return false;
          if (sinceMs === null && untilMs === null) return true;
          const startMs = toTimestampMsSafe(r.created_at || r.updated_at);
          const endMs = toTimestampMsSafe(r.updated_at || r.created_at);
          if (startMs === null && endMs === null) return false;
          if (sinceMs !== null && (endMs ?? startMs) < sinceMs) return false;
          if (untilMs !== null && (startMs ?? endMs) > untilMs) return false;
          return true;
        })
        .slice(safeOffset, safeOffset + safeLimit)
        .map((r) => ({
          id: String(r.id),
          source: `obelisk:${r.source}`,
          title: sanitizeSessionTitle(r.title),
          project: r.project ?? null,
          git_branch: r.git_branch ?? null,
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
          message_count: Number(r.message_count ?? 0),
        }));
    },
    [],
  );
}

export function queryExternalObeliskMemories(
  obeliskDbPath,
  { block = null, query = null, limit = 50 } = {},
) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
    return [];
  }
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));

  return runExternalObeliskSafe(
    obeliskDbPath,
    (db) => {
      const schema = inspectExternalObeliskSchema(db);
      if (!schema || !schema.tables.has("memories") || !schema.memContentCol) {
        return [];
      }

      const keyExpr = schema.memKeyCol ? `COALESCE(m.${schema.memKeyCol}, '')` : "''";
      const blockExpr = schema.memBlockCol ? `COALESCE(m.${schema.memBlockCol}, 'obelisk')` : "'obelisk'";
      const tsExpr = schema.memTsCol ? `COALESCE(m.${schema.memTsCol}, '')` : "''";
      const srcExpr = schema.memSourceCol ? `m.${schema.memSourceCol}` : "NULL";

      const where = [];
      const params = [];
      if (schema.memDeletedCol) {
        where.push(`m.${schema.memDeletedCol} IS NULL`);
      }
      if (block && schema.memBlockCol) {
        where.push(`m.${schema.memBlockCol} = ?`);
        params.push(block);
      }

      const trimmedQuery = String(query ?? "").trim();
      if (trimmedQuery && isLowInformationQuery(trimmedQuery)) {
        return [];
      }
      let rows = [];
      let usedRelaxed = false;
      const memFetchLimit = Math.max(safeLimit * 2, 20);
      if (trimmedQuery && schema.tables.has("memories_fts")) {
        const escaped = trimmedQuery
          .split(/\s+/)
          .filter(Boolean)
          .map((t) => `"${t.replaceAll('"', '""')}"`)
          .join(" AND ");
        const joinSql = schema.memFtsCols.has("memory_id")
          ? `JOIN memories m ON m.${schema.memIdCol} = memories_fts.memory_id`
          : `JOIN memories m ON m.rowid = memories_fts.rowid`;
        const extraWhere = where.length > 0 ? `AND ${where.join(" AND ")}` : "";
        const extMemFtsSql = `SELECT
             m.${schema.memIdCol} AS id,
             ${blockExpr} AS block,
             ${keyExpr} AS key,
             m.${schema.memContentCol} AS content,
             ${tsExpr} AS observed_at,
             ${srcExpr} AS source
           FROM memories_fts
           ${joinSql}
           WHERE memories_fts MATCH ?
           ${extraWhere}
           ORDER BY bm25(memories_fts) ASC, m.rowid DESC
           LIMIT ?`;
        try {
          rows = db.prepare(extMemFtsSql).all(escaped, ...params, memFetchLimit);
        } catch {
          rows = [];
        }
        if (rows.length === 0) {
          const relaxedExtMem = buildRelaxedFtsQuery(trimmedQuery, { segmentCjk: false });
          if (relaxedExtMem && relaxedExtMem !== escaped) {
            usedRelaxed = true;
            try {
              rows = db.prepare(extMemFtsSql).all(relaxedExtMem, ...params, memFetchLimit);
            } catch {
              rows = [];
            }
          }
        }
      }

      if (rows.length === 0) {
        const runMemLike = (tokens, joinOp) => {
          const likeWhere = [...where];
          const likeParams = [...params];
          if (tokens.length > 0) {
            const clauses = [];
            for (const token of tokens) {
              if (schema.memKeyCol) {
                clauses.push(`(m.${schema.memContentCol} LIKE ? OR m.${schema.memKeyCol} LIKE ?)`);
                likeParams.push(`%${token}%`, `%${token}%`);
              } else {
                clauses.push(`m.${schema.memContentCol} LIKE ?`);
                likeParams.push(`%${token}%`);
              }
            }
            likeWhere.push(`(${clauses.join(` ${joinOp} `)})`);
          }
          const whereSql = likeWhere.length > 0 ? `WHERE ${likeWhere.join(" AND ")}` : "";
          return db
            .prepare(
              `SELECT
                 m.${schema.memIdCol} AS id,
                 ${blockExpr} AS block,
                 ${keyExpr} AS key,
                 m.${schema.memContentCol} AS content,
                 ${tsExpr} AS observed_at,
                 ${srcExpr} AS source
               FROM memories m
               ${whereSql}
               ORDER BY m.rowid DESC
               LIMIT ?`,
            )
            .all(...likeParams, memFetchLimit);
        };

        if (!trimmedQuery) {
          rows = runMemLike([], "AND");
        } else {
          usedRelaxed = false;
          rows = runMemLike(trimmedQuery.split(/\s+/).filter(Boolean), "AND");
          if (rows.length === 0) {
            const salientTerms = extractSalientQueryTerms(trimmedQuery, { maxTerms: 8 });
            if (salientTerms.length > 0) {
              usedRelaxed = true;
              rows = runMemLike(salientTerms, "OR");
            }
          }
        }
      }

      const cleaned = [];
      for (const r of rows) {
        const content = stripSystemWrappers(String(r.content || ""));
        if (!content) continue;
        const key = String(r.key || r.id);
        if (trimmedQuery && !evaluateConceptMatch(content, key, trimmedQuery, { relaxed: usedRelaxed }).passed) {
          continue;
        }
        cleaned.push({
          id: `obelisk:${r.id}`,
          tier: "obelisk",
          block: String(r.block || "obelisk"),
          key,
          content,
          observed_at: String(r.observed_at || ""),
          valid_from: String(r.observed_at || ""),
          valid_until: null,
          retired_at: null,
          reason: null,
          validity_status: "active",
          superseded_by: null,
          source: r.source ? `obelisk:${r.source}` : "obelisk",
          pinned: 0,
        });
        if (cleaned.length >= safeLimit) break;
      }
      return cleaned;
    },
    [],
  );
}

function mergeFederatedSessions(localSessions, externalSessions, { limit = 20, offset = 0 } = {}) {
  const seen = new Set();
  const merged = [];
  for (const s of [...localSessions, ...externalSessions]) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    merged.push(s);
  }
  merged.sort((a, b) => {
    const aMs = toTimestampMsSafe(a.updated_at || a.created_at) ?? 0;
    const bMs = toTimestampMsSafe(b.updated_at || b.created_at) ?? 0;
    return bMs - aMs;
  });
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.max(1, Number(limit) || 20);
  return merged.slice(safeOffset, safeOffset + safeLimit);
}

function mergeFederatedSearchHits(localHits, externalHits, { limit = 10 } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
  const seen = new Set();
  const dedup = (arr) => {
    const out = [];
    for (const h of arr) {
      const key = `${h.session_id}:${h.match?.message_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(h);
    }
    return out;
  };

  const localClean = dedup(localHits);
  const extClean = dedup(externalHits);
  if (extClean.length === 0) {
    return localClean.slice(0, safeLimit);
  }
  if (localClean.length === 0) {
    return extClean.slice(0, safeLimit);
  }

  // Fair rank-aware interleave so neither local archive nor external Obelisk starves the other
  // when both have strong matches (raw BM25 magnitudes across separate SQLite DBs are incomparable).
  const scored = [];
  localClean.forEach((hit, idx) => {
    const tsMs = toTimestampMsSafe(hit.match?.created_at) ?? 0;
    scored.push({ hit, posScore: 1 / (idx + 1), tsMs });
  });
  extClean.forEach((hit, idx) => {
    const tsMs = toTimestampMsSafe(hit.match?.created_at) ?? 0;
    scored.push({ hit, posScore: 1 / (idx + 1), tsMs });
  });

  scored.sort((a, b) => {
    if (Math.abs(a.posScore - b.posScore) > 1e-9) {
      return b.posScore - a.posScore;
    }
    return b.tsMs - a.tsMs;
  });

  return scored.slice(0, safeLimit).map((item) => item.hit);
}

function safeNormalizeKey(raw) {
  try {
    return normalizeKey(String(raw || ""));
  } catch {
    return String(raw || "").trim().toLowerCase();
  }
}

function isoDatePrefix(rawTs) {
  const s = String(rawTs || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.slice(0, 10);
  }
  const ms = toTimestampMsSafe(rawTs);
  if (ms !== null) {
    return new Date(ms).toISOString().slice(0, 10);
  }
  return "unknown-date";
}

function encodeVirtualSource(src) {
  return String(src || "alma").replaceAll("/", "_");
}

function decodeVirtualSource(seg) {
  return String(seg || "").trim() || null;
}

/**
 * Parse a virtual log filesystem path (supporting optional `#L10-L25` / `#10-25` / `#L10`
 * turn-range anchors) into a deterministic route descriptor.
 */
export function parseVirtualLogPath(rawPath = "/") {
  let input = String(rawPath ?? "/").trim();
  let anchorFromTurn = null;
  let anchorToTurn = null;

  const anchorMatch = /#L?(\d+)(?:-L?(\d+))?$/i.exec(input);
  if (anchorMatch) {
    anchorFromTurn = Number.parseInt(anchorMatch[1], 10);
    anchorToTurn =
      anchorMatch[2] !== undefined ? Number.parseInt(anchorMatch[2], 10) : anchorFromTurn;
    input = input.slice(0, anchorMatch.index).trim();
  }

  input = input
    .replace(/^memory:\/\/logs\/?/i, "")
    .replace(/^logs:\/\//i, "")
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");

  if (!input || input === ".") {
    return { route: "root", cleanPath: "/", anchorFromTurn, anchorToTurn };
  }

  const segs = input.split("/").filter(Boolean);
  const first = segs[0];

  if (first === "dates") {
    if (segs.length === 1) {
      return { route: "dates", cleanPath: "/dates", anchorFromTurn, anchorToTurn };
    }
    if (segs.length === 2 && DATE_KEY_RE.test(segs[1])) {
      return {
        route: "date",
        date: segs[1],
        cleanPath: `/dates/${segs[1]}`,
        anchorFromTurn,
        anchorToTurn,
      };
    }
    if (segs.length >= 3 && DATE_KEY_RE.test(segs[1])) {
      const date = segs[1];
      const hasSource = segs.length >= 4;
      const source = hasSource ? decodeVirtualSource(segs[2]) : null;
      const rawFile = hasSource ? segs.slice(3).join("/") : segs.slice(2).join("/");
      const sessionId = rawFile.replace(/\.md$/i, "");
      return {
        route: "file",
        date,
        source,
        sessionId,
        cleanPath: `/dates/${date}/${source ? `${source}/` : ""}${sessionId}.md`,
        anchorFromTurn,
        anchorToTurn,
      };
    }
  }

  if (DATE_KEY_RE.test(first)) {
    if (segs.length === 1) {
      return {
        route: "date",
        date: first,
        cleanPath: `/dates/${first}`,
        anchorFromTurn,
        anchorToTurn,
      };
    }
    const hasSource = segs.length >= 3;
    const source = hasSource ? decodeVirtualSource(segs[1]) : null;
    const rawFile = hasSource ? segs.slice(2).join("/") : segs[1];
    const sessionId = rawFile.replace(/\.md$/i, "");
    return {
      route: "file",
      date: first,
      source,
      sessionId,
      cleanPath: `/dates/${first}/${source ? `${source}/` : ""}${sessionId}.md`,
      anchorFromTurn,
      anchorToTurn,
    };
  }

  // Support YYYY/MM/DD date paths as well.
  if (
    segs.length >= 3 &&
    /^\d{4}$/.test(segs[0]) &&
    /^\d{2}$/.test(segs[1]) &&
    /^\d{2}$/.test(segs[2])
  ) {
    const date = `${segs[0]}-${segs[1]}-${segs[2]}`;
    if (segs.length === 3) {
      return { route: "date", date, cleanPath: `/dates/${date}`, anchorFromTurn, anchorToTurn };
    }
    const hasSource = segs.length >= 5;
    const source = hasSource ? decodeVirtualSource(segs[3]) : null;
    const rawFile = hasSource ? segs.slice(4).join("/") : segs[3];
    const sessionId = rawFile.replace(/\.md$/i, "");
    return {
      route: "file",
      date,
      source,
      sessionId,
      cleanPath: `/dates/${date}/${source ? `${source}/` : ""}${sessionId}.md`,
      anchorFromTurn,
      anchorToTurn,
    };
  }

  if (first === "projects") {
    if (segs.length === 1) {
      return { route: "projects", cleanPath: "/projects", anchorFromTurn, anchorToTurn };
    }
    const projectFilter = decodeURIComponent(segs.slice(1).join("/"));
    return {
      route: "project",
      project: projectFilter,
      cleanPath: `/projects/${projectFilter}`,
      anchorFromTurn,
      anchorToTurn,
    };
  }

  if (first === "sources") {
    if (segs.length === 1) {
      return { route: "sources", cleanPath: "/sources", anchorFromTurn, anchorToTurn };
    }
    const src = decodeURIComponent(segs.slice(1).join("/"));
    return {
      route: "source",
      source: src,
      cleanPath: `/sources/${src}`,
      anchorFromTurn,
      anchorToTurn,
    };
  }

  if (first === "sessions" && segs.length >= 2) {
    const sessionId = segs.slice(1).join("/").replace(/\.md$/i, "");
    return {
      route: "file",
      date: null,
      source: null,
      sessionId,
      cleanPath: `/sessions/${sessionId}.md`,
      anchorFromTurn,
      anchorToTurn,
    };
  }

  // Fallback: treat bare `<session_id>` or `<session_id>.md` as a direct session file read.
  const sessionId = input.replace(/\.md$/i, "");
  return {
    route: "file",
    date: null,
    source: null,
    sessionId,
    cleanPath: `/sessions/${sessionId}.md`,
    anchorFromTurn,
    anchorToTurn,
  };
}

function renderSessionTranscriptMarkdown(ctx, virtualPath) {
  const s = ctx.session;
  const headerLines = [
    `# ${s.title || "(untitled)"}`,
    `- path: \`${virtualPath}\``,
    `- session_id: \`${s.id}\` | source: \`${s.source}\`${s.project ? ` | project: \`${s.project}\`` : ""}${s.git_branch ? ` | branch: \`${s.git_branch}\`` : ""}`,
    `- time: ${s.created_at || "?"} .. ${s.updated_at || "?"} | total_turns: ${s.message_count}`,
    "",
  ];
  const bodyLines = ctx.messages.map((m) => {
    const marker = m.is_match ? ">>> " : "";
    return `${marker}[#${m.turn_index} ${m.created_at}] ${m.role}: ${m.content}`;
  });
  return `${headerLines.join("\n")}${bodyLines.join("\n")}\n`;
}

/**
 * Create an Obelisk-compatible query API object over the cold archive DB
 * (plus read-only external Obelisk SQLite federation when `obeliskDbPath` is set).
 */
export function createObeliskQueryApi(archiveDbPath, { obeliskDbPath = null } = {}) {
  const ensureDb = () => openColdDb(archiveDbPath);
  const shouldUseExternal = (includeObelisk) =>
    includeObelisk === undefined ? Boolean(obeliskDbPath) : Boolean(includeObelisk && obeliskDbPath);

  const api = {
    overview({ includeObelisk } = {}) {
      const local = withColdDb(archiveDbPath, (db) => getColdArchiveStats(db));
      const externalObelisk = shouldUseExternal(includeObelisk)
        ? getExternalObeliskOverview(obeliskDbPath)
        : null;
      return {
        archiveDbPath,
        ...local,
        externalObelisk,
      };
    },

    sessions(opts = {}) {
      const routing = normalizeSourceRouting(opts.source);
      const useExt = shouldUseExternal(opts.includeObelisk) && routing.queryExternal;
      const safeLimit = Math.max(1, Number(opts.limit) || 20);
      const safeOffset = Math.max(0, Number(opts.offset) || 0);
      const fetchWindow = useExt ? safeLimit + safeOffset : safeLimit;

      let local = [];
      if (routing.queryLocal) {
        const db = ensureDb();
        try {
          local = listColdSessions(db, {
            ...opts,
            source: routing.localSource,
            limit: fetchWindow,
            offset: useExt ? 0 : safeOffset,
          });
        } finally {
          db.close();
        }
      }

      if (!useExt) {
        return local;
      }

      const ext = listExternalObeliskSessions(obeliskDbPath, {
        ...opts,
        source: routing.externalSource,
        limit: fetchWindow,
        offset: 0,
      });
      return mergeFederatedSessions(local, ext, { limit: safeLimit, offset: safeOffset });
    },

    search(query, opts = {}) {
      const routing = normalizeSourceRouting(opts.source);
      const useExt = shouldUseExternal(opts.includeObelisk) && routing.queryExternal;
      const safeLimit = Math.max(1, Math.min(100, Number(opts.limit) || 10));

      let local = [];
      if (routing.queryLocal) {
        const db = ensureDb();
        try {
          local = searchColdArchive(db, {
            ...opts,
            source: routing.localSource,
            query,
            limit: safeLimit,
          });
        } finally {
          db.close();
        }
      }

      if (!useExt) {
        return local;
      }

      const ext = searchExternalObeliskDb(obeliskDbPath, {
        ...opts,
        source: routing.externalSource,
        query,
        limit: safeLimit,
      });
      return mergeFederatedSearchHits(local, ext, { limit: safeLimit });
    },

    messages(sessionId, opts = {}) {
      const routing = normalizeSourceRouting(opts.source);
      const useExt = shouldUseExternal(opts.includeObelisk) && routing.queryExternal;

      if (routing.queryLocal) {
        const db = ensureDb();
        try {
          const localCtx = getSessionContext(db, sessionId, opts);
          if (localCtx) {
            return localCtx;
          }
        } finally {
          db.close();
        }
      }

      if (useExt) {
        return getExternalObeliskSessionContext(obeliskDbPath, sessionId, opts);
      }
      return null;
    },

    memories(opts = {}) {
      const useExt = shouldUseExternal(opts.includeObelisk);
      const safeLimit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
      const asOfMs = opts.asOf ? parseTimeBoundMs(opts.asOf, { isEnd: true }) : null;
      const sinceMs = parseTimeBoundMs(opts.since, { isEnd: false });
      const untilMs = parseTimeBoundMs(opts.until, { isEnd: true });

      let local = [];
      let localKeyState = null;
      if (opts.tier !== "obelisk") {
        const db = ensureDb();
        try {
          local = queryColdMemories(db, { ...opts, limit: safeLimit });
          if (useExt && (opts.activeOnly || asOfMs !== null)) {
            localKeyState = db
              .prepare("SELECT key, validity_status, valid_from_ms, valid_until_ms FROM memories")
              .all();
          }
        } finally {
          db.close();
        }
      }

      if (!useExt || opts.tier === "hot" || opts.tier === "archive") {
        return local;
      }

      let ext = queryExternalObeliskMemories(obeliskDbPath, {
        block: opts.block,
        query: opts.query,
        limit: safeLimit,
      });

      if (asOfMs !== null || sinceMs !== null || untilMs !== null) {
        ext = ext.filter((m) => {
          const tsMs = toTimestampMsSafe(m.observed_at);
          if (tsMs === null) return false;
          if (asOfMs !== null && tsMs > asOfMs) return false;
          if (sinceMs !== null && tsMs < sinceMs) return false;
          if (untilMs !== null && tsMs > untilMs) return false;
          return true;
        });
      }

      // Cross-source conflict isolation: suppress external Obelisk memories shadowed by an
      // authoritative local active key or superseded/retired locally at or after their observation time.
      if (localKeyState && localKeyState.length > 0 && (opts.activeOnly || asOfMs !== null)) {
        const activeLocalKeys = new Set();
        const supersededUntilByKey = new Map();
        for (const row of localKeyState) {
          const normK = safeNormalizeKey(row.key);
          if (!normK) continue;
          if (row.validity_status === "active") {
            const vf = Number(row.valid_from_ms ?? 0);
            if (asOfMs === null || vf <= asOfMs) {
              activeLocalKeys.add(normK);
            }
          } else if (
            row.validity_status === "superseded" ||
            row.validity_status === "retired" ||
            row.validity_status === "expired"
          ) {
            const vu = row.valid_until_ms !== null && row.valid_until_ms !== undefined
              ? Number(row.valid_until_ms)
              : null;
            if (vu !== null && (asOfMs === null || vu <= asOfMs)) {
              const prev = supersededUntilByKey.get(normK) ?? 0;
              if (vu > prev) supersededUntilByKey.set(normK, vu);
            }
          }
        }
        ext = ext.filter((m) => {
          const normK = safeNormalizeKey(m.key);
          if (!normK) return true;
          if (activeLocalKeys.has(normK)) return false;
          const supUntil = supersededUntilByKey.get(normK);
          if (supUntil !== undefined) {
            const extMs = toTimestampMsSafe(m.observed_at) ?? 0;
            if (extMs <= supUntil) return false;
          }
          return true;
        });
      }

      return [...local, ...ext].slice(0, safeLimit);
    },

    supersededSources() {
      if (!fs.existsSync(archiveDbPath)) {
        return { bySessionMsg: new Map(), byExactSource: new Map() };
      }
      const db = ensureDb();
      try {
        return getSupersededSources(db);
      } finally {
        db.close();
      }
    },

    /**
     * Browse or directly read raw archived conversation logs as a virtual filesystem
     * (`/`, `/dates`, `/dates/YYYY-MM-DD`, `/projects/<name>`, `/sources/<src>`,
     * or session transcript files `/dates/YYYY-MM-DD/<source>/<session_id>.md#L0-L20`).
     */
    fs(virtualPath = "/", opts = {}) {
      const parsed = parseVirtualLogPath(virtualPath);
      const safeLimit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
      const safeOffset = Math.max(0, Number(opts.offset) || 0);
      const includeObelisk = opts.includeObelisk;

      const formatSessionFileEntry = (s) => {
        const d = isoDatePrefix(s.updated_at || s.created_at);
        const encSrc = encodeVirtualSource(s.source);
        return {
          name: `${encSrc}/${s.id}.md`,
          path: `/dates/${d}/${encSrc}/${s.id}.md`,
          type: "file",
          session_id: s.id,
          source: s.source,
          title: s.title || "(untitled)",
          project: s.project ?? null,
          git_branch: s.git_branch ?? null,
          created_at: s.created_at,
          updated_at: s.updated_at,
          message_count: s.message_count,
        };
      };

      const fetchAllSessionsForTree = () =>
        api.sessions({
          source: opts.source ?? null,
          since: opts.since ?? null,
          until: opts.until ?? null,
          project: opts.project ?? null,
          file: opts.file ?? null,
          limit: 500,
          offset: 0,
          includeObelisk,
        });

      const buildDateEntries = (sessions) => {
        const byDate = new Map();
        for (const s of sessions) {
          const d = isoDatePrefix(s.updated_at || s.created_at);
          let agg = byDate.get(d);
          if (!agg) {
            agg = { date: d, session_count: 0, message_count: 0, sources: new Set() };
            byDate.set(d, agg);
          }
          agg.session_count += 1;
          agg.message_count += Number(s.message_count || 0);
          agg.sources.add(s.source);
        }
        return [...byDate.values()]
          .sort((a, b) => b.date.localeCompare(a.date))
          .map((agg) => ({
            name: `${agg.date}/`,
            path: `/dates/${agg.date}`,
            type: "dir",
            date: agg.date,
            session_count: agg.session_count,
            message_count: agg.message_count,
            sources: [...agg.sources].sort(),
          }));
      };

      if (parsed.route === "root") {
        const sessions = fetchAllSessionsForTree();
        const dateDirs = buildDateEntries(sessions);
        const projects = new Set(sessions.map((s) => s.project).filter(Boolean));
        const sources = new Set(sessions.map((s) => s.source).filter(Boolean));
        return {
          kind: "dir",
          path: "/",
          total_sessions: sessions.length,
          entries: [
            {
              name: "dates/",
              path: "/dates",
              type: "dir",
              count: dateDirs.length,
              description: "Sessions grouped by date (YYYY-MM-DD)",
            },
            {
              name: "projects/",
              path: "/projects",
              type: "dir",
              count: projects.size,
              description: "Sessions grouped by workspace/project path",
            },
            {
              name: "sources/",
              path: "/sources",
              type: "dir",
              count: sources.size,
              description: "Sessions grouped by source (alma, obelisk:*)",
            },
            ...dateDirs.slice(0, safeLimit),
          ],
        };
      }

      if (parsed.route === "dates") {
        const sessions = fetchAllSessionsForTree();
        const dateDirs = buildDateEntries(sessions);
        return {
          kind: "dir",
          path: "/dates",
          count: dateDirs.length,
          entries: dateDirs.slice(safeOffset, safeOffset + safeLimit),
        };
      }

      if (parsed.route === "date") {
        const sessions = api.sessions({
          source: opts.source ?? null,
          since: opts.since ?? parsed.date,
          until: opts.until ?? parsed.date,
          project: opts.project ?? null,
          file: opts.file ?? null,
          limit: safeLimit,
          offset: safeOffset,
          includeObelisk,
        });
        return {
          kind: "dir",
          path: parsed.cleanPath,
          date: parsed.date,
          count: sessions.length,
          entries: sessions.map(formatSessionFileEntry),
        };
      }

      if (parsed.route === "projects") {
        const sessions = fetchAllSessionsForTree();
        const byProject = new Map();
        for (const s of sessions) {
          if (!s.project) continue;
          const normProj = String(s.project).trim().replaceAll("\\", "/").replace(/\/+$/, "");
          let agg = byProject.get(normProj);
          if (!agg) {
            agg = {
              project: normProj,
              slug: path.posix.basename(normProj) || normProj,
              session_count: 0,
              message_count: 0,
              latest_at: s.updated_at || s.created_at || "",
            };
            byProject.set(normProj, agg);
          }
          agg.session_count += 1;
          agg.message_count += Number(s.message_count || 0);
          const candTs = s.updated_at || s.created_at || "";
          if (candTs > agg.latest_at) agg.latest_at = candTs;
        }
        const entries = [...byProject.values()]
          .sort((a, b) => b.latest_at.localeCompare(a.latest_at))
          .slice(safeOffset, safeOffset + safeLimit)
          .map((agg) => ({
            name: `${agg.slug}/`,
            path: `/projects/${encodeURIComponent(agg.project)}`,
            type: "dir",
            project: agg.project,
            session_count: agg.session_count,
            message_count: agg.message_count,
            latest_at: agg.latest_at,
          }));
        return {
          kind: "dir",
          path: "/projects",
          count: entries.length,
          entries,
        };
      }

      if (parsed.route === "project") {
        const sessions = api.sessions({
          source: opts.source ?? null,
          since: opts.since ?? null,
          until: opts.until ?? null,
          project: parsed.project,
          file: opts.file ?? null,
          limit: safeLimit,
          offset: safeOffset,
          includeObelisk,
        });
        return {
          kind: "dir",
          path: parsed.cleanPath,
          project: parsed.project,
          count: sessions.length,
          entries: sessions.map(formatSessionFileEntry),
        };
      }

      if (parsed.route === "sources") {
        const sessions = fetchAllSessionsForTree();
        const bySource = new Map();
        for (const s of sessions) {
          let agg = bySource.get(s.source);
          if (!agg) {
            agg = { source: s.source, session_count: 0, message_count: 0 };
            bySource.set(s.source, agg);
          }
          agg.session_count += 1;
          agg.message_count += Number(s.message_count || 0);
        }
        const entries = [...bySource.values()]
          .sort((a, b) => a.source.localeCompare(b.source))
          .slice(safeOffset, safeOffset + safeLimit)
          .map((agg) => ({
            name: `${agg.source}/`,
            path: `/sources/${encodeURIComponent(agg.source)}`,
            type: "dir",
            source: agg.source,
            session_count: agg.session_count,
            message_count: agg.message_count,
          }));
        return {
          kind: "dir",
          path: "/sources",
          count: entries.length,
          entries,
        };
      }

      if (parsed.route === "source") {
        const sessions = api.sessions({
          source: parsed.source,
          since: opts.since ?? null,
          until: opts.until ?? null,
          project: opts.project ?? null,
          file: opts.file ?? null,
          limit: safeLimit,
          offset: safeOffset,
          includeObelisk,
        });
        return {
          kind: "dir",
          path: parsed.cleanPath,
          source: parsed.source,
          count: sessions.length,
          entries: sessions.map(formatSessionFileEntry),
        };
      }

      // Direct session file read ("cat")
      const effectiveFromTurn =
        opts.fromTurn !== undefined && opts.fromTurn !== null ? opts.fromTurn : parsed.anchorFromTurn;
      const effectiveToTurn =
        opts.toTurn !== undefined && opts.toTurn !== null ? opts.toTurn : parsed.anchorToTurn;

      const ctx = api.messages(parsed.sessionId, {
        source: opts.source ?? parsed.source ?? null,
        fromTurn: effectiveFromTurn,
        toTurn: effectiveToTurn,
        since: opts.since ?? null,
        until: opts.until ?? null,
        role: opts.role ?? null,
        grep: opts.grep ?? null,
        limit: safeLimit,
        offset: safeOffset,
        includeObelisk,
      });

      if (!ctx) {
        return {
          kind: "not_found",
          path: parsed.cleanPath,
          session_id: parsed.sessionId,
        };
      }

      const firstTurn = ctx.messages.length > 0 ? ctx.messages[0].turn_index : null;
      const lastTurn =
        ctx.messages.length > 0 ? ctx.messages[ctx.messages.length - 1].turn_index : null;
      const canonicalPath = `/dates/${isoDatePrefix(ctx.session.updated_at || ctx.session.created_at)}/${encodeVirtualSource(ctx.session.source)}/${ctx.session.id}.md`;

      return {
        kind: "file",
        path: canonicalPath,
        session: ctx.session,
        range: {
          from_turn: effectiveFromTurn ?? firstTurn,
          to_turn: effectiveToTurn ?? lastTurn,
          returned: ctx.messages.length,
          total_messages: ctx.session.message_count,
        },
        messages: ctx.messages,
        markdown: renderSessionTranscriptMarkdown(ctx, canonicalPath),
      };
    },

    sql(sqlText, params = [], { target = "local" } = {}) {
      if (typeof sqlText !== "string" || !sqlText.trim()) {
        throw new MemoryValidationError("sql query must be a non-empty string");
      }
      let targetDbPath = archiveDbPath;
      if (target === "obelisk") {
        if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
          throw new MemoryError("external Obelisk database is not configured or does not exist");
        }
        targetDbPath = obeliskDbPath;
      } else if (!fs.existsSync(archiveDbPath)) {
        const initDb = openColdDb(archiveDbPath);
        initDb.close();
      }
      return withReadonlyDb(targetDbPath, (roDb) => {
        try {
          return roDb.prepare(sqlText).all(...(Array.isArray(params) ? params : []));
        } catch (err) {
          throw new MemoryError(`read-only SQL query failed: ${err.message}`, { cause: err });
        }
      });
    },
  };

  return api;
}
