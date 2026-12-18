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
  openColdDb,
  queryColdMemories,
  searchColdArchive,
  syncHotStateToColdMemories,
  withColdDb,
} from "../src/cold-store.mjs";
import { resolveConfig } from "../src/config.mjs";
import { fetchAlmaMessagesLossless, withReadonlyDb } from "../src/db.mjs";
import { applyHotPatch, createEmptyHotState } from "../src/hot-store.mjs";
import { runArchive } from "../src/service.mjs";
import { isLowInformationQuery, stripSystemWrappers } from "../src/utils.mjs";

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

    // Auto-federates by default when obeliskDbPath is configured (no explicit includeObelisk needed).
    const overview = api.overview();
    assert.equal(overview.sessionCount, 1);
    assert.equal(overview.messageCount, 1);
    assert.equal(overview.hotMemoryCount, 1);
    assert.equal(overview.externalObelisk.available, true);
    assert.equal(overview.externalObelisk.sessionCount, 1);
    assert.equal(overview.externalObelisk.messageCount, 2);

    const localOnlyOverview = api.overview({ includeObelisk: false });
    assert.equal(localOnlyOverview.externalObelisk, null);

    const fedSessions = api.sessions();
    assert.equal(fedSessions.length, 2);
    assert.ok(fedSessions.some((s) => s.source === "obelisk:claude"));

    const fedHits = api.search("NixOS", { before: 0, after: 1 });
    assert.equal(fedHits.length, 2);
    const extHit = fedHits.find((h) => h.source === "obelisk:claude");
    assert.ok(extHit);
    assert.equal(extHit.context.length, 2);
    assert.match(extHit.context[1].content, /Fixed the overlay/);

    // Explicit opt-out restricts to local archive only.
    const localHits = api.search("NixOS", { includeObelisk: false });
    assert.equal(localHits.length, 1);
    assert.equal(localHits[0].source, "alma");

    // Source routing: `obelisk:claude` targets only external Obelisk Claude sessions.
    const obOnlyHits = api.search("NixOS", { source: "obelisk:claude" });
    assert.equal(obOnlyHits.length, 1);
    assert.equal(obOnlyHits[0].source, "obelisk:claude");

    // Verbatim session context lookup falls back seamlessly to external Obelisk DB.
    const extCtx = api.messages("claude-s1", { messageId: "cm1", before: 0, after: 1 });
    assert.ok(extCtx);
    assert.equal(extCtx.session.source, "obelisk:claude");
    assert.equal(extCtx.messages.length, 2);
    assert.equal(extCtx.messages[0].is_match, true);
    assert.match(extCtx.messages[1].content, /Fixed the overlay/);

    const mems = api.memories({ tier: "hot", query: "NixOS" });
    assert.equal(mems.length, 1);
    assert.equal(mems[0].key, "host-os");

    // Read-only SQL works for SELECT on both local and external Obelisk DB and rejects writes.
    const rows = api.sql("SELECT id, role FROM messages WHERE session_id = ?", ["alma-s1"]);
    assert.equal(rows.length, 1);
    const extRows = api.sql("SELECT id FROM messages WHERE session_id = ?", ["claude-s1"], {
      target: "obelisk",
    });
    assert.equal(extRows.length, 2);
    assert.throws(() => api.sql("DELETE FROM messages"), /read-only SQL query failed/i);
    assert.throws(
      () => api.sql("DELETE FROM messages", [], { target: "obelisk" }),
      /read-only SQL query failed/i,
    );
  });
});

test("Obelisk federation supports tommy0103/obelisk schema (cwd/text/uuid/is_meta/memories), fair merging, and corrupt-DB fallback", () => {
  withTempDir((tmp) => {
    const archiveDbPath = path.join(tmp, "archive.sqlite");
    const obeliskDbPath = path.join(tmp, "obelisk-real.sqlite");

    // Seed local archive with 3 hits for "NixOS" so naive `[...local, ...ext].slice(0, 2)` would drop Obelisk.
    withColdDb(archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "local-s1",
            source: "alma",
            title: "本地 NixOS 会话",
            created_at: "2026-12-08T01:00:00Z",
            updated_at: "2026-12-08T01:05:00Z",
          },
        ],
        messages: [
          { id: "lm1", session_id: "local-s1", role: "user", content: "NixOS 第一条记录", created_at: "2026-12-08T01:00:00Z" },
          { id: "lm2", session_id: "local-s1", role: "assistant", content: "NixOS 第二条记录", created_at: "2026-12-08T01:01:00Z" },
          { id: "lm3", session_id: "local-s1", role: "user", content: "NixOS 第三条记录", created_at: "2026-12-08T01:02:00Z" },
        ],
      });
    });

    // Create a tommy0103/obelisk-style DB using cwd, started_at/ended_at, visibility, uuid, text, is_meta, and memories.
    const odb = new DatabaseSync(obeliskDbPath);
    odb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT,
        title TEXT,
        cwd TEXT,
        git_branch TEXT,
        started_at TEXT,
        ended_at TEXT,
        visibility TEXT DEFAULT 'visible'
      );
      CREATE TABLE messages (
        uuid TEXT PRIMARY KEY,
        session_id TEXT,
        parent_uuid TEXT,
        role TEXT,
        text TEXT,
        model TEXT,
        timestamp TEXT,
        is_meta INTEGER DEFAULT 0
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        project TEXT,
        title TEXT,
        type TEXT,
        content TEXT,
        created_at TEXT,
        deleted_at TEXT
      );
    `);
    odb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("codex-s1", "codex", "Codex NixOS Build", "/home/user/alma.nix", "main", "2026-12-10T05:00:00Z", "2026-12-10T05:10:00Z", "visible");
    odb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("codex-hidden", "codex", "Hidden NixOS Session", "/tmp", "main", "2026-12-10T06:00:00Z", "2026-12-10T06:05:00Z", "hidden");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("u1", "codex-s1", null, "user", "Run NixOS flake check on alma.nix", "gpt-5", "2026-12-10T05:00:00Z", 0);
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("u-meta", "codex-s1", "u1", "system", "NixOS internal meta prompt", null, "2026-12-10T05:01:00Z", 1);
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("u-hidden", "codex-hidden", null, "user", "NixOS hidden session turn", null, "2026-12-10T06:00:00Z", 0);
    odb.exec("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;");

    odb
      .prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("om1", "codex-s1", "alma.nix", "flake-check", "project", "始终通过 nix flake check 验证 NixOS 模块。", "2026-12-10T05:05:00Z", null);
    odb
      .prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("om2", "codex-s1", "alma.nix", "deleted-mem", "project", "已删除的 NixOS 旧记忆。", "2026-12-01T00:00:00Z", "2026-12-09T00:00:00Z");
    odb.close();

    const api = createObeliskQueryApi(archiveDbPath, { obeliskDbPath });

    // Fair federated merging: limit=2 includes top hit from BOTH local and external Obelisk!
    const merged = api.search("NixOS", { limit: 2, before: 0, after: 0 });
    assert.equal(merged.length, 2);
    assert.ok(merged.some((h) => h.source === "alma"));
    assert.ok(merged.some((h) => h.source === "obelisk:codex"));
    const codexHit = merged.find((h) => h.source === "obelisk:codex");
    assert.equal(codexHit.project, "/home/user/alma.nix");
    assert.equal(codexHit.git_branch, "main");
    assert.equal(codexHit.match.model, "gpt-5");

    // is_meta=1 and visibility='hidden' rows are excluded.
    const codexAll = api.search("NixOS", { source: "obelisk:codex", limit: 10 });
    assert.equal(codexAll.length, 1);
    assert.equal(codexAll[0].match.message_id, "u1");

    // External Obelisk memories are federated and soft-deleted rows are filtered out.
    const allMems = api.memories({ query: "NixOS" });
    assert.equal(allMems.length, 1);
    assert.equal(allMems[0].tier, "obelisk");
    assert.equal(allMems[0].key, "flake-check");

    // Corrupt external Obelisk DB degrades gracefully without breaking local search.
    const corruptPath = path.join(tmp, "corrupt.sqlite");
    fs.writeFileSync(corruptPath, "not-a-sqlite-file", "utf8");
    const corruptApi = createObeliskQueryApi(archiveDbPath, { obeliskDbPath: corruptPath });
    const corruptOverview = corruptApi.overview();
    assert.equal(corruptOverview.externalObelisk.available, false);
    const stillWorks = corruptApi.search("NixOS", { limit: 2 });
    assert.equal(stillWorks.length, 2);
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

test("chitchat / emoji / low-information queries are intercepted and FTS5 relaxed fallback enforces concept coverage", () => {
  withTempDir((tmp) => {
    const archiveDbPath = path.join(tmp, "archive.sqlite");
    withColdDb(archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s-chat",
            source: "alma",
            title: "日常对话与技术排障",
            created_at: "2026-12-10T01:00:00Z",
            updated_at: "2026-12-10T01:10:00Z",
          },
        ],
        messages: [
          { id: "c1", session_id: "s-chat", role: "user", content: "好的我重启了，你看看👀", created_at: "2026-12-10T01:00:00Z" },
          { id: "c2", session_id: "s-chat", role: "assistant", content: "哈哈，没问题，晚安！ok", created_at: "2026-12-10T01:01:00Z" },
          { id: "c3", session_id: "s-chat", role: "user", content: "今天在 NixOS 里排查 AMD 笔记本显卡直通和黑屏延保方案。", created_at: "2026-12-10T01:02:00Z" },
          { id: "c4", session_id: "s-chat", role: "assistant", content: "今天写了一篇读书笔记，记录了普通配置思路。", created_at: "2026-12-10T01:03:00Z" },
          { id: "c5", session_id: "s-chat", role: "user", content: "Alma 日常配置里把字体调大了一点。", created_at: "2026-12-10T01:04:00Z" },
        ],
      });

      const hot = applyHotPatch(
        createEmptyHotState(),
        {
          upserts: [
            {
              block: "decisions",
              key: "gpu-passthrough",
              content: "NixOS 笔记本保留混合显卡 RTD3 配置，不强行切直通。",
              observed_at: "2026-12-10T01:05:00Z",
            },
          ],
        },
        { now: "2026-12-10T02:00:00Z" },
      ).state;
      syncHotStateToColdMemories(db, hot);

      // 1. Chitchat, pure emoji, greetings, acknowledgments, and short digits return empty.
      const noisyQueries = [
        "好的",
        "好的👀",
        "👀",
        "👍👍",
        "哈哈",
        "哈哈哈哈哈",
        "ok",
        "OK!",
        "okay",
        "晚安",
        "早安",
        "嗯嗯",
        "行",
        "收到",
        "没问题",
        "lol",
        "???",
        "666",
        "123",
        "帮我看看",
        "先这样吧",
      ];
      for (const q of noisyQueries) {
        assert.equal(isLowInformationQuery(q), true, `expected low-info: ${q}`);
        assert.deepEqual(searchColdArchive(db, { query: q }), [], `expected empty hits for: ${q}`);
      }

      // 2. Meaningful queries still pass low-info check and match accurately.
      for (const q of ["NixOS", "原话", "sing-box", "2026-12-10", "4060", "显卡直通"]) {
        assert.equal(isLowInformationQuery(q), false, `expected valid query: ${q}`);
      }

      // 3. Relaxed FTS5 fallback on multi-concept natural-language query requires >=2 concepts
      //    and rejects scattered single-word matches like "配置" or "Alma" alone.
      const nlHits = searchColdArchive(db, {
        query: "帮我查一下之前关于 NixOS 笔记本 显卡直通 的配置讨论来着",
        before: 0,
        after: 0,
      });
      assert.equal(nlHits.length, 1);
      assert.equal(nlHits[0].match.message_id, "c3");

      // 4. Long unpunctuated CJK phrase must NOT match an unrelated message on a single accidental 2-gram ("笔记").
      const longCjkHits = searchColdArchive(db, {
        query: "笔记本显卡黑屏延保",
        before: 0,
        after: 0,
      });
      assert.equal(longCjkHits.length, 1);
      assert.equal(longCjkHits[0].match.message_id, "c3");
    });
  });
});

test("system time prefixes and context shells are stripped on ingestion and on read-only Obelisk retrieval", () => {
  const wrappedUserMsg = [
    `[Context: <reminder>Authoritative Local DateTime: 2026-12-13 18:33:31 (Sunday, UTC+9). If the user says "today/今天/今年/latest", use this date context and do not invent an old year.</reminder>`,
    "",
    "EMOTION SYSTEM — You have a layered emotion system that influences your tone.",
    "Current state:",
    "- Base mood: cheerful (energy: 6/10, valence: 6/10)",
    "",
    "ACTIVE TASKS:",
    "- task-1: audit backup timer",
    "- task-2: check disk usage",
    "",
    `TODAY'S TIME-CLUE REFERENCES (temporary, not this user's current message): [{"expression":"2026-12-13 18:00","quote":"sing-box restart log"}]`,
    "",
    "THREAD ID - Your current thread ID is: mxbnvaffk0fw2fh1bmb. Use this when creating thread-specific files.]",
    "",
    "## Relevant Memories",
    "The following are relevant memories from previous conversations:",
    "1. 用户使用 sing-box 自建代理 [Memory saved-at: 2026-12-06T13:34:18.238Z]",
    "",
    "NOTE: This is only the small subset of memories auto-retrieved for the current message — see instructions.",
    "[Message sent-at: 2026-12-13 18:28:54 Sun (Asia/Tokyo, UTC+09:00) sender local time (= 2026-12-13T09:28:54.055Z); message time is not event/due/completion time.]",
    "这个命令是不是卡住了，帮我排查 NixOS 磁盘挂载超时",
    "",
    "## Response Guidelines",
    "- Be clear and concise in your explanations",
    "- Use code blocks with appropriate language tags when showing code",
    "[Message sent-at: 2026-12-13 18:28:54 Sun (Asia/Tokyo, UTC+09:00) sender local time (= 2026-12-13T09:28:54.055Z); message time is not event/due/completion time.]",
    "这个命令是不是卡住了，帮我排查 NixOS 磁盘挂载超时",
    "",
    "## Response Guidelines",
    "- Be clear and concise in your explanations",
  ].join("\n");

  // 1. Direct sanitizer strips wrappers cleanly, deduplicates duplicated sent-at payload,
  //    drops pure system-only truncated blocks, and preserves normal prose/tool output.
  assert.equal(stripSystemWrappers(wrappedUserMsg), "这个命令是不是卡住了，帮我排查 NixOS 磁盘挂载超时");
  assert.equal(
    stripSystemWrappers(
      `[Context: <reminder>Authoritative Local DateTime: 2026-12-13 18:33:31 (Sunday, UTC+9).</reminder>\n\nEMOTION SYSTEM — truncated before closing`,
    ),
    "",
  );
  assert.equal(
    stripSystemWrappers(
      `[System: Your last message told the user you would do something. Do it now with your tools.]`,
    ),
    "",
  );
  assert.equal(
    stripSystemWrappers(
      `ACTIVE TASKS:\n- pending item 1\n\nTODAY'S TIME-CLUE REFERENCES (temporary, not this user's current message): [{"date":"2026-12-13"}]\n\n真正的用户正文`,
    ),
    "真正的用户正文",
  );
  // Normal technical content with `[Context: "..."]` or lowercase `active tasks` stays intact.
  const normalToolOut = `docs/a.md\n  MD040 Fenced code blocks [Context: "\`\`\`"]\n  Check active tasks list.`;
  assert.equal(stripSystemWrappers(normalToolOut), normalToolOut);

  withTempDir((tmp) => {
    const archiveDbPath = path.join(tmp, "archive.sqlite");
    const obeliskDbPath = path.join(tmp, "obelisk.sqlite");

    // 2. Local cold archive strips wrappers on ingestion and skips pure system-only rows.
    withColdDb(archiveDbPath, (db) => {
      const ingested = ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s-clean",
            source: "alma",
            title: "[Message sent-at: 2026-12-13T09:28:54Z] 磁盘排障",
            created_at: "2026-12-13T09:28:54Z",
            updated_at: "2026-12-13T09:30:00Z",
          },
        ],
        messages: [
          {
            id: "m-wrapped",
            session_id: "s-clean",
            role: "user",
            content: wrappedUserMsg,
            created_at: "2026-12-13T09:28:54Z",
          },
          {
            id: "m-sysonly",
            session_id: "s-clean",
            role: "user",
            content: "[System: Your last message told the user you would do something. Do it now.]",
            created_at: "2026-12-13T09:29:00Z",
          },
        ],
      });
      assert.equal(ingested.messagesInserted, 1);

      const hits = searchColdArchive(db, { query: "磁盘挂载超时", before: 0, after: 0 });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].session_title, "磁盘排障");
      assert.equal(hits[0].match.content, "这个命令是不是卡住了，帮我排查 NixOS 磁盘挂载超时");

      // Terms that only appeared in the stripped header must NOT match.
      assert.deepEqual(searchColdArchive(db, { query: "Authoritative Local DateTime" }), []);
      assert.deepEqual(searchColdArchive(db, { query: "TODAY'S TIME-CLUE REFERENCES" }), []);
      assert.deepEqual(searchColdArchive(db, { query: "ACTIVE TASKS" }), []);
      assert.deepEqual(searchColdArchive(db, { query: "sing-box" }), []);
    });

    // 3. Read-only external Obelisk DB containing raw uncleaned wrappers is sanitized on retrieval,
    //    and matches that occurred solely inside injected headers are dropped.
    const odb = new DatabaseSync(obeliskDbPath);
    odb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, started_at TEXT, ended_at TEXT);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
    `);
    odb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)")
      .run("ob-wrap", "antigravity-cli", "磁盘排障<alma_notification>系统摘要</alma_notification>", "2026-12-13T09:28:00Z", "2026-12-13T09:30:00Z");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("ob-m1", "ob-wrap", "user", wrappedUserMsg, "2026-12-13T09:28:54Z");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run(
        "ob-m2",
        "ob-wrap",
        "user",
        `[The 13 earliest messages of this conversation were left out to fit the context window.][Context: <reminder>Authoritative Local DateTime: 2026-12-13 18:33:31.</reminder>\n\nEMOTION SYSTEM — truncated dump mentioning sing-box`,
        "2026-12-13T09:29:00Z",
      );
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("ob-m3", "ob-wrap", "assistant", "已定位到挂载超时原因是 systemd unit 依赖顺序。<alma_notification>已回复</alma_notification>", "2026-12-13T09:29:30Z");
    odb.exec("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;");
    odb.close();

    const api = createObeliskQueryApi(archiveDbPath, { obeliskDbPath });

    // Real dialogue query matches cleanly with stripped content & title.
    const extHits = api.search("磁盘挂载超时", { source: "obelisk", before: 0, after: 2 });
    assert.equal(extHits.length, 1);
    assert.equal(extHits[0].session_title, "磁盘排障");
    assert.equal(extHits[0].match.content, "这个命令是不是卡住了，帮我排查 NixOS 磁盘挂载超时");
    // Context omits the truncated system-only turn ob-m2 and strips <alma_notification> from ob-m3.
    assert.deepEqual(
      extHits[0].context.map((c) => c.message_id),
      ["ob-m1", "ob-m3"],
    );
    assert.equal(extHits[0].context[1].content, "已定位到挂载超时原因是 systemd unit 依赖顺序。");

    // Queries matching ONLY inside `[Context: ...]`, `TODAY'S TIME-CLUE REFERENCES`,
    // `ACTIVE TASKS`, or `## Relevant Memories` return empty from external Obelisk DB.
    assert.deepEqual(api.search("Authoritative Local DateTime", { source: "obelisk" }), []);
    assert.deepEqual(api.search("TODAY'S TIME-CLUE REFERENCES", { source: "obelisk" }), []);
    assert.deepEqual(api.search("ACTIVE TASKS", { source: "obelisk" }), []);
    assert.deepEqual(api.search("sing-box", { source: "obelisk" }), []);

    // Session context lookup also returns clean messages.
    const extCtx = api.messages("ob-wrap", { messageId: "ob-m1", before: 0, after: 2 });
    assert.equal(extCtx.session.title, "磁盘排障");
    assert.equal(extCtx.messages[0].content, "这个命令是不是卡住了，帮我排查 NixOS 磁盘挂载超时");
    assert.equal(extCtx.messages.some((m) => m.message_id === "ob-m2"), false);
  });
});

test("cold DB upgrades v1 memories table in-place and isolates superseded/retired facts while supporting asOf time-travel", () => {
  withTempDir((tmp) => {
    const archiveDbPath = path.join(tmp, "v1-archive.sqlite");

    // 1. Create a legacy v1 SQLite DB without temporal validity columns.
    const rawDb = new DatabaseSync(archiveDbPath);
    rawDb.exec(`
      CREATE TABLE archive_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'alma', title TEXT NOT NULL DEFAULT '',
        project TEXT, git_branch TEXT, created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0,
        metadata TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_uuid TEXT, turn_index INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'alma', role TEXT NOT NULL, content TEXT NOT NULL, search_text TEXT NOT NULL,
        raw_json TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        timestamp TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}'
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, source UNINDEXED, role UNINDEXED, title, content, search_text, tokenize='unicode61');
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, tier TEXT NOT NULL, block TEXT NOT NULL, key TEXT NOT NULL,
        content TEXT NOT NULL, observed_at TEXT NOT NULL, observed_at_ms INTEGER NOT NULL,
        retired_at TEXT, reason TEXT, source TEXT, pinned INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE memories_fts USING fts5(memory_id UNINDEXED, tier UNINDEXED, block UNINDEXED, key, content, search_text, tokenize='unicode61');
    `);
    rawDb
      .prepare("INSERT INTO archive_meta VALUES ('schema_version', '1')")
      .run();
    rawDb
      .prepare(
        "INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "hot:decisions:mem-arch",
        "hot",
        "decisions",
        "mem-arch",
        "采用 alma-memory 热冷分层架构。",
        "2026-12-10T09:00:00Z",
        Date.parse("2026-12-10T09:00:00Z"),
        null,
        null,
        "t2/m1",
        0,
      );
    rawDb
      .prepare(
        "INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "archive:decisions:mem-arch:0",
        "archive",
        "decisions",
        "mem-arch",
        "使用旧版单文件 alma-memory-distill。",
        "2026-12-08T01:00:00Z",
        Date.parse("2026-12-08T01:00:00Z"),
        "2026-12-10T09:00:00Z",
        "superseded by mem-arch",
        "t1/m1",
        0,
      );
    rawDb
      .prepare(
        "INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "archive:decisions:sunk-ok:0",
        "archive",
        "decisions",
        "sunk-ok",
        "冷层继续使用 alma-memory SQLite FTS5。",
        "2026-12-07T01:00:00Z",
        Date.parse("2026-12-07T01:00:00Z"),
        "2026-12-09T01:00:00Z",
        "demoted (budget)",
        null,
        0,
      );
    rawDb.exec(
      "INSERT INTO memories_fts (memory_id, tier, block, key, content, search_text) SELECT id, tier, block, key, content, key || ' ' || content FROM memories;",
    );
    rawDb.close();

    // 2. Opening with openColdDb migrates v1 -> v2 seamlessly in-place.
    const db = openColdDb(archiveDbPath);
    try {
      const schemaVer = db.prepare("SELECT value FROM archive_meta WHERE key = 'schema_version'").get();
      assert.equal(schemaVer.value, "2");

      // activeOnly isolates out superseded archive entry while keeping active hot + uncontradicted demoted entry!
      const activeOnly = queryColdMemories(db, {
        query: "alma-memory",
        activeOnly: true,
        now: new Date("2026-12-11T00:00:00Z"),
      });
      assert.deepEqual(
        activeOnly.map((r) => r.id).sort(),
        ["archive:decisions:sunk-ok:0", "hot:decisions:mem-arch"],
      );

      // Point-in-time `asOf: "2026-12-09"` returns the v1 decision valid on Dec 9, NOT the Dec 10 replacement!
      const asOfDec9 = queryColdMemories(db, {
        query: "alma-memory",
        asOf: "2026-12-09",
      });
      assert.ok(asOfDec9.some((r) => r.id === "archive:decisions:mem-arch:0"));
      assert.equal(asOfDec9.some((r) => r.id === "hot:decisions:mem-arch"), false);
    } finally {
      db.close();
    }
  });
});

test("direct file-path/project lookup, Alma metadata cwd extraction, and virtual log filesystem (obelisk.fs)", () => {
  withTempDir((tmp) => {
    const almaDir = path.join(tmp, "alma");
    const stateDir = path.join(tmp, "state");
    const obeliskDbPath = path.join(tmp, "obelisk.sqlite");
    fs.mkdirSync(almaDir);

    // 1. Seed Alma DB with workspace cwd in chat_threads.metadata JSON.
    const almaDbPath = path.join(almaDir, "chat_threads.db");
    const almaDb = createAlmaDb(almaDbPath, { walMode: false });
    almaDb
      .prepare(
        `INSERT INTO chat_threads (id, title, metadata, created_at, updated_at, is_incognito, is_generating)
         VALUES (?, ?, ?, ?, ?, 0, 0)`,
      )
      .run(
        "alma-fs-1",
        "优化 hot-store 有效区间",
        JSON.stringify({ cwd: "/home/lynimbus/workspace/alma.nix", gitBranch: "main" }),
        "2026-12-10T08:00:00.000Z",
        "2026-12-10T08:05:00.000Z",
      );
    insertMsg(almaDb, "af0", "alma-fs-1", "2026-12-10T08:00:00.000Z", "user", [
      { type: "text", text: "检查一下 hot-store.mjs 的归档逻辑。" },
    ]);
    insertMsg(almaDb, "af1", "alma-fs-1", "2026-12-10T08:02:00.000Z", "assistant", [
      { type: "text", text: "已在 pkgs/alma-memory/default.nix 和 hot-store.mjs 补齐测试。" },
    ]);
    insertMsg(almaDb, "af2", "alma-fs-1", "2026-12-10T08:05:00.000Z", "user", [
      { type: "text", text: "另外检查下 src 目录下其他文件。" },
    ]);

    almaDb
      .prepare(
        `INSERT INTO chat_threads (id, title, metadata, created_at, updated_at, is_incognito, is_generating)
         VALUES (?, ?, ?, ?, ?, 0, 0)`,
      )
      .run(
        "alma-backup-1",
        "备份打包",
        JSON.stringify({ cwd: "/home/lynimbus/workspace/other-repo" }),
        "2026-12-11T09:00:00.000Z",
        "2026-12-11T09:02:00.000Z",
      );
    insertMsg(almaDb, "ab0", "alma-backup-1", "2026-12-11T09:00:00.000Z", "user", [
      { type: "text", text: "修改了 pkgs/alma-backup/default.nix 的构建参数。" },
    ]);
    insertMsg(almaDb, "ab1", "alma-backup-1", "2026-12-11T09:02:00.000Z", "assistant", [
      { type: "text", text: "确认 src 目录权限正常。" },
    ]);
    almaDb.close();

    const cfg = resolveConfig({ ignoreConfigFile: true, almaDir, stateDir, cold: { obeliskDbPath } });
    const archived = runArchive(cfg);
    assert.equal(archived.messagesInserted, 5);

    // 2. Seed federated external Obelisk DB with another session under alma.nix.
    const odb = new DatabaseSync(obeliskDbPath);
    odb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, cwd TEXT, git_branch TEXT, started_at TEXT, ended_at TEXT);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
    `);
    odb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        "claude-fs-1",
        "claude",
        "Selector 调优",
        "/home/lynimbus/workspace/alma.nix",
        "main",
        "2026-12-10T12:00:00Z",
        "2026-12-10T12:05:00Z",
      );
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("cf0", "claude-fs-1", "user", "查看 src/hot-store.mjs 和 selector.mjs 的冲突隔离。", "2026-12-10T12:00:00Z");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("cf1", "claude-fs-1", "assistant", "已验证 selector.mjs 不会混入旧结论。", "2026-12-10T12:05:00Z");
    odb.exec("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;");
    odb.close();

    const api = createObeliskQueryApi(cfg.archiveDbPath, { obeliskDbPath });

    // 3. Full file-path query (`pkgs/alma-memory/src/hot-store.mjs`) matches messages mentioning `hot-store.mjs`
    //    and NEVER false-matches unrelated messages containing only generic `src`!
    const pathQueryHits = api.search("pkgs/alma-memory/src/hot-store.mjs", { before: 0, after: 0 });
    assert.ok(pathQueryHits.length >= 2);
    assert.equal(pathQueryHits.some((h) => h.match.message_id === "ab1"), false);

    // 4. Direct `--file` filter on generic filename with parent dir (`pkgs/alma-memory/default.nix`)
    //    matches `alma-memory/default.nix` and does NOT false-match `pkgs/alma-backup/default.nix`!
    const genericFileHits = api.search("", { file: "pkgs/alma-memory/default.nix", before: 0, after: 0 });
    assert.equal(genericFileHits.length, 1);
    assert.equal(genericFileHits[0].match.message_id, "af1");

    // 5. Project filter restricts federated results to `alma.nix` only.
    const projSessions = api.sessions({ project: "alma.nix" });
    assert.deepEqual(
      projSessions.map((s) => s.id).sort(),
      ["alma-fs-1", "claude-fs-1"],
    );

    // 6. Virtual log filesystem navigation & direct session file reading with `#L` turn range & `grep`.
    const rootDir = api.fs("/");
    assert.equal(rootDir.kind, "dir");
    assert.ok(rootDir.entries.some((e) => e.path === "/dates/2026-12-10"));

    const dec10Dir = api.fs("/dates/2026-12-10");
    assert.equal(dec10Dir.kind, "dir");
    assert.equal(dec10Dir.entries.length, 2);
    assert.ok(dec10Dir.entries.some((e) => e.path === "/dates/2026-12-10/alma/alma-fs-1.md"));
    assert.ok(dec10Dir.entries.some((e) => e.path === "/dates/2026-12-10/obelisk:claude/claude-fs-1.md"));

    const projDir = api.fs("/projects/alma.nix", { file: "selector.mjs" });
    assert.equal(projDir.kind, "dir");
    assert.equal(projDir.entries.length, 1);
    assert.equal(projDir.entries[0].session_id, "claude-fs-1");

    // Direct cat with `#L0-L1` turn range anchor.
    const catRange = api.fs("/dates/2026-12-10/alma/alma-fs-1.md#L0-L1");
    assert.equal(catRange.kind, "file");
    assert.equal(catRange.session.project, "/home/lynimbus/workspace/alma.nix");
    assert.equal(catRange.messages.length, 2);
    assert.deepEqual(
      catRange.messages.map((m) => m.turn_index),
      [0, 1],
    );
    assert.match(catRange.markdown, /\[#0 2026-12-10T08:00:00\.000Z\] user:/);

    // Intra-session grep & role slicing.
    const catGrep = api.fs("alma-fs-1", { grep: "default.nix", role: "assistant" });
    assert.equal(catGrep.kind, "file");
    assert.equal(catGrep.messages.length, 1);
    assert.equal(catGrep.messages[0].message_id, "af1");
  });
});
