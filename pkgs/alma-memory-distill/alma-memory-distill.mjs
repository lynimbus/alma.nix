#!/usr/bin/env node
/**
 * Incremental, read-only memory distiller for Alma chat_threads.db -> MEMORY.md.
 * Implemented in pure Node 24 ESM using built-in node:sqlite, fetch, and node:fs.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_API_URL = "http://127.0.0.1:3425/v1/chat/completions";
export const DEFAULT_MODEL = "group/all-fast-pool";
export const ROLLING_SECTION_TITLE = "## 近 7 天动态摘要";
export const PROFILE_FALLBACK_SECTION = "## 补充长期画像";

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SYSTEM_BLOCK_PATTERNS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<user_rules>[\s\S]*?<\/user_rules>/gi,
  /<skills>[\s\S]*?<\/skills>/gi,
  /<alma-context>[\s\S]*?<\/alma-context>/gi,
  /^TRAVEL SUGGESTION:.*$/gm,
];
const BOILERPLATE_PREFIXES = [
  "Read HEARTBEAT.md if it exists",
  "Check in on the user the way a close friend",
];
const EXACT_NOISE_TEXTS = new Set(["", "HEARTBEAT_OK", "NO_REPLY", "(no output)"]);

export const SYSTEM_PROMPT = `你是一个严谨的长期记忆提炼器。你会收到用户的增量聊天记录（已过滤系统提示词与工具原始输出）。
请提炼事实信息，并严格返回一个合法 JSON 对象（不要输出 Markdown 代码块之外的任何解释文字），格式如下：
{
  "daily_summaries": {
    "YYYY-MM-DD": ["事实要点1", "事实要点2"]
  },
  "long_term_profile_updates": null,
  "daily_log_bullets": {
    "YYYY-MM-DD": ["当日干流水账1", "当日干流水账2"]
  }
}

要求：
1. 语言使用简洁中文，严格基于对话中明确出现的事实，严禁编造或脑补。
2. 输出必须是严格合法的 RFC 8259 JSON：字符串内部若需引用请优先使用中文「」，严禁出现未转义的英文双引号 \`"\` 或控制字符。
3. daily_summaries：按输入中标注的本地日期（YYYY-MM-DD）归类，每天 1~5 条高信息密度事实要点（例如完成的项目、架构决策、重要排障结论、明确的新偏好/新计划）。忽略无意义的寒暄、测试或空转对话；如果没有值得记录的内容，返回 \`{}\`。
4. long_term_profile_updates：仅当出现高置信度、长期有效的核心用户画像变化（如主力技术栈迁移、核心工作流变更、稳定偏好或长期生活状况变化）时返回列表，每项为 \`{"section": "对应现有二级标题或主题", "fact": "简洁事实"}\`；一次性工具操作、临时调试或普通浏览不要写入，无高置信度长期变化时必须返回 \`null\`。
5. daily_log_bullets：可选的当日干流水账要点（每天三五条纯事实），严禁文艺抒情腔、心理独白、感叹套话或「所震撼」「所沉思」等模板大词；若无明显事项可返回 \`{}\` 或 \`null\`。`;

export class DistillError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "DistillError";
  }
}

export class DistillValidationError extends DistillError {
  constructor(message, options) {
    super(message, options);
    this.name = "DistillValidationError";
  }
}

export function expandUserPath(rawPath) {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function resolveAlmaDir(override = null) {
  if (override) {
    return path.resolve(expandUserPath(override));
  }
  if (process.env.ALMA_DIR) {
    return path.resolve(expandUserPath(process.env.ALMA_DIR));
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME
    ? path.resolve(expandUserPath(process.env.XDG_CONFIG_HOME))
    : path.join(os.homedir(), ".config");
  const candidate = path.join(xdgConfig, "alma");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  if (process.platform === "darwin") {
    const macCandidate = path.join(os.homedir(), "Library", "Application Support", "alma");
    if (fs.existsSync(macCandidate)) {
      return macCandidate;
    }
  }
  return candidate;
}

export function resolveStateDir(override = null) {
  if (override) {
    return path.resolve(expandUserPath(override));
  }
  if (process.env.ALMA_MEMORY_DISTILL_STATE_DIR) {
    return path.resolve(expandUserPath(process.env.ALMA_MEMORY_DISTILL_STATE_DIR));
  }
  const xdgState = process.env.XDG_STATE_HOME
    ? path.resolve(expandUserPath(process.env.XDG_STATE_HOME))
    : path.join(os.homedir(), ".local", "state");
  return path.join(xdgState, "alma-memory-distill");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function parseIsoTimestamp(ts) {
  const dt = new Date(ts.trim());
  if (Number.isNaN(dt.getTime())) {
    throw new DistillError(`invalid ISO timestamp: ${ts}`);
  }
  return dt;
}

export function formatUtcIso(dt) {
  return dt.toISOString();
}

export function formatLocalDate(dt, tzOffsetMinutes = null) {
  if (tzOffsetMinutes !== null && tzOffsetMinutes !== undefined) {
    const shifted = new Date(dt.getTime() + tzOffsetMinutes * 60_000);
    return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  }
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

export function formatLocalHhmm(dt, tzOffsetMinutes = null) {
  if (tzOffsetMinutes !== null && tzOffsetMinutes !== undefined) {
    const shifted = new Date(dt.getTime() + tzOffsetMinutes * 60_000);
    return `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`;
  }
  return `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
}

export function formatLocalIsoOffset(dt = new Date()) {
  const offsetMin = -dt.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = pad2(Math.floor(abs / 60));
  const mm = pad2(abs % 60);
  return (
    `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}` +
    `T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}${sign}${hh}:${mm}`
  );
}

export function parseDayUtcMs(dayStr) {
  if (!DATE_KEY_RE.test(dayStr)) {
    return null;
  }
  const [y, m, d] = dayStr.split("-").map((v) => Number.parseInt(v, 10));
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  return ms;
}

export function atomicWriteText(targetPath, content, { renameSync = fs.renameSync } = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o644);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function snapshotFile(targetPath, snapshotsDir, { keep = 20, now = null } = {}) {
  if (!fs.existsSync(targetPath)) {
    return null;
  }
  fs.mkdirSync(snapshotsDir, { recursive: true });
  const d = now ?? new Date();
  const stamp =
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}-` +
    `${String(d.getMilliseconds()).padStart(3, "0")}`;
  const baseName = path.basename(targetPath);
  const snapPath = path.join(snapshotsDir, `${baseName}.${stamp}.bak`);
  atomicWriteText(snapPath, fs.readFileSync(targetPath, "utf8"));

  const prefix = `${baseName}.`;
  const existing = fs
    .readdirSync(snapshotsDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
    .sort();
  if (keep > 0 && existing.length > keep) {
    for (const oldName of existing.slice(0, existing.length - keep)) {
      fs.rmSync(path.join(snapshotsDir, oldName), { force: true });
    }
  }
  return snapPath;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

export function withLock(lockPath, fn, { enabled = true } = {}) {
  if (!enabled) {
    return fn();
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const acquire = () => {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeSync(fd, `${process.pid}\n`);
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    acquire();
  } catch (err) {
    if (err && err.code === "EEXIST") {
      try {
        const rawPid = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
        if (!isProcessAlive(rawPid)) {
          fs.rmSync(lockPath, { force: true });
          acquire();
        } else {
          throw new DistillError("another alma-memory-distill instance is already running");
        }
      } catch (innerErr) {
        if (innerErr instanceof DistillError) {
          throw innerErr;
        }
        throw new DistillError("another alma-memory-distill instance is already running", {
          cause: innerErr,
        });
      }
    } else {
      throw err;
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

function findExecutableOnPath(binName) {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

export function withReadonlyDb(dbPath, fn) {
  if (!fs.existsSync(dbPath)) {
    throw new DistillError(`database not found: ${dbPath}`);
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alma-distill-ro-"));
  const tmpDb = path.join(tmpDir, "chat_threads.db");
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

export function inspectSchema(db) {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
  if (!tables.has("chat_threads") || !tables.has("chat_messages")) {
    throw new DistillError("chat_threads.db is missing chat_threads or chat_messages table");
  }
  const threadCols = new Set(db.prepare("PRAGMA table_info(chat_threads)").all().map((r) => r.name));
  const msgCols = new Set(db.prepare("PRAGMA table_info(chat_messages)").all().map((r) => r.name));
  for (const required of ["id", "thread_id", "message", "created_at"]) {
    if (!msgCols.has(required)) {
      throw new DistillError(`chat_messages missing required column: ${required}`);
    }
  }
  return { threadCols, msgCols };
}

export function loadCursor(statePath) {
  if (!fs.existsSync(statePath)) {
    return null;
  }
  const data = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (typeof data?.last_created_at === "string" && data.last_created_at) {
    return {
      created_at: data.last_created_at,
      message_id: String(data.last_message_id ?? ""),
    };
  }
  return null;
}

export function saveState(statePath, cursor, distilledCount, now = null) {
  const payload = {
    version: 1,
    last_created_at: cursor.created_at,
    last_message_id: cursor.message_id,
    last_run_at: formatLocalIsoOffset(now ?? new Date()),
    last_distilled_count: distilledCount,
  };
  atomicWriteText(statePath, `${JSON.stringify(payload, null, 2)}\n`);
}

export function cleanMessageText(rawText) {
  let text = rawText.trim();
  if (!text) {
    return "";
  }
  for (const prefix of BOILERPLATE_PREFIXES) {
    if (text.startsWith(prefix)) {
      return "";
    }
  }
  for (const pattern of SYSTEM_BLOCK_PATTERNS) {
    text = text.replace(pattern, "");
  }
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  if (EXACT_NOISE_TEXTS.has(text)) {
    return "";
  }
  return text;
}

export function extractMessageRoleAndText(rawMessage) {
  let parsed;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return { role: null, text: "" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { role: null, text: "" };
  }

  const role = parsed.role;
  if (role !== "user" && role !== "assistant") {
    return { role: null, text: "" };
  }

  const fragments = [];
  if (Array.isArray(parsed.parts)) {
    for (const part of parsed.parts) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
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

  return { role, text: cleanMessageText(fragments.join("\n")) };
}

export function truncateText(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  const headLen = Math.max(1, maxChars - 24);
  return `${text.slice(0, headLen).trimEnd()}\n... [truncated]`;
}

export function fetchIncrementalMessages(
  db,
  cursor,
  { initialLookbackDays = 7, maxMsgChars = 1200, nowUtc = new Date(), tzOffsetMinutes = null } = {},
) {
  const { threadCols, msgCols } = inspectSchema(db);
  const titleExpr = threadCols.has("title") ? "COALESCE(t.title, '')" : "''";
  const incognitoExpr = threadCols.has("is_incognito") ? "COALESCE(t.is_incognito, 0)" : "0";
  const generatingExpr = threadCols.has("is_generating") ? "COALESCE(t.is_generating, 0)" : "0";
  const tsExpr = msgCols.has("timestamp") ? "COALESCE(m.timestamp, m.created_at)" : "m.created_at";

  const whereClauses = [];
  const params = [];
  if (cursor) {
    whereClauses.push("(m.created_at > ? OR (m.created_at = ? AND m.id > ?))");
    params.push(cursor.created_at, cursor.created_at, cursor.message_id);
  } else if (initialLookbackDays > 0) {
    const cutoffDt = new Date(nowUtc.getTime() - initialLookbackDays * 86_400_000);
    whereClauses.push("m.created_at >= ?");
    params.push(formatUtcIso(cutoffDt));
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const sql = `
    SELECT
      m.id AS message_id,
      m.thread_id AS thread_id,
      m.message AS message_json,
      m.created_at AS created_at,
      ${tsExpr} AS msg_timestamp,
      ${titleExpr} AS thread_title,
      ${incognitoExpr} AS is_incognito,
      ${generatingExpr} AS is_generating
    FROM chat_messages m
    JOIN chat_threads t ON m.thread_id = t.id
    ${whereSql}
    ORDER BY m.created_at ASC, m.id ASC
  `;

  const rows = db.prepare(sql).all(...params);
  const messages = [];
  let newCursor = null;

  for (const row of rows) {
    if (Number(row.is_generating) === 1) {
      // Stop advancing cursor before any still-streaming thread so nothing is skipped.
      break;
    }

    newCursor = { created_at: row.created_at, message_id: row.message_id };
    if (Number(row.is_incognito) === 1) {
      continue;
    }

    const { role, text: cleaned } = extractMessageRoleAndText(row.message_json);
    if (!role || !cleaned) {
      continue;
    }

    const dt = parseIsoTimestamp(row.msg_timestamp);
    messages.push({
      message_id: row.message_id,
      thread_id: row.thread_id,
      thread_title: row.thread_title,
      role,
      created_at: row.created_at,
      local_date: formatLocalDate(dt, tzOffsetMinutes),
      local_hhmm: formatLocalHhmm(dt, tzOffsetMinutes),
      text: truncateText(cleaned, maxMsgChars),
    });
  }

  return { messages, newCursor };
}

export function chunkMessagesForPrompt(messages, maxChars = 24000) {
  if (!messages.length) {
    return [];
  }

  const byThread = new Map();
  for (const msg of messages) {
    let list = byThread.get(msg.thread_id);
    if (!list) {
      list = [];
      byThread.set(msg.thread_id, list);
    }
    list.push(msg);
  }

  const blocks = [];
  for (const threadMsgs of byThread.values()) {
    const title = threadMsgs[0].thread_title || "(untitled)";
    const header = `### Thread: ${title}`;
    let currentLines = [header];
    let currentLen = header.length;
    for (const m of threadMsgs) {
      const entry = `[${m.local_date} ${m.local_hhmm}] ${m.role}: ${m.text}`;
      if (currentLines.length > 1 && currentLen + 1 + entry.length > maxChars) {
        blocks.push(currentLines.join("\n"));
        const contHeader = `${header} (cont.)`;
        currentLines = [contHeader, entry];
        currentLen = contHeader.length + 1 + entry.length;
      } else {
        currentLines.push(entry);
        currentLen += 1 + entry.length;
      }
    }
    blocks.push(currentLines.join("\n"));
  }

  const chunks = [];
  let current = [];
  let currentLen = 0;
  for (const block of blocks) {
    const blockLen = block.length + 2;
    if (current.length > 0 && currentLen + blockLen > maxChars) {
      chunks.push(current.join("\n\n"));
      current = [block];
      currentLen = block.length;
    } else {
      current.push(block);
      currentLen += blockLen;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join("\n\n"));
  }
  return chunks;
}

function stripBulletPrefix(text) {
  return text.trim().replace(/^[-*•\s]+/, "").trim();
}

function validateDateBulletsMap(value, fieldName) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DistillValidationError(`${fieldName} must be an object mapping YYYY-MM-DD to string[]`);
  }
  const result = {};
  for (const [rawDay, rawItems] of Object.entries(value)) {
    if (parseDayUtcMs(rawDay) === null) {
      throw new DistillValidationError(`${fieldName} has invalid calendar date key: ${JSON.stringify(rawDay)}`);
    }
    if (!Array.isArray(rawItems)) {
      throw new DistillValidationError(`${fieldName}[${JSON.stringify(rawDay)}] must be an array of strings`);
    }
    const cleanedItems = [];
    for (const item of rawItems) {
      if (typeof item !== "string") {
        throw new DistillValidationError(`${fieldName}[${JSON.stringify(rawDay)}] items must be strings`);
      }
      const stripped = stripBulletPrefix(item);
      if (stripped) {
        cleanedItems.push(stripped);
      }
    }
    if (cleanedItems.length > 0) {
      result[rawDay] = cleanedItems;
    }
  }
  return result;
}

export function parseAndValidateResponse(rawText) {
  let text = rawText.trim();
  if (text.startsWith("```")) {
    const match = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
    if (!match) {
      throw new DistillValidationError("model returned malformed fenced block instead of strict JSON");
    }
    text = match[1].trim();
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new DistillValidationError(`model returned invalid JSON: ${err.message}`);
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new DistillValidationError("model JSON root must be an object");
  }
  if (!Object.hasOwn(data, "daily_summaries")) {
    throw new DistillValidationError("model JSON missing required key 'daily_summaries'");
  }

  const dailySummaries = validateDateBulletsMap(data.daily_summaries, "daily_summaries");

  const rawProfile = data.long_term_profile_updates ?? null;
  let profileUpdates = null;
  if (rawProfile !== null) {
    if (!Array.isArray(rawProfile)) {
      throw new DistillValidationError("long_term_profile_updates must be null or an array");
    }
    const parsedUpdates = [];
    for (const item of rawProfile) {
      if (typeof item === "string") {
        const fact = stripBulletPrefix(item);
        if (!fact) {
          throw new DistillValidationError("long_term_profile_updates cannot contain empty strings");
        }
        parsedUpdates.push({ section: "", fact });
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const fact = item.fact;
        const section = item.section ?? "";
        if (typeof fact !== "string" || !fact.trim()) {
          throw new DistillValidationError("long_term_profile_updates item requires non-empty 'fact'");
        }
        if (typeof section !== "string") {
          throw new DistillValidationError("long_term_profile_updates item 'section' must be a string");
        }
        parsedUpdates.push({ section: section.trim(), fact: stripBulletPrefix(fact) });
      } else {
        throw new DistillValidationError("long_term_profile_updates items must be string or {section, fact}");
      }
    }
    profileUpdates = parsedUpdates.length > 0 ? parsedUpdates : null;
  }

  const rawLogs = data.daily_log_bullets ?? null;
  let dailyLogBullets = null;
  if (rawLogs !== null) {
    const validatedLogs = validateDateBulletsMap(rawLogs, "daily_log_bullets");
    dailyLogBullets = Object.keys(validatedLogs).length > 0 ? validatedLogs : null;
  }

  return {
    daily_summaries: dailySummaries,
    long_term_profile_updates: profileUpdates,
    daily_log_bullets: dailyLogBullets,
  };
}

export async function callDistillApi(
  transcript,
  {
    apiUrl = DEFAULT_API_URL,
    model = DEFAULT_MODEL,
    apiKey = null,
    timeout = 120,
    retries = 1,
    fetchImpl = fetch,
  } = {},
) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const userPrompt = `以下是增量对话记录（时间戳已转为本地时间）：\n\n${transcript}`;
  const body = {
    model,
    temperature: 0.1,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
  };

  const post = async (payloadObj) => {
    let res;
    try {
      res = await fetchImpl(apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payloadObj),
        signal: AbortSignal.timeout(timeout * 1000),
      });
    } catch (err) {
      throw new DistillError(`API request failed: ${err.message}`, { cause: err });
    }
    const rawText = await res.text();
    if (!res.ok) {
      const err = new Error(rawText);
      err.status = res.status;
      err.body = rawText;
      throw err;
    }
    try {
      return JSON.parse(rawText);
    } catch (err) {
      throw new DistillValidationError(`API returned non-JSON HTTP body: ${err.message}`);
    }
  };

  let lastValidationErr = null;
  const attempts = Math.max(1, 1 + retries);
  for (let i = 0; i < attempts; i += 1) {
    let respJson;
    try {
      respJson = await post(body);
    } catch (err) {
      if (err instanceof DistillError) {
        throw err;
      }
      if (err?.status === 400 && String(err.body || "").includes("response_format")) {
        const fallbackBody = { ...body };
        delete fallbackBody.response_format;
        try {
          respJson = await post(fallbackBody);
        } catch (retryErr) {
          if (retryErr instanceof DistillError) {
            throw retryErr;
          }
          const detail = retryErr?.body ? `HTTP ${retryErr.status}: ${String(retryErr.body).slice(0, 300)}` : retryErr.message;
          throw new DistillError(`API request failed: ${detail}`, { cause: retryErr });
        }
      } else if (err?.status) {
        throw new DistillError(`API HTTP ${err.status}: ${String(err.body || "").slice(0, 300)}`);
      } else {
        throw new DistillError(`API request failed: ${err.message}`, { cause: err });
      }
    }

    const content = respJson?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new DistillValidationError("chat completions message.content is missing or not a string");
    }

    try {
      return parseAndValidateResponse(content);
    } catch (err) {
      if (err instanceof DistillValidationError) {
        lastValidationErr = err;
      } else {
        throw err;
      }
    }
  }

  throw lastValidationErr;
}

export function mergePayloads(payloads) {
  const summaries = {};
  const profileUpdates = [];
  const dailyLogs = {};
  const seenProfile = new Set();

  for (const p of payloads) {
    for (const [day, items] of Object.entries(p.daily_summaries)) {
      const bucket = (summaries[day] ??= []);
      for (const item of items) {
        if (!bucket.includes(item)) {
          bucket.push(item);
        }
      }
    }
    if (p.long_term_profile_updates) {
      for (const u of p.long_term_profile_updates) {
        const key = `${u.section}\0${u.fact}`;
        if (!seenProfile.has(key)) {
          seenProfile.add(key);
          profileUpdates.push(u);
        }
      }
    }
    if (p.daily_log_bullets) {
      for (const [day, items] of Object.entries(p.daily_log_bullets)) {
        const bucket = (dailyLogs[day] ??= []);
        for (const item of items) {
          if (!bucket.includes(item)) {
            bucket.push(item);
          }
        }
      }
    }
  }

  return {
    daily_summaries: summaries,
    long_term_profile_updates: profileUpdates.length > 0 ? profileUpdates : null,
    daily_log_bullets: Object.keys(dailyLogs).length > 0 ? dailyLogs : null,
  };
}

function splitMemorySections(markdownText) {
  const preambleLines = [];
  const sections = [];
  let currentHeading = null;
  let currentLines = [];

  for (const line of markdownText.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      if (currentHeading !== null) {
        sections.push({ heading: currentHeading, bodyLines: currentLines });
      }
      currentHeading = line;
      currentLines = [];
    } else if (currentHeading === null) {
      preambleLines.push(line);
    } else {
      currentLines.push(line);
    }
  }
  if (currentHeading !== null) {
    sections.push({ heading: currentHeading, bodyLines: currentLines });
  }

  return {
    preamble: preambleLines.join("\n").trim(),
    sections,
  };
}

function parseRollingSection(lines) {
  const byDay = {};
  let currentDay = null;
  for (const line of lines) {
    const stripped = line.trim();
    if (stripped.startsWith("### ")) {
      const candidate = stripped.slice(4).trim().split(/\s+/)[0];
      if (DATE_KEY_RE.test(candidate)) {
        currentDay = candidate;
        byDay[currentDay] ??= [];
        continue;
      }
    }
    if (currentDay && stripped.startsWith("- ")) {
      const bullet = stripped.slice(2).trim();
      if (bullet && !byDay[currentDay].includes(bullet)) {
        byDay[currentDay].push(bullet);
      }
    }
  }
  return byDay;
}

function renderRollingSection(byDay) {
  const days = Object.keys(byDay).sort().reverse();
  if (days.length === 0) {
    return "";
  }
  const parts = [ROLLING_SECTION_TITLE];
  for (const day of days) {
    const bullets = byDay[day];
    if (!bullets || bullets.length === 0) {
      continue;
    }
    parts.push("");
    parts.push(`### ${day}`);
    for (const b of bullets) {
      parts.push(`- ${b}`);
    }
  }
  return parts.length > 1 ? parts.join("\n") : "";
}

function renderDocument(preamble, sections, rollingText) {
  const blocks = [];
  if (preamble) {
    blocks.push(preamble);
  }
  for (const { heading, bodyLines } of sections) {
    const body = bodyLines.join("\n").trim();
    blocks.push(body ? `${heading}\n${body}` : heading);
  }
  if (rollingText) {
    blocks.push(rollingText);
  }
  if (blocks.length === 0) {
    return "";
  }
  return `${blocks.join("\n\n").trimEnd()}\n`;
}

function findMatchingSectionIndex(sections, target) {
  if (!target) {
    return -1;
  }
  const normTarget = target.replace(/^[#\s]+/, "").trim().toLowerCase();
  return sections.findIndex(({ heading }) => {
    const normHeading = heading.replace(/^[#\s]+/, "").trim().toLowerCase();
    return normHeading === normTarget || normHeading.includes(normTarget);
  });
}

export function mergeMemoryMarkdown(
  existingMarkdown,
  payload,
  {
    referenceDate = null,
    rollingDays = 7,
    maxRollingChars = 2400,
    maxRollingLines = 60,
    maxTotalChars = 12000,
    maxTotalLines = 220,
  } = {},
) {
  const refDateStr = referenceDate ?? formatLocalDate(new Date());
  const refMs = parseDayUtcMs(refDateStr);
  if (refMs === null) {
    throw new DistillError(`invalid referenceDate: ${refDateStr}`);
  }
  const cutoffMs = refMs - (Math.max(1, rollingDays) - 1) * 86_400_000;

  const parsedDoc = splitMemorySections(existingMarkdown);
  let preamble = parsedDoc.preamble;
  if (!preamble && parsedDoc.sections.length === 0) {
    preamble = "# 长期记忆与背景档案";
  }

  const staticSections = [];
  let rollingMap = {};

  for (const { heading, bodyLines } of parsedDoc.sections) {
    if (heading.trim() === ROLLING_SECTION_TITLE) {
      rollingMap = parseRollingSection(bodyLines);
    } else {
      staticSections.push({ heading, bodyLines: [...bodyLines] });
    }
  }

  for (const [dayStr, bullets] of Object.entries(payload.daily_summaries)) {
    const bucket = (rollingMap[dayStr] ??= []);
    for (const bullet of bullets) {
      if (!bucket.includes(bullet)) {
        bucket.push(bullet);
      }
    }
  }

  const prunedRolling = {};
  for (const [dayStr, bullets] of Object.entries(rollingMap)) {
    const entryMs = parseDayUtcMs(dayStr);
    if (entryMs !== null && entryMs >= cutoffMs && bullets.length > 0) {
      prunedRolling[dayStr] = [...bullets];
    }
  }

  if (payload.long_term_profile_updates) {
    for (const upd of payload.long_term_profile_updates) {
      const fact = upd.fact;
      const bulletLine = `- ${fact}`;
      let secIdx = findMatchingSectionIndex(staticSections, upd.section);
      if (secIdx < 0) {
        secIdx = findMatchingSectionIndex(staticSections, PROFILE_FALLBACK_SECTION);
      }
      if (secIdx < 0) {
        staticSections.push({ heading: PROFILE_FALLBACK_SECTION, bodyLines: [bulletLine] });
      } else {
        const body = staticSections[secIdx].bodyLines;
        const normalizedExisting = new Set(body.map((line) => stripBulletPrefix(line)));
        if (!normalizedExisting.has(fact)) {
          while (body.length > 0 && !body[body.length - 1].trim()) {
            body.pop();
          }
          body.push(bulletLine);
        }
      }
    }
  }

  const countLines = (s) => (s ? s.split("\n").length : 0);
  const withinBudgets = (rollingText, fullText) => {
    if (rollingText) {
      if (rollingText.length > maxRollingChars) return false;
      if (countLines(rollingText) > maxRollingLines) return false;
    }
    if (fullText.length > maxTotalChars) return false;
    if (countLines(fullText) > maxTotalLines) return false;
    return true;
  };

  let rollingText = renderRollingSection(prunedRolling);
  let fullText = renderDocument(preamble, staticSections, rollingText);

  while (Object.keys(prunedRolling).length > 0 && !withinBudgets(rollingText, fullText)) {
    const oldestDay = Object.keys(prunedRolling).sort()[0];
    prunedRolling[oldestDay].pop();
    if (prunedRolling[oldestDay].length === 0) {
      delete prunedRolling[oldestDay];
    }
    rollingText = renderRollingSection(prunedRolling);
    fullText = renderDocument(preamble, staticSections, rollingText);
  }

  if (countLines(fullText) > maxTotalLines) {
    const kept = fullText.split("\n").slice(0, maxTotalLines);
    fullText = `${kept.join("\n").trimEnd()}\n`;
  }
  if (fullText.length > maxTotalChars) {
    const lines = fullText.split("\n");
    const trimmed = [];
    let used = 0;
    for (const line of lines) {
      const cost = line.length + 1;
      if (trimmed.length > 0 && used + cost > maxTotalChars) {
        break;
      }
      if (trimmed.length === 0 && cost > maxTotalChars) {
        trimmed.push(line.slice(0, Math.max(0, maxTotalChars - 1)));
        break;
      }
      trimmed.push(line);
      used += cost;
    }
    fullText = `${trimmed.join("\n").trimEnd()}\n`;
  }

  return fullText;
}

export function writeDailyLogs(dailyLogBullets, dailyLogDir, snapshotsDir) {
  const written = [];
  for (const dayStr of Object.keys(dailyLogBullets).sort()) {
    const bullets = dailyLogBullets[dayStr];
    if (!bullets || bullets.length === 0) {
      continue;
    }
    const target = path.join(dailyLogDir, `${dayStr}.md`);
    let newContent;
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target, "utf8");
      const existingNorm = new Set(existing.split(/\r?\n/).map((line) => stripBulletPrefix(line)));
      const missing = bullets.filter((b) => !existingNorm.has(b));
      if (missing.length === 0) {
        continue;
      }
      snapshotFile(target, snapshotsDir);
      newContent = `${existing.trimEnd()}\n${missing.map((b) => `- ${b}`).join("\n")}\n`;
    } else {
      newContent = `# ${dayStr}\n\n${bullets.map((b) => `- ${b}`).join("\n")}\n`;
    }
    atomicWriteText(target, newContent);
    written.push(target);
  }
  return written;
}

function parseIntOpt(raw, name) {
  const val = Number.parseInt(raw, 10);
  if (!Number.isFinite(val)) {
    throw new DistillError(`invalid integer for --${name}: ${raw}`);
  }
  return val;
}

function parseFloatOpt(raw, name) {
  const val = Number.parseFloat(raw);
  if (!Number.isFinite(val) || val <= 0) {
    throw new DistillError(`invalid number for --${name}: ${raw}`);
  }
  return val;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      "alma-dir": { type: "string" },
      "state-dir": { type: "string" },
      "db-path": { type: "string" },
      "memory-path": { type: "string" },
      "daily-log-dir": { type: "string" },
      "api-url": {
        type: "string",
        default: process.env.ALMA_DISTILL_API_URL || process.env.MAGPIE_API_URL || DEFAULT_API_URL,
      },
      model: {
        type: "string",
        default: process.env.ALMA_DISTILL_MODEL || DEFAULT_MODEL,
      },
      "api-key": { type: "string" },
      timeout: { type: "string", default: "120" },
      retries: { type: "string", default: "1" },
      "initial-lookback-days": { type: "string", default: "7" },
      "full-history": { type: "boolean", default: false },
      "rolling-days": { type: "string", default: "7" },
      "max-msg-chars": { type: "string", default: "1200" },
      "max-input-chars": { type: "string", default: "24000" },
      "max-rolling-chars": { type: "string", default: "2400" },
      "max-rolling-lines": { type: "string", default: "60" },
      "max-total-chars": { type: "string", default: "12000" },
      "max-total-lines": { type: "string", default: "220" },
      "write-daily-log": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  return {
    help: values.help,
    almaDir: values["alma-dir"] ?? null,
    stateDir: values["state-dir"] ?? null,
    dbPath: values["db-path"] ?? null,
    memoryPath: values["memory-path"] ?? null,
    dailyLogDir: values["daily-log-dir"] ?? null,
    apiUrl: values["api-url"],
    model: values.model,
    apiKey: values["api-key"] ?? null,
    timeout: parseFloatOpt(values.timeout, "timeout"),
    retries: parseIntOpt(values.retries, "retries"),
    initialLookbackDays: parseIntOpt(values["initial-lookback-days"], "initial-lookback-days"),
    fullHistory: values["full-history"],
    rollingDays: parseIntOpt(values["rolling-days"], "rolling-days"),
    maxMsgChars: parseIntOpt(values["max-msg-chars"], "max-msg-chars"),
    maxInputChars: parseIntOpt(values["max-input-chars"], "max-input-chars"),
    maxRollingChars: parseIntOpt(values["max-rolling-chars"], "max-rolling-chars"),
    maxRollingLines: parseIntOpt(values["max-rolling-lines"], "max-rolling-lines"),
    maxTotalChars: parseIntOpt(values["max-total-chars"], "max-total-chars"),
    maxTotalLines: parseIntOpt(values["max-total-lines"], "max-total-lines"),
    writeDailyLog: values["write-daily-log"],
    dryRun: values["dry-run"],
  };
}

export function printHelp() {
  console.log(`Usage: alma-memory-distill [options]

Read-only incremental memory distiller for Alma chat_threads.db -> MEMORY.md

Options:
  --alma-dir <path>              Alma config directory (default: ~/.config/alma)
  --state-dir <path>             State directory (default: ~/.local/state/alma-memory-distill)
  --db-path <path>               Override path to chat_threads.db
  --memory-path <path>           Override path to MEMORY.md
  --daily-log-dir <path>         Override directory for YYYY-MM-DD.md daily logs
  --api-url <url>                Chat completions endpoint (default: ${DEFAULT_API_URL})
  --model <id>                   Model ID (default: ${DEFAULT_MODEL})
  --api-key <key>                Optional API key (or ALMA_DISTILL_API_KEY / OPENAI_API_KEY)
  --timeout <sec>                HTTP request timeout in seconds (default: 120)
  --retries <n>                  JSON validation retry count (default: 1)
  --initial-lookback-days <n>    Lookback window when state.json is absent (default: 7)
  --full-history                 Ignore cursor and scan entire database
  --rolling-days <n>             Rolling summary window in days (default: 7)
  --max-msg-chars <n>            Max chars per cleaned message (default: 1200)
  --max-input-chars <n>          Max chars per API request chunk (default: 24000)
  --max-rolling-chars <n>        Char budget for rolling summary section (default: 2400)
  --max-rolling-lines <n>        Line budget for rolling summary section (default: 60)
  --max-total-chars <n>          Total char budget for MEMORY.md (default: 12000)
  --max-total-lines <n>          Total line budget for MEMORY.md (default: 220)
  --write-daily-log              Append daily_log_bullets into memory/YYYY-MM-DD.md
  --dry-run                      Preview without writing files or advancing cursor
  -h, --help                     Show this help message`);
}

export async function runDistill(opts, deps = {}) {
  if (opts.help) {
    printHelp();
    return 0;
  }

  const callApi = deps.callApi ?? callDistillApi;
  const almaDir = resolveAlmaDir(opts.almaDir);
  const stateDir = resolveStateDir(opts.stateDir);
  const dbPath = opts.dbPath ? path.resolve(expandUserPath(opts.dbPath)) : path.join(almaDir, "chat_threads.db");
  const memoryPath = opts.memoryPath ? path.resolve(expandUserPath(opts.memoryPath)) : path.join(almaDir, "MEMORY.md");
  const dailyLogDir = opts.dailyLogDir ? path.resolve(expandUserPath(opts.dailyLogDir)) : path.join(almaDir, "memory");
  const statePath = path.join(stateDir, "state.json");
  const snapshotsDir = path.join(stateDir, "snapshots");

  if (!fs.existsSync(dbPath)) {
    console.error(`alma-memory-distill: database not found at ${dbPath}, nothing to do`);
    return 0;
  }

  return await withLock(
    path.join(stateDir, "lock"),
    async () => {
      const cursor = opts.fullHistory ? null : loadCursor(statePath);
      const { messages, newCursor } = withReadonlyDb(dbPath, (db) =>
        fetchIncrementalMessages(db, cursor, {
          initialLookbackDays: opts.fullHistory ? 0 : opts.initialLookbackDays,
          maxMsgChars: opts.maxMsgChars,
          tzOffsetMinutes: deps.tzOffsetMinutes ?? null,
        }),
      );

      if (newCursor === null) {
        console.log("alma-memory-distill: no new messages");
        return 0;
      }

      const chunks = chunkMessagesForPrompt(messages, opts.maxInputChars);
      if (chunks.length === 0) {
        if (opts.dryRun) {
          console.log("alma-memory-distill: [dry-run] only filtered noise found; cursor would advance");
        } else {
          saveState(statePath, newCursor, 0);
          console.log("alma-memory-distill: only filtered noise found; advanced cursor");
        }
        return 0;
      }

      const apiKey = opts.apiKey || process.env.ALMA_DISTILL_API_KEY || process.env.OPENAI_API_KEY || null;
      const payloads = [];
      for (const chunk of chunks) {
        payloads.push(
          await callApi(chunk, {
            apiUrl: opts.apiUrl,
            model: opts.model,
            apiKey,
            timeout: opts.timeout,
            retries: opts.retries,
          }),
        );
      }

      const merged = mergePayloads(payloads);
      const existingMemory = fs.existsSync(memoryPath) ? fs.readFileSync(memoryPath, "utf8") : "";
      const updatedMemory = mergeMemoryMarkdown(existingMemory, merged, {
        referenceDate: deps.referenceDate ?? null,
        rollingDays: opts.rollingDays,
        maxRollingChars: opts.maxRollingChars,
        maxRollingLines: opts.maxRollingLines,
        maxTotalChars: opts.maxTotalChars,
        maxTotalLines: opts.maxTotalLines,
      });

      if (opts.dryRun) {
        const preview = {
          messages_processed: messages.length,
          chunks: chunks.length,
          new_cursor: newCursor,
          daily_summaries: merged.daily_summaries,
          long_term_profile_updates: merged.long_term_profile_updates,
          daily_log_bullets: merged.daily_log_bullets,
        };
        console.log("=== DRY RUN PREVIEW ===");
        console.log(JSON.stringify(preview, null, 2));
        console.log("\n=== UPDATED MEMORY.md PREVIEW ===");
        console.log(updatedMemory);
        return 0;
      }

      if (updatedMemory !== existingMemory) {
        snapshotFile(memoryPath, snapshotsDir);
        atomicWriteText(memoryPath, updatedMemory);
      }

      if (opts.writeDailyLog && merged.daily_log_bullets) {
        writeDailyLogs(merged.daily_log_bullets, dailyLogDir, snapshotsDir);
      }

      saveState(statePath, newCursor, messages.length);
      const summaryCount = Object.values(merged.daily_summaries).reduce((sum, list) => sum + list.length, 0);
      console.log(`alma-memory-distill: distilled ${messages.length} messages (${summaryCount} summary bullets)`);
      return 0;
    },
    { enabled: !opts.dryRun },
  );
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    const opts = parseCliArgs(argv);
    return await runDistill(opts, deps);
  } catch (err) {
    if (err instanceof DistillError || err?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" || err?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      console.error(`alma-memory-distill: error: ${err.message}`);
      return 1;
    }
    console.error(`alma-memory-distill: error: ${err?.message || err}`);
    return 1;
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const code = await main();
  process.exitCode = code;
}
