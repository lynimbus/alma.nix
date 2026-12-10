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
import { CORE_BLOCKS } from "./hot-store.mjs";
import {
  buildSafeFtsQuery,
  parseStrictTimestamp,
  parseTimeBoundMs,
  segmentForFts,
} from "./utils.mjs";

export const COLD_SCHEMA_VERSION = 1;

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
  retired_at TEXT,
  reason TEXT,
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

export function openColdDb(archiveDbPath) {
  fs.mkdirSync(path.dirname(archiveDbPath), { recursive: true });
  const db = new DatabaseSync(archiveDbPath, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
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
      upsertSessionStmt.run(
        s.id,
        s.source || "alma",
        s.title || "",
        s.project ?? null,
        s.git_branch ?? null,
        s.created_at,
        createdMs,
        s.updated_at || s.created_at,
        updatedMs,
        typeof s.metadata === "string" ? s.metadata : JSON.stringify(s.metadata ?? {}),
      );
      titleBySession.set(s.id, s.title || "");
      sessionsUpserted += 1;
    }

    for (const m of messages) {
      if (msgExistsStmt.get(m.id)) {
        continue;
      }

      if (!titleBySession.has(m.session_id)) {
        const row = sessionTitleStmt.get(m.session_id);
        if (!row) {
          // Ensure parent session exists even if caller only passed messages.
          const createdMs =
            m.created_at_ms ?? parseStrictTimestamp(m.created_at, "created_at").getTime();
          upsertSessionStmt.run(
            m.session_id,
            m.source || "alma",
            m.thread_title || "",
            null,
            null,
            m.created_at,
            createdMs,
            m.created_at,
            createdMs,
            "{}",
          );
          titleBySession.set(m.session_id, m.thread_title || "");
          sessionsUpserted += 1;
        } else {
          titleBySession.set(m.session_id, row.title || "");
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
      const searchText = segmentForFts(m.content);
      const sessionTitle = titleBySession.get(m.session_id) || m.thread_title || "";
      const titleSegmented = segmentForFts(sessionTitle);

      insertMsgStmt.run(
        m.id,
        m.session_id,
        m.parent_uuid ?? null,
        nextTurn,
        m.source || "alma",
        m.role,
        m.content,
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
        m.content,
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
 * and `memories_fts` tables for Obelisk-compatible `memories()` queries.
 */
export function syncHotStateToColdMemories(db, hotState) {
  const insertMem = db.prepare(`
    INSERT INTO memories (
      id, tier, block, key, content, observed_at, observed_at_ms,
      retired_at, reason, source, pinned
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO memories_fts (memory_id, tier, block, key, content, search_text)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.exec("DELETE FROM memories;");
    db.exec("DELETE FROM memories_fts;");

    for (const blockName of CORE_BLOCKS) {
      const hotEntries = hotState.hot[blockName]?.entries ?? [];
      for (const e of hotEntries) {
        const id = `hot:${blockName}:${e.key}`;
        insertMem.run(
          id,
          "hot",
          blockName,
          e.key,
          e.content,
          e.observed_at,
          e.observed_at_ms ?? parseStrictTimestamp(e.observed_at, "observed_at").getTime(),
          null,
          null,
          e.source ?? null,
          e.pinned ? 1 : 0,
        );
        insertFts.run(id, "hot", blockName, e.key, e.content, segmentForFts(`${e.key} ${e.content}`));
      }

      const archEntries = hotState.archive[blockName]?.entries ?? [];
      archEntries.forEach((e, idx) => {
        const id = `archive:${blockName}:${e.key}:${idx}`;
        insertMem.run(
          id,
          "archive",
          blockName,
          e.key,
          e.content,
          e.observed_at,
          parseStrictTimestamp(e.observed_at, "observed_at").getTime(),
          e.retired_at,
          e.reason,
          e.source ?? null,
          0,
        );
        insertFts.run(
          id,
          "archive",
          blockName,
          e.key,
          e.content,
          segmentForFts(`${e.key} ${e.content} ${e.reason || ""}`),
        );
      });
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

/**
 * Retrieve verbatim surrounding turns around a specific message_id or turn_index in a session.
 */
export function getSessionContext(
  db,
  sessionId,
  { messageId = null, turnIndex = null, before = 2, after = 2, limit = 20, offset = 0, includeRaw = false } = {},
) {
  if (!sessionId) {
    throw new MemoryValidationError("sessionId is required");
  }
  const session = db
    .prepare("SELECT id, source, title, created_at, updated_at, message_count FROM sessions WHERE id = ?")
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

  let rows;
  const selectCols = includeRaw
    ? "id, session_id, parent_uuid, turn_index, source, role, content, raw_json, model, created_at, timestamp"
    : "id, session_id, parent_uuid, turn_index, source, role, content, model, created_at, timestamp";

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

  return {
    session: {
      id: session.id,
      source: session.source,
      title: session.title,
      created_at: session.created_at,
      updated_at: session.updated_at,
      message_count: Number(session.message_count),
    },
    anchor_message_id: anchorMsgId,
    anchor_turn_index: anchorTurn,
    messages: rows.map((r) => ({
      message_id: r.id,
      session_id: r.session_id,
      parent_uuid: r.parent_uuid ?? null,
      turn_index: Number(r.turn_index),
      source: r.source,
      role: r.role,
      content: r.content,
      model: r.model ?? null,
      created_at: r.created_at,
      timestamp: r.timestamp,
      is_match: anchorMsgId ? r.id === anchorMsgId : anchorTurn !== null && Number(r.turn_index) === Number(anchorTurn),
      ...(includeRaw ? { raw_json: r.raw_json } : {}),
    })),
  };
}

/**
 * Search the cold lossless FTS5 archive by keyword and/or time range, returning
 * each hit together with `before`/`after` verbatim surrounding turns.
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

  const ftsExpr = buildSafeFtsQuery(query || "", { rawFts });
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

  let matchedRows;
  if (ftsExpr) {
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
      matchedRows = db.prepare(sql).all(ftsExpr, ...params, safeLimit);
    } catch (err) {
      throw new MemoryValidationError(`invalid FTS5 query ${JSON.stringify(query)}: ${err.message}`, {
        cause: err,
      });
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
        NULL AS rank
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      ${whereSql}
      ORDER BY m.created_at_ms DESC, m.turn_index DESC
      LIMIT ?
    `;
    matchedRows = db.prepare(sql).all(...params, safeLimit);
  }

  const contextStmt = db.prepare(`
    SELECT id, turn_index, role, content, model, created_at
    FROM messages
    WHERE session_id = ? AND turn_index >= ? AND turn_index <= ?
    ORDER BY turn_index ASC
  `);

  return matchedRows.map((row) => {
    const minTurn = Math.max(0, Number(row.turn_index) - safeBefore);
    const maxTurn = Number(row.turn_index) + safeAfter;
    const ctxRows = contextStmt.all(row.session_id, minTurn, maxTurn);
    return {
      source: row.source,
      session_id: row.session_id,
      session_title: row.session_title,
      match: {
        message_id: row.message_id,
        turn_index: Number(row.turn_index),
        role: row.role,
        created_at: row.created_at,
        content: row.content,
        model: row.model ?? null,
        rank: row.rank === null ? null : Number(row.rank),
      },
      context: ctxRows.map((c) => ({
        message_id: c.id,
        turn_index: Number(c.turn_index),
        role: c.role,
        created_at: c.created_at,
        content: c.content,
        model: c.model ?? null,
        is_match: c.id === row.message_id,
      })),
    };
  });
}

export function listColdSessions(
  db,
  { source = null, since = null, until = null, query = null, limit = 20, offset = 0 } = {},
) {
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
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
  if (query && query.trim()) {
    where.push("title LIKE ?");
    params.push(`%${query.trim()}%`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  return db
    .prepare(
      `SELECT id, source, title, project, git_branch, created_at, updated_at, message_count
       FROM sessions
       ${whereSql}
       ORDER BY updated_at_ms DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, Math.max(1, Number(limit) || 20), Math.max(0, Number(offset) || 0))
    .map((r) => ({
      id: r.id,
      source: r.source,
      title: r.title,
      project: r.project ?? null,
      git_branch: r.git_branch ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
      message_count: Number(r.message_count),
    }));
}

export function queryColdMemories(db, { tier = null, block = null, query = null, limit = 50 } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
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

  const ftsExpr = buildSafeFtsQuery(query || "");
  if (ftsExpr) {
    const extraWhere = where.length > 0 ? `AND ${where.join(" AND ")}` : "";
    return db
      .prepare(
        `SELECT m.id, m.tier, m.block, m.key, m.content, m.observed_at, m.retired_at, m.reason, m.source, m.pinned
         FROM memories_fts
         JOIN memories m ON m.id = memories_fts.memory_id
         WHERE memories_fts MATCH ?
         ${extraWhere}
         ORDER BY bm25(memories_fts) ASC, m.observed_at_ms DESC
         LIMIT ?`,
      )
      .all(ftsExpr, ...params, safeLimit);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  return db
    .prepare(
      `SELECT m.id, m.tier, m.block, m.key, m.content, m.observed_at, m.retired_at, m.reason, m.source, m.pinned
       FROM memories m
       ${whereSql}
       ORDER BY m.observed_at_ms DESC
       LIMIT ?`,
    )
    .all(...params, safeLimit);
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

  return {
    tables,
    sessionCols,
    msgCols,
    ftsCols,
    msgIdCol: msgCols.has("id") ? "id" : msgCols.has("uuid") ? "uuid" : "rowid",
    msgSessionCol: msgCols.has("session_id") ? "session_id" : "thread_id",
    msgTextCol: msgCols.has("content") ? "content" : msgCols.has("text") ? "text" : null,
    msgTsCol: msgCols.has("created_at") ? "created_at" : msgCols.has("timestamp") ? "timestamp" : null,
    msgRoleCol: msgCols.has("role") ? "role" : null,
    sessionTitleCol: sessionCols.has("title") ? "title" : null,
    sessionSourceCol: sessionCols.has("source") ? "source" : null,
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

export function searchExternalObeliskDb(
  obeliskDbPath,
  { query = "", since = null, until = null, sessionId = null, role = null, before = 2, after = 2, limit = 10 } = {},
) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
    return [];
  }

  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
  const safeBefore = Math.max(0, Number(before) || 0);
  const safeAfter = Math.max(0, Number(after) || 0);

  return withReadonlyDb(obeliskDbPath, (db) => {
    const schema = inspectExternalObeliskSchema(db);
    if (!schema || !schema.msgTextCol) {
      return [];
    }

    const titleExpr = schema.sessionTitleCol ? `COALESCE(s.${schema.sessionTitleCol}, '')` : "''";
    const sourceExpr = schema.sessionSourceCol
      ? `COALESCE(s.${schema.sessionSourceCol}, 'obelisk')`
      : "'obelisk'";
    const roleExpr = schema.msgRoleCol ? `COALESCE(m.${schema.msgRoleCol}, 'unknown')` : "'unknown'";
    const tsExpr = schema.msgTsCol ? `m.${schema.msgTsCol}` : "''";

    const where = [];
    const params = [];
    if (sessionId) {
      where.push(`m.${schema.msgSessionCol} = ?`);
      params.push(sessionId);
    }
    if (role && schema.msgRoleCol) {
      where.push(`m.${schema.msgRoleCol} = ?`);
      params.push(role);
    }

    const trimmedQuery = (query || "").trim();
    let candidateRows = [];
    const canUseFts =
      trimmedQuery &&
      schema.tables.has("messages_fts") &&
      (schema.ftsCols.has("content") || schema.ftsCols.has("text"));

    if (canUseFts) {
      // Try Obelisk FTS5 match via rowid or message_id join, falling back to LIKE for short CJK terms.
      const escapedTerms = trimmedQuery
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => `"${t.replaceAll('"', '""')}"`)
        .join(" AND ");
      const joinSql = schema.ftsCols.has("message_id")
        ? `JOIN messages m ON m.${schema.msgIdCol} = messages_fts.message_id`
        : `JOIN messages m ON m.rowid = messages_fts.rowid`;
      const extraWhere = where.length > 0 ? `AND ${where.join(" AND ")}` : "";
      try {
        candidateRows = db
          .prepare(
            `SELECT
               m.rowid AS _rowid,
               m.${schema.msgIdCol} AS message_id,
               m.${schema.msgSessionCol} AS session_id,
               ${roleExpr} AS role,
               m.${schema.msgTextCol} AS content,
               ${tsExpr} AS created_at,
               ${titleExpr} AS session_title,
               ${sourceExpr} AS source
             FROM messages_fts
             ${joinSql}
             LEFT JOIN sessions s ON s.id = m.${schema.msgSessionCol}
             WHERE messages_fts MATCH ?
             ${extraWhere}
             LIMIT ?`,
          )
          .all(escapedTerms, ...params, safeLimit * 4);
      } catch {
        candidateRows = [];
      }
    }

    if (candidateRows.length === 0) {
      const likeWhere = [...where];
      const likeParams = [...params];
      if (trimmedQuery) {
        for (const token of trimmedQuery.split(/\s+/).filter(Boolean)) {
          likeWhere.push(`m.${schema.msgTextCol} LIKE ?`);
          likeParams.push(`%${token}%`);
        }
      }
      const whereSql = likeWhere.length > 0 ? `WHERE ${likeWhere.join(" AND ")}` : "";
      candidateRows = db
        .prepare(
          `SELECT
             m.rowid AS _rowid,
             m.${schema.msgIdCol} AS message_id,
             m.${schema.msgSessionCol} AS session_id,
             ${roleExpr} AS role,
             m.${schema.msgTextCol} AS content,
             ${tsExpr} AS created_at,
             ${titleExpr} AS session_title,
             ${sourceExpr} AS source
           FROM messages m
           LEFT JOIN sessions s ON s.id = m.${schema.msgSessionCol}
           ${whereSql}
           ORDER BY m.rowid DESC
           LIMIT ?`,
        )
        .all(...likeParams, safeLimit * 4);
    }

    const filtered = candidateRows
      .filter((row) => {
        if (sinceMs === null && untilMs === null) return true;
        const tsMs = toTimestampMsSafe(row.created_at);
        if (tsMs === null) return false;
        if (sinceMs !== null && tsMs < sinceMs) return false;
        if (untilMs !== null && tsMs > untilMs) return false;
        return true;
      })
      .slice(0, safeLimit);

    const sessionMsgsStmt = db.prepare(
      `SELECT
         m.rowid AS _rowid,
         m.${schema.msgIdCol} AS message_id,
         ${roleExpr} AS role,
         m.${schema.msgTextCol} AS content,
         ${tsExpr} AS created_at
       FROM messages m
       WHERE m.${schema.msgSessionCol} = ?
       ORDER BY m.rowid ASC`,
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
        match: {
          message_id: String(row.message_id),
          turn_index: matchPos >= 0 ? matchPos : 0,
          role: row.role,
          created_at: String(row.created_at ?? ""),
          content: row.content,
          model: null,
          rank: null,
        },
        context: windowRows.map((c, i) => ({
          message_id: String(c.message_id),
          turn_index: start + i,
          role: c.role,
          created_at: String(c.created_at ?? ""),
          content: c.content,
          model: null,
          is_match: String(c.message_id) === String(row.message_id),
        })),
      };
    });
  });
}

export function listExternalObeliskSessions(
  obeliskDbPath,
  { since = null, until = null, query = null, limit = 20 } = {},
) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) {
    return [];
  }
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));

  return withReadonlyDb(obeliskDbPath, (db) => {
    const schema = inspectExternalObeliskSchema(db);
    if (!schema) return [];

    const titleExpr = schema.sessionTitleCol ? `COALESCE(s.${schema.sessionTitleCol}, '')` : "''";
    const sourceExpr = schema.sessionSourceCol
      ? `COALESCE(s.${schema.sessionSourceCol}, 'obelisk')`
      : "'obelisk'";
    const createdExpr = schema.sessionCreatedCol ? `s.${schema.sessionCreatedCol}` : "''";
    const updatedExpr = schema.sessionUpdatedCol ? `s.${schema.sessionUpdatedCol}` : createdExpr;

    const where = [];
    const params = [];
    if (query && query.trim() && schema.sessionTitleCol) {
      where.push(`s.${schema.sessionTitleCol} LIKE ?`);
      params.push(`%${query.trim()}%`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT
           s.id AS id,
           ${sourceExpr} AS source,
           ${titleExpr} AS title,
           ${createdExpr} AS created_at,
           ${updatedExpr} AS updated_at,
           (SELECT COUNT(*) FROM messages m WHERE m.${schema.msgSessionCol} = s.id) AS message_count
         FROM sessions s
         ${whereSql}
         ORDER BY s.rowid DESC
         LIMIT ?`,
      )
      .all(...params, safeLimit * 3);

    return rows
      .filter((r) => {
        if (sinceMs === null && untilMs === null) return true;
        const tsMs = toTimestampMsSafe(r.updated_at || r.created_at);
        if (tsMs === null) return false;
        if (sinceMs !== null && tsMs < sinceMs) return false;
        if (untilMs !== null && tsMs > untilMs) return false;
        return true;
      })
      .slice(0, safeLimit)
      .map((r) => ({
        id: String(r.id),
        source: `obelisk:${r.source}`,
        title: r.title,
        project: null,
        git_branch: null,
        created_at: String(r.created_at ?? ""),
        updated_at: String(r.updated_at ?? ""),
        message_count: Number(r.message_count ?? 0),
      }));
  });
}

/**
 * Create an Obelisk-compatible query API object over the cold archive DB
 * (plus optional read-only external Obelisk SQLite federation).
 */
export function createObeliskQueryApi(archiveDbPath, { obeliskDbPath = null } = {}) {
  const ensureDb = () => openColdDb(archiveDbPath);

  return {
    overview({ includeObelisk = false } = {}) {
      const local = withColdDb(archiveDbPath, (db) => getColdArchiveStats(db));
      let externalObelisk = null;
      if (includeObelisk && obeliskDbPath && fs.existsSync(obeliskDbPath)) {
        externalObelisk = withReadonlyDb(obeliskDbPath, (odb) => {
          const schema = inspectExternalObeliskSchema(odb);
          if (!schema) return null;
          const sCount = Number(odb.prepare("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? 0);
          const mCount = Number(odb.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);
          return { path: obeliskDbPath, sessionCount: sCount, messageCount: mCount };
        });
      }
      return {
        archiveDbPath,
        ...local,
        externalObelisk,
      };
    },

    sessions(opts = {}) {
      const db = ensureDb();
      let results;
      try {
        results = listColdSessions(db, opts);
      } finally {
        db.close();
      }
      if (opts.includeObelisk && obeliskDbPath && fs.existsSync(obeliskDbPath)) {
        const ext = listExternalObeliskSessions(obeliskDbPath, opts);
        results = [...results, ...ext].slice(0, Math.max(1, Number(opts.limit) || 20));
      }
      return results;
    },

    search(query, opts = {}) {
      const db = ensureDb();
      let results;
      try {
        results = searchColdArchive(db, { ...opts, query });
      } finally {
        db.close();
      }
      if (opts.includeObelisk && obeliskDbPath && fs.existsSync(obeliskDbPath)) {
        const ext = searchExternalObeliskDb(obeliskDbPath, { ...opts, query });
        results = [...results, ...ext].slice(0, Math.max(1, Number(opts.limit) || 10));
      }
      return results;
    },

    messages(sessionId, opts = {}) {
      const db = ensureDb();
      try {
        return getSessionContext(db, sessionId, opts);
      } finally {
        db.close();
      }
    },

    memories(opts = {}) {
      const db = ensureDb();
      try {
        return queryColdMemories(db, opts);
      } finally {
        db.close();
      }
    },

    sql(sqlText, params = []) {
      if (typeof sqlText !== "string" || !sqlText.trim()) {
        throw new MemoryValidationError("sql query must be a non-empty string");
      }
      if (!fs.existsSync(archiveDbPath)) {
        const initDb = openColdDb(archiveDbPath);
        initDb.close();
      }
      return withReadonlyDb(archiveDbPath, (roDb) => {
        try {
          return roDb.prepare(sqlText).all(...(Array.isArray(params) ? params : []));
        } catch (err) {
          throw new MemoryError(`read-only SQL query failed: ${err.message}`, { cause: err });
        }
      });
    },
  };
}
