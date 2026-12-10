import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  createObeliskQueryApi,
  getSessionContext,
  ingestIntoColdArchive,
  searchColdArchive,
  syncHotStateToColdMemories,
  withColdDb,
} from "../src/cold-store.mjs";
import { resolveConfig } from "../src/config.mjs";
import { fetchAlmaMessagesLossless, withReadonlyDb } from "../src/db.mjs";
import { applyHotPatch, createEmptyHotState } from "../src/hot-store.mjs";
import { runArchive } from "../src/service.mjs";

function createAlmaDb(dbPath, { walMode = true } = {}) {
  const db = new DatabaseSync(dbPath);
  if (walMode) {
    db.exec("PRAGMA journal_mode=WAL;");
  }
  db.exec(`
    CREATE TABLE chat_threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      model TEXT,
      is_generating BOOLEAN DEFAULT FALSE,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_incognito INTEGER DEFAULT 0
    );
    CREATE TABLE chat_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      parent_id TEXT,
      slot_id TEXT,
      depth INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (thread_id) REFERENCES chat_threads(id) ON DELETE CASCADE
    );
  `);
  return db;
}

function insertThread(db, id, title, { isIncognito = 0, isGenerating = 0 } = {}) {
  db.prepare(
    `INSERT INTO chat_threads (id, title, created_at, updated_at, is_incognito, is_generating)
     VALUES (?, ?, '2026-12-01T01:00:00.000Z', '2026-12-10T02:00:00.000Z', ?, ?)`,
  ).run(id, title, isIncognito, isGenerating);
}

function insertMsg(db, id, threadId, createdAt, role, parts) {
  const payload = JSON.stringify({ id, role, parts });
  db.prepare(
    `INSERT INTO chat_messages (id, thread_id, message, timestamp, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, threadId, payload, createdAt, createdAt, createdAt);
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alma-mem-cold-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("lossless cold ingestion reads Alma DB read-only, skips incognito/generating, and keeps long text untruncated", () => {
  withTempDir((tmp) => {
    const almaDir = path.join(tmp, "alma");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(almaDir);
    const dbPath = path.join(almaDir, "chat_threads.db");
    const db = createAlmaDb(dbPath, { walMode: true });

    const longPayload = `首句原话：决定采用热冷分层记忆架构。\n${"详细技术论证段落。".repeat(300)}\n尾句原话：必须无损保留全文。`;
    assert.ok(longPayload.length > 2500);

    insertThread(db, "t1", "架构讨论");
    insertThread(db, "t_incog", "隐私窗口", { isIncognito: 1 });
    insertThread(db, "t_gen", "生成中", { isGenerating: 1 });

    insertMsg(db, "m1", "t1", "2026-12-08T01:00:00.000Z", "user", [
      { type: "text", text: "<system-reminder>hide</system-reminder>我们讨论一下记忆模块。" },
    ]);
    insertMsg(db, "m2", "t1", "2026-12-08T01:01:00.000Z", "assistant", [
      { type: "text", text: longPayload },
    ]);
    insertMsg(db, "m3", "t_incog", "2026-12-08T01:02:00.000Z", "user", [
      { type: "text", text: "隐私内容绝不能归档" },
    ]);
    insertMsg(db, "m4", "t_gen", "2026-12-08T01:03:00.000Z", "assistant", [
      { type: "text", text: "半截流式输出" },
    ]);
    db.close();

    const mtimeBefore = fs.statSync(dbPath).mtimeNs;
    const cfg = resolveConfig({ ignoreConfigFile: true, almaDir, stateDir });
    const res = runArchive(cfg);

    assert.equal(fs.statSync(dbPath).mtimeNs, mtimeBefore);
    assert.equal(res.messagesInserted, 2);
    assert.deepEqual(res.newCursor, { created_at: "2026-12-08T01:02:00.000Z", message_id: "m3" });

    // Verify lossless full content & raw_json preserved verbatim.
    withColdDb(cfg.archiveDbPath, (coldDb) => {
      const ctx = getSessionContext(coldDb, "t1", { messageId: "m2", before: 1, after: 1, includeRaw: true });
      assert.equal(ctx.messages.length, 2);
      assert.equal(ctx.messages[1].content, longPayload);
      assert.match(ctx.messages[1].raw_json, /必须无损保留全文/);
    });
  });
});

test("FTS5 cold retrieval supports Chinese/English keywords, time ranges, and verbatim surrounding turns", () => {
  withTempDir((tmp) => {
    const archiveDbPath = path.join(tmp, "archive.sqlite");
    withColdDb(archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s1",
            source: "alma",
            title: "记忆系统设计",
            created_at: "2026-12-02T10:00:00Z",
            updated_at: "2026-12-02T10:05:00Z",
          },
          {
            id: "s2",
            source: "alma",
            title: "NixOS 打包",
            created_at: "2026-12-09T14:00:00Z",
            updated_at: "2026-12-09T14:05:00Z",
          },
        ],
        messages: [
          { id: "s1m0", session_id: "s1", role: "user", content: "先聊聊单文件 MEMORY.md 的痛点。", created_at: "2026-12-02T10:00:00Z" },
          { id: "s1m1", session_id: "s1", role: "assistant", content: "主要痛点是小模型转述失真和旧结论残留。", created_at: "2026-12-02T10:01:00Z" },
          { id: "s1m2", session_id: "s1", role: "user", content: "那我们把冷层做成 node:sqlite + FTS5 原文归档，热层用 Git 追踪。", created_at: "2026-12-02T10:02:00Z" },
          { id: "s1m3", session_id: "s1", role: "assistant", content: "好的，这样随时能按关键词捞出前后几轮原话。", created_at: "2026-12-02T10:03:00Z" },
          { id: "s1m4", session_id: "s1", role: "user", content: "最后还要兼容 Obelisk 的查询接口。", created_at: "2026-12-02T10:04:00Z" },
          { id: "s2m0", session_id: "s2", role: "user", content: "今天在 alma.nix 里给记忆模块配了 systemd timer。", created_at: "2026-12-09T14:00:00Z" },
          { id: "s2m1", session_id: "s2", role: "assistant", content: "已确认 node:sqlite 与 FTS5 在 Node 24 零依赖可用。", created_at: "2026-12-09T14:01:00Z" },
        ],
      });

      // 1. 2-char Chinese keyword search ("原话") with before=1, after=1 surrounding turns.
      const cjk2 = searchColdArchive(db, { query: "原话", before: 1, after: 1 });
      assert.equal(cjk2.length, 1);
      assert.equal(cjk2[0].match.message_id, "s1m3");
      assert.deepEqual(
        cjk2[0].context.map((c) => [c.message_id, c.is_match]),
        [
          ["s1m2", false],
          ["s1m3", true],
          ["s1m4", false],
        ],
      );
      assert.match(cjk2[0].context[0].content, /node:sqlite \+ FTS5/);
      assert.match(cjk2[0].context[2].content, /Obelisk/);

      // 2. Dotted/colon technical identifier search across both sessions.
      const techAll = searchColdArchive(db, { query: "node:sqlite FTS5", before: 0, after: 0 });
      assert.equal(techAll.length, 2);

      // 3. Time-range filter narrows results to Dec 8..Dec 10 only.
      const techRecent = searchColdArchive(db, {
        query: "node:sqlite FTS5",
        since: "2026-12-08",
        until: "2026-12-10",
        before: 1,
        after: 0,
      });
      assert.equal(techRecent.length, 1);
      assert.equal(techRecent[0].match.message_id, "s2m1");
      assert.equal(techRecent[0].context.length, 2);
      assert.equal(techRecent[0].context[0].message_id, "s2m0");

      // 4. Time-range-only browsing without keyword.
      const rangeOnly = searchColdArchive(db, {
        since: "2026-12-01",
        until: "2026-12-03",
        before: 0,
        after: 0,
      });
      assert.equal(rangeOnly.length, 5);
    });
  });
});

test("Obelisk query API supports overview/sessions/search/messages/memories/readonly-sql and external Obelisk DB federation", () => {
  withTempDir((tmp) => {
    const archiveDbPath = path.join(tmp, "archive.sqlite");
    const obeliskDbPath = path.join(tmp, "obelisk.sqlite");

    // Populate local cold archive + synced memories.
    withColdDb(archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "alma-s1",
            source: "alma",
            title: "本地会话",
            created_at: "2026-12-10T01:00:00Z",
            updated_at: "2026-12-10T01:02:00Z",
          },
        ],
        messages: [
          {
            id: "am1",
            session_id: "alma-s1",
            role: "user",
            content: "检查 NixOS flake 配置中的 home-manager 模块。",
            created_at: "2026-12-10T01:00:00Z",
          },
        ],
      });

      const hot = applyHotPatch(
        createEmptyHotState(),
        {
          upserts: [
            {
              block: "profile",
              key: "host-os",
              content: "主力系统为 NixOS unstable。",
              observed_at: "2026-12-10T01:00:00Z",
            },
          ],
        },
        { now: "2026-12-10T02:00:00Z" },
      ).state;
      syncHotStateToColdMemories(db, hot);
    });

    // Create a mock external Obelisk SQLite DB (tommy0103/obelisk schema style).
    const extDb = new DatabaseSync(obeliskDbPath);
    extDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT,
        title TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        role TEXT,
        content TEXT,
        timestamp TEXT
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(content, tokenize='unicode61');
    `);
    extDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)")
      .run("claude-s1", "claude", "Claude Code NixOS Session", "2026-12-09T12:00:00Z", "2026-12-09T12:10:00Z");
    extDb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("cm1", "claude-s1", "user", "Let us debug the NixOS flake overlay.", "2026-12-09T12:00:00Z");
    extDb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("cm2", "claude-s1", "assistant", "Fixed the overlay in flake.nix.", "2026-12-09T12:01:00Z");
    extDb.exec("INSERT INTO messages_fts(rowid, content) SELECT rowid, content FROM messages;");
    extDb.close();

    const api = createObeliskQueryApi(archiveDbPath, { obeliskDbPath });

    const overview = api.overview({ includeObelisk: true });
    assert.equal(overview.sessionCount, 1);
    assert.equal(overview.messageCount, 1);
    assert.equal(overview.hotMemoryCount, 1);
    assert.equal(overview.externalObelisk.sessionCount, 1);
    assert.equal(overview.externalObelisk.messageCount, 2);

    const fedSessions = api.sessions({ includeObelisk: true });
    assert.equal(fedSessions.length, 2);
    assert.ok(fedSessions.some((s) => s.source === "obelisk:claude"));

    const fedHits = api.search("NixOS", { includeObelisk: true, before: 0, after: 1 });
    assert.equal(fedHits.length, 2);
    const extHit = fedHits.find((h) => h.source === "obelisk:claude");
    assert.ok(extHit);
    assert.equal(extHit.context.length, 2);
    assert.match(extHit.context[1].content, /Fixed the overlay/);

    const mems = api.memories({ tier: "hot", query: "NixOS" });
    assert.equal(mems.length, 1);
    assert.equal(mems[0].key, "host-os");

    // Read-only SQL works for SELECT and strictly rejects writes.
    const rows = api.sql("SELECT id, role FROM messages WHERE session_id = ?", ["alma-s1"]);
    assert.equal(rows.length, 1);
    assert.throws(() => api.sql("DELETE FROM messages"), /read-only SQL query failed/i);
  });
});

test("incremental ingestion into existing session continues turn_index and skips duplicate IDs idempotently", () => {
  withTempDir((tmp) => {
    const archiveDbPath = path.join(tmp, "archive.sqlite");
    withColdDb(archiveDbPath, (db) => {
      const r1 = ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s-inc",
            source: "alma",
            title: "持续对话",
            created_at: "2026-12-10T01:00:00Z",
            updated_at: "2026-12-10T01:01:00Z",
          },
        ],
        messages: [
          { id: "im0", session_id: "s-inc", role: "user", content: "第一轮", created_at: "2026-12-10T01:00:00Z" },
          { id: "im1", session_id: "s-inc", role: "assistant", content: "第二轮", created_at: "2026-12-10T01:01:00Z" },
        ],
      });
      assert.equal(r1.messagesInserted, 2);

      // Re-ingesting im1 + adding im2 must skip im1 and assign turn_index 2 to im2.
      const r2 = ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s-inc",
            source: "alma",
            title: "持续对话",
            created_at: "2026-12-10T01:00:00Z",
            updated_at: "2026-12-10T01:02:00Z",
          },
        ],
        messages: [
          { id: "im1", session_id: "s-inc", role: "assistant", content: "第二轮", created_at: "2026-12-10T01:01:00Z" },
          { id: "im2", session_id: "s-inc", role: "user", content: "第三轮新增", created_at: "2026-12-10T01:02:00Z" },
        ],
      });
      assert.equal(r2.messagesInserted, 1);

      const ctx = getSessionContext(db, "s-inc", { turnIndex: 1, before: 1, after: 1 });
      assert.deepEqual(
        ctx.messages.map((m) => [m.message_id, m.turn_index]),
        [
          ["im0", 0],
          ["im1", 1],
          ["im2", 2],
        ],
      );
      assert.equal(ctx.session.message_count, 3);
    });
  });
});

test("readonly DB fallback reads Alma DB inside a chmod 0555 directory", () => {
  withTempDir((tmp) => {
    const roDir = path.join(tmp, "ro");
    fs.mkdirSync(roDir);
    const dbPath = path.join(roDir, "chat_threads.db");
    const db = createAlmaDb(dbPath, { walMode: true });
    insertThread(db, "t1", "RO Test");
    insertMsg(db, "m1", "t1", "2026-12-08T01:00:00.000Z", "user", [{ type: "text", text: "只读目录测试" }]);
    db.close();

    fs.chmodSync(roDir, 0o555);
    try {
      const { messages } = withReadonlyDb(dbPath, (roDb) => fetchAlmaMessagesLossless(roDb));
      assert.equal(messages.length, 1);
      assert.equal(messages[0].content, "只读目录测试");
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  });
});
