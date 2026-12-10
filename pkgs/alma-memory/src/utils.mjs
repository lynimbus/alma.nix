/**
 * Zero-dependency utility helpers: atomic writes, PID locks, ISO timestamps,
 * key normalization, and CJK-aware FTS5 text segmentation.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryError, MemoryValidationError } from "./errors.mjs";

export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const CJK_CHAR_RE = /([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF])/g;

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function expandUserPath(rawPath) {
  if (typeof rawPath !== "string") {
    return rawPath;
  }
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Parse a strict ISO-8601 date or timestamp string into a Date object.
 * Rejects loose non-ISO formats so timestamps are always auditable and sortable.
 */
export function parseStrictTimestamp(raw, fieldName = "timestamp") {
  if (typeof raw !== "string") {
    throw new MemoryValidationError(`${fieldName} is required and must be an ISO-8601 string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || !ISO_TIMESTAMP_RE.test(trimmed)) {
    throw new MemoryValidationError(`invalid ISO-8601 ${fieldName}: ${JSON.stringify(raw)}`);
  }

  // Validate calendar date component strictly (rejects e.g. 2026-02-30).
  const datePart = trimmed.slice(0, 10);
  const [y, m, d] = datePart.split("-").map((v) => Number.parseInt(v, 10));
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw new MemoryValidationError(`invalid calendar date in ${fieldName}: ${JSON.stringify(raw)}`);
  }

  const normalized = DATE_KEY_RE.test(trimmed) ? `${trimmed}T00:00:00.000Z` : trimmed.replace(" ", "T");
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) {
    throw new MemoryValidationError(`unparseable ${fieldName}: ${JSON.stringify(raw)}`);
  }
  return dt;
}

/**
 * Normalize a timestamp into canonical UTC ISO-8601 (without sub-second noise unless present),
 * or return local offset ISO when requested.
 */
export function normalizeTimestamp(raw, fieldName = "timestamp") {
  const dt = parseStrictTimestamp(raw, fieldName);
  return formatUtcIsoSeconds(dt);
}

export function formatUtcIsoSeconds(dt = new Date()) {
  const iso = dt.toISOString();
  return iso.replace(/\.\d{3}Z$/, "Z");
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

export function parseTimeBoundMs(raw, { isEnd = false } = {}) {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const trimmed = String(raw).trim();
  if (DATE_KEY_RE.test(trimmed)) {
    const dt = parseStrictTimestamp(trimmed, isEnd ? "until" : "since");
    return isEnd ? dt.getTime() + 86_400_000 - 1 : dt.getTime();
  }
  return parseStrictTimestamp(trimmed, isEnd ? "until" : "since").getTime();
}

/**
 * Normalize a memory entry key into a clean, stable identifier.
 * Keeps lowercase ASCII alphanumerics, hyphens, underscores, dots, and CJK characters.
 */
export function normalizeKey(rawKey) {
  if (typeof rawKey !== "string") {
    throw new MemoryValidationError("entry key must be a non-empty string");
  }
  const cleaned = rawKey
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) {
    throw new MemoryValidationError(`entry key cannot be empty: ${JSON.stringify(rawKey)}`);
  }
  if (cleaned.length > 80) {
    return cleaned.slice(0, 80).replace(/-+$/g, "");
  }
  return cleaned;
}

export function sanitizeSingleLine(text) {
  if (typeof text !== "string") {
    return "";
  }
  return text.replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/**
 * Segment CJK characters with spaces so SQLite FTS5 unicode61 indexes
 * 1-char, 2-char, and N-char Chinese/Japanese/Korean phrases alongside
 * intact Latin/numeric tokens.
 */
export function segmentForFts(text) {
  if (typeof text !== "string" || !text) {
    return "";
  }
  return text.replace(CJK_CHAR_RE, " $1 ").replace(/\s+/g, " ").trim();
}

/**
 * Build a safe FTS5 MATCH expression from a user search query.
 * - Supports quoted phrases and whitespace-separated terms (ANDed).
 * - Segments CJK terms into exact FTS5 phrases so 2-char CJK words match reliably.
 * - Quotes tokens containing punctuation (e.g. `node:sqlite`, `alma.nix`, `alma-memory`).
 */
export function buildSafeFtsQuery(rawQuery, { rawFts = false } = {}) {
  if (typeof rawQuery !== "string") {
    return "";
  }
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return "";
  }
  if (rawFts) {
    return trimmed;
  }

  const tokens = [];
  const tokenRe = /"([^"]+)"|(\S+)/g;
  let match;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    const phrase = (match[1] ?? match[2] ?? "").trim();
    if (!phrase) continue;
    const segmented = segmentForFts(phrase);
    if (!segmented) continue;
    tokens.push(`"${segmented.replaceAll('"', '""')}"`);
  }

  return tokens.join(" AND ");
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
          throw new MemoryError("another alma-memory instance is already running");
        }
      } catch (innerErr) {
        if (innerErr instanceof MemoryError) {
          throw innerErr;
        }
        throw new MemoryError("another alma-memory instance is already running", {
          cause: innerErr,
        });
      }
    } else {
      throw err;
    }
  }

  let result;
  try {
    result = fn();
  } catch (err) {
    fs.rmSync(lockPath, { force: true });
    throw err;
  }

  if (result && typeof result.then === "function") {
    return result.finally(() => {
      fs.rmSync(lockPath, { force: true });
    });
  }

  fs.rmSync(lockPath, { force: true });
  return result;
}

export function findExecutableOnPath(binName) {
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

export function truncateText(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  const headLen = Math.max(1, maxChars - 24);
  return `${text.slice(0, headLen).trimEnd()}\n... [truncated]`;
}
