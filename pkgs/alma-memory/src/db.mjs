/**
 * Read-only SQLite access to Alma's chat_threads.db (and external SQLite DBs)
 * with WAL-safe snapshot fallback and lossless message extraction.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { MemoryError } from "./errors.mjs";
import { findExecutableOnPath, parseStrictTimestamp, stripSystemWrappers } from "./utils.mjs";

/**
 * Open a SQLite database strictly read-only (`PRAGMA query_only = ON`).
 * Falls back to an isolated temporary snapshot copy when the source directory
 * is read-only or WAL recovery requires write access.
 */
export function withReadonlyDb(dbPath, fn) {
  if (!fs.existsSync(dbPath)) {
    throw new MemoryError(`database not found: ${dbPath}`);
  }
  const resolved = fs.realpathSync(dbPath);

  let directDb = null;
  let directReady = false;
  try {
    directDb = new DatabaseSync(resolved, { readOnly: true, timeout: 5000 });
    directDb.exec("PRAGMA query_only = ON;");
    directDb.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    directReady = true;
  } catch {
    if (directDb) {
      try {
        directDb.close();
      } catch {
        // Ignore close errors.
      }
      directDb = null;
    }
  }

  if (directReady && directDb) {
    try {
      return fn(directDb);
    } finally {
      directDb.close();
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alma-memory-ro-"));
  const tmpDb = path.join(tmpDir, path.basename(resolved));
  let snapDb = null;
  try {
    let backedUp = false;
    const sqliteBin = findExecutableOnPath("sqlite3");
    if (sqliteBin) {
      try {
        execFileSync(
          sqliteBin,
          ["-readonly", resolved, ".timeout 5000", `.backup '${tmpDb.replaceAll("'", "''")}'`],
          { stdio: "ignore" },
        );
        backedUp = fs.existsSync(tmpDb);
      } catch {
        backedUp = false;
      }
    }
    if (!backedUp) {
      fs.copyFileSync(resolved, tmpDb);
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${resolved}${suffix}`;
        if (fs.existsSync(sidecar)) {
          fs.copyFileSync(sidecar, `${tmpDb}${suffix}`);
        }
      }
    }
    snapDb = new DatabaseSync(tmpDb, { readOnly: true, timeout: 5000 });
    snapDb.exec("PRAGMA query_only = ON;");
    return fn(snapDb);
  } finally {
    if (snapDb) {
      try {
        snapDb.close();
      } catch {
        // Ignore close errors.
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function inspectAlmaSchema(db) {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
  if (!tables.has("chat_threads") || !tables.has("chat_messages")) {
    throw new MemoryError("chat_threads.db is missing chat_threads or chat_messages table");
  }
  const threadCols = new Set(
    db.prepare("PRAGMA table_info(chat_threads)").all().map((r) => r.name),
  );
  const msgCols = new Set(db.prepare("PRAGMA table_info(chat_messages)").all().map((r) => r.name));
  for (const required of ["id", "thread_id", "message", "created_at"]) {
    if (!msgCols.has(required)) {
      throw new MemoryError(`chat_messages missing required column: ${required}`);
    }
  }
  return { threadCols, msgCols };
}

export function cleanMessageText(rawText) {
  return stripSystemWrappers(rawText);
}

/**
 * Losslessly extract role and full untruncated visible text from an Alma message JSON blob.
 */
export function extractRawMessage(rawMessage) {
  let parsed;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return { role: null, text: "", model: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { role: null, text: "", model: null };
  }

  const role = parsed.role;
  if (role !== "user" && role !== "assistant") {
    return { role: null, text: "", model: null };
  }

  const fragments = [];
  if (Array.isArray(parsed.parts)) {
    for (const part of parsed.parts) {
      if (
        part &&
        typeof part === "object" &&
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.trim()
      ) {
        fragments.push(part.text);
      }
    }
  } else if (typeof parsed.content === "string") {
    fragments.push(parsed.content);
  } else if (Array.isArray(parsed.content)) {
    for (const item of parsed.content) {
      if (
        item &&
        typeof item === "object" &&
        (item.type === "text" || item.type === "input_text" || item.type === "output_text") &&
        typeof item.text === "string" &&
        item.text.trim()
      ) {
        fragments.push(item.text);
      }
    }
  }

  const model = typeof parsed.model === "string" ? parsed.model : null;
  return { role, text: cleanMessageText(fragments.join("\n")), model };
}

function extractProjectAndBranchFromMeta(rawMeta, colProject, colBranch) {
  let project =
    typeof colProject === "string" && colProject.trim() ? colProject.trim() : null;
  let gitBranch =
    typeof colBranch === "string" && colBranch.trim() ? colBranch.trim() : null;

  if ((!project || !gitBranch) && typeof rawMeta === "string" && rawMeta.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawMeta);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (!project) {
          const candidate =
            parsed.project ??
            parsed.cwd ??
            parsed.workspacePath ??
            parsed.workspace ??
            parsed.workingDirectory ??
            null;
          if (typeof candidate === "string" && candidate.trim()) {
            project = candidate.trim();
          }
        }
        if (!gitBranch) {
          const branchCandidate =
            parsed.git_branch ?? parsed.gitBranch ?? parsed.branch ?? null;
          if (typeof branchCandidate === "string" && branchCandidate.trim()) {
            gitBranch = branchCandidate.trim();
          }
        }
      }
    } catch {
      // Ignore malformed metadata JSON.
    }
  }

  return { project, gitBranch };
}

/**
 * Fetch incremental messages losslessly (no text truncation!) from Alma's chat_threads.db.
 * Stops advancing the cursor before any still-streaming (`is_generating = 1`) thread,
 * and skips incognito threads (`is_incognito = 1`).
 */
export function fetchAlmaMessagesLossless(
  db,
  cursor = null,
  { initialLookbackDays = 0, nowUtc = new Date() } = {},
) {
  const { threadCols, msgCols } = inspectAlmaSchema(db);
  const titleExpr = threadCols.has("title") ? "COALESCE(t.title, '')" : "''";
  const threadModelExpr = threadCols.has("model") ? "t.model" : "NULL";
  const threadProjectExpr = threadCols.has("project")
    ? "t.project"
    : threadCols.has("cwd")
      ? "t.cwd"
      : threadCols.has("workspace_path")
        ? "t.workspace_path"
        : "NULL";
  const threadBranchExpr = threadCols.has("git_branch") ? "t.git_branch" : "NULL";
  const threadCreatedExpr = threadCols.has("created_at") ? "t.created_at" : "m.created_at";
  const threadUpdatedExpr = threadCols.has("updated_at") ? "t.updated_at" : "m.created_at";
  const threadMetaExpr = threadCols.has("metadata") ? "COALESCE(t.metadata, '{}')" : "'{}'";
  const incognitoExpr = threadCols.has("is_incognito") ? "COALESCE(t.is_incognito, 0)" : "0";
  const generatingExpr = threadCols.has("is_generating") ? "COALESCE(t.is_generating, 0)" : "0";
  const tsExpr = msgCols.has("timestamp") ? "COALESCE(m.timestamp, m.created_at)" : "m.created_at";
  const parentExpr = msgCols.has("parent_id") ? "m.parent_id" : "NULL";
  const msgMetaExpr = msgCols.has("metadata") ? "COALESCE(m.metadata, '{}')" : "'{}'";

  const whereClauses = [];
  const params = [];
  if (cursor) {
    whereClauses.push("(m.created_at > ? OR (m.created_at = ? AND m.id > ?))");
    params.push(cursor.created_at, cursor.created_at, cursor.message_id);
  } else if (initialLookbackDays > 0) {
    const cutoffDt = new Date(nowUtc.getTime() - initialLookbackDays * 86_400_000);
    whereClauses.push("m.created_at >= ?");
    params.push(cutoffDt.toISOString());
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const sql = `
    SELECT
      m.id AS message_id,
      m.thread_id AS thread_id,
      ${parentExpr} AS parent_id,
      m.message AS message_json,
      m.created_at AS created_at,
      ${tsExpr} AS msg_timestamp,
      ${msgMetaExpr} AS message_metadata,
      ${titleExpr} AS thread_title,
      ${threadModelExpr} AS thread_model,
      ${threadProjectExpr} AS thread_project,
      ${threadBranchExpr} AS thread_git_branch,
      ${threadCreatedExpr} AS thread_created_at,
      ${threadUpdatedExpr} AS thread_updated_at,
      ${threadMetaExpr} AS thread_metadata,
      ${incognitoExpr} AS is_incognito,
      ${generatingExpr} AS is_generating
    FROM chat_messages m
    JOIN chat_threads t ON m.thread_id = t.id
    ${whereSql}
    ORDER BY m.created_at ASC, m.id ASC
  `;

  const rows = db.prepare(sql).all(...params);
  const messages = [];
  const sessions = new Map();
  let newCursor = null;

  for (const row of rows) {
    if (Number(row.is_generating) === 1) {
      // Stop before any actively streaming thread so no message is missed.
      break;
    }

    newCursor = { created_at: row.created_at, message_id: row.message_id };
    if (Number(row.is_incognito) === 1) {
      continue;
    }

    const { role, text, model } = extractRawMessage(row.message_json);
    if (!role || !text) {
      continue;
    }

    const msgDt = parseStrictTimestamp(row.msg_timestamp, "msg_timestamp");
    const threadCreatedDt = parseStrictTimestamp(
      row.thread_created_at || row.created_at,
      "thread_created_at",
    );
    const threadUpdatedDt = parseStrictTimestamp(
      row.thread_updated_at || row.created_at,
      "thread_updated_at",
    );

    const { project: threadProject, gitBranch: threadBranch } = extractProjectAndBranchFromMeta(
      row.thread_metadata,
      row.thread_project,
      row.thread_git_branch,
    );

    if (!sessions.has(row.thread_id)) {
      sessions.set(row.thread_id, {
        id: row.thread_id,
        source: "alma",
        title: row.thread_title || "",
        project: threadProject,
        git_branch: threadBranch,
        created_at: row.thread_created_at || row.created_at,
        created_at_ms: threadCreatedDt.getTime(),
        updated_at: row.thread_updated_at || row.created_at,
        updated_at_ms: threadUpdatedDt.getTime(),
        metadata: row.thread_metadata || "{}",
      });
    } else {
      const existing = sessions.get(row.thread_id);
      if (threadUpdatedDt.getTime() > existing.updated_at_ms) {
        existing.updated_at = row.thread_updated_at || row.created_at;
        existing.updated_at_ms = threadUpdatedDt.getTime();
      }
      if (row.thread_title) {
        existing.title = row.thread_title;
      }
      if (threadProject && !existing.project) {
        existing.project = threadProject;
      }
      if (threadBranch && !existing.git_branch) {
        existing.git_branch = threadBranch;
      }
    }

    messages.push({
      id: row.message_id,
      session_id: row.thread_id,
      parent_uuid: row.parent_id ?? null,
      source: "alma",
      role,
      content: text,
      raw_json: row.message_json,
      model: model ?? row.thread_model ?? null,
      created_at: row.created_at,
      created_at_ms: msgDt.getTime(),
      timestamp: row.msg_timestamp,
      thread_title: row.thread_title || "",
      metadata: row.message_metadata || "{}",
    });
  }

  return {
    sessions: [...sessions.values()],
    messages,
    newCursor,
  };
}
