import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  DistillValidationError,
  atomicWriteText,
  callDistillApi,
  chunkMessagesForPrompt,
  fetchIncrementalMessages,
  main,
  mergeMemoryMarkdown,
  parseAndValidateResponse,
  parseCliArgs,
  saveState,
  withReadonlyDb,
} from "./alma-memory-distill.mjs";

function createSampleDb(dbPath, { walMode = true } = {}) {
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
     VALUES (?, ?, '2026-12-07T01:00:00.000Z', '2026-12-07T02:00:00.000Z', ?, ?)`,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alma-distill-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alma-distill-test-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("readonly schema read, query_only enforcement, and noise filtering", () => {
  withTempDir((tmp) => {
    const dbPath = path.join(tmp, "chat_threads.db");
    const db = createSampleDb(dbPath, { walMode: true });
    insertThread(db, "t1", "日常开发");
    insertThread(db, "t_incog", "隐私窗口", { isIncognito: 1 });
    insertThread(db, "t_hb", "💓 Heartbeat");
    insertThread(db, "t_gen", "进行中", { isGenerating: 1 });

    insertMsg(db, "m1", "t1", "2026-12-07T01:00:00.000Z", "user", [
      { type: "text", text: "<system-reminder>secret</system-reminder>今天把 alma.nix 迁移出来了" },
    ]);
    insertMsg(db, "m2", "t1", "2026-12-07T01:01:00.000Z", "assistant", [
      { type: "step-start" },
      { type: "reasoning", text: "internal thought" },
      { type: "tool-bash", output: "x".repeat(10000) },
      { type: "text", text: "已完成 Node 24 改写并验证。" },
    ]);
    insertMsg(db, "m3", "t_incog", "2026-12-07T01:02:00.000Z", "user", [
      { type: "text", text: "不应该读取隐私会话" },
    ]);
    insertMsg(db, "m4", "t_hb", "2026-12-07T01:03:00.000Z", "user", [
      { type: "text", text: "Read HEARTBEAT.md if it exists..." },
    ]);
    insertMsg(db, "m5", "t_hb", "2026-12-07T01:04:00.000Z", "assistant", [
      { type: "text", text: "HEARTBEAT_OK" },
    ]);
    insertMsg(db, "m6", "t_gen", "2026-12-07T01:05:00.000Z", "assistant", [
      { type: "text", text: "half streamed" },
    ]);
    db.close();

    const mtimeBefore = fs.statSync(dbPath).mtimeNs;
    const { messages, newCursor } = withReadonlyDb(dbPath, (roDb) => {
      assert.throws(() => {
        roDb.exec("DELETE FROM chat_threads");
      });
      return fetchIncrementalMessages(roDb, null, {
        initialLookbackDays: 0,
        tzOffsetMinutes: 0,
      });
    });

    assert.equal(fs.statSync(dbPath).mtimeNs, mtimeBefore);
    assert.deepEqual(
      messages.map((m) => m.message_id),
      ["m1", "m2"],
    );
    assert.equal(messages[0].text, "今天把 alma.nix 迁移出来了");
    assert.equal(messages[1].text, "已完成 Node 24 改写并验证。");
    assert.deepEqual(newCursor, { created_at: "2026-12-07T01:04:00.000Z", message_id: "m5" });
  });
});

test("readonly fallback works on a read-only directory", () => {
  withTempDir((tmp) => {
    const roDir = path.join(tmp, "ro");
    fs.mkdirSync(roDir);
    const dbPath = path.join(roDir, "chat_threads.db");
    const db = createSampleDb(dbPath, { walMode: true });
    insertThread(db, "t1", "Test");
    insertMsg(db, "m1", "t1", "2026-12-07T01:00:00.000Z", "user", [{ type: "text", text: "hello" }]);
    db.close();

    fs.chmodSync(roDir, 0o555);
    try {
      const { messages } = withReadonlyDb(dbPath, (roDb) =>
        fetchIncrementalMessages(roDb, null, { initialLookbackDays: 0 }),
      );
      assert.equal(messages.length, 1);
      assert.equal(messages[0].text, "hello");
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  });
});

test("rolling 7-day window prunes entries older than 7 days and preserves structure", () => {
  const existing = `# 长期记忆与背景档案

## 1. 技术兴趣与系统折腾史
- 当前环境：NixOS + Fish。

## 近 7 天动态摘要

### 2026-12-06
- 修复了打包脚本。

### 2026-11-30
- 应该被裁剪掉的七天前旧条目。

### 2026-11-28
- 更早的旧条目。
`;
  const payload = {
    daily_summaries: {
      "2026-12-07": ["搭建独立 alma.nix 仓库"],
      "2026-12-06": ["修复了打包脚本。", "完成 NixOS 模块清理"],
    },
    long_term_profile_updates: [
      { section: "1. 技术兴趣与系统折腾史", fact: "Alma 相关打包独立迁至 alma.nix。" },
    ],
    daily_log_bullets: null,
  };

  const merged = mergeMemoryMarkdown(existing, payload, {
    referenceDate: "2026-12-07",
    rollingDays: 7,
  });

  assert.match(merged, /## 1\. 技术兴趣与系统折腾史/);
  assert.match(merged, /- Alma 相关打包独立迁至 alma\.nix。/);
  assert.match(merged, /### 2026-12-07/);
  assert.match(merged, /- 搭建独立 alma\.nix 仓库/);
  assert.match(merged, /### 2026-12-06/);
  assert.equal(merged.split("修复了打包脚本。").length - 1, 1);
  assert.doesNotMatch(merged, /2026-11-30/);
  assert.doesNotMatch(merged, /2026-11-28/);
});

test("budget truncation trims oldest rolling bullets first and respects limits", () => {
  const existing = "# 档案\n\n## 1. 核心\n- 固定记录\n";
  const payload = {
    daily_summaries: {
      "2026-12-07": ["最新事实 A", "最新事实 B"],
      "2026-12-03": ["较旧事实 C".repeat(10), "较旧事实 D".repeat(10)],
    },
    long_term_profile_updates: null,
    daily_log_bullets: null,
  };

  const merged = mergeMemoryMarkdown(existing, payload, {
    referenceDate: "2026-12-07",
    maxRollingChars: 90,
    maxRollingLines: 8,
    maxTotalChars: 200,
    maxTotalLines: 20,
  });

  assert.ok(merged.length <= 200);
  assert.ok(merged.split("\n").length <= 20);
  assert.match(merged, /- 固定记录/);
  assert.match(merged, /最新事实 A/);
  assert.doesNotMatch(merged, /较旧事实 D/);
});

test("chunkMessagesForPrompt splits oversized single threads cleanly", () => {
  const msgs = [
    {
      message_id: "1",
      thread_id: "t1",
      thread_title: "Long",
      role: "user",
      created_at: "2026-12-07T01:00:00.000Z",
      local_date: "2026-12-07",
      local_hhmm: "10:00",
      text: "A".repeat(120),
    },
    {
      message_id: "2",
      thread_id: "t1",
      thread_title: "Long",
      role: "assistant",
      created_at: "2026-12-07T01:01:00.000Z",
      local_date: "2026-12-07",
      local_hhmm: "10:01",
      text: "B".repeat(120),
    },
  ];
  const chunks = chunkMessagesForPrompt(msgs, 180);
  assert.equal(chunks.length, 2);
  assert.match(chunks[0], /A{20}/);
  assert.match(chunks[1], /\(cont\.\)/);
  assert.match(chunks[1], /B{20}/);
});

function setupEnv(root) {
  const almaDir = path.join(root, "alma");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(almaDir);
  const dbPath = path.join(almaDir, "chat_threads.db");
  const memoryPath = path.join(almaDir, "MEMORY.md");
  fs.writeFileSync(memoryPath, "# 记忆\n\n## 1. 基础\n- 原有内容\n", "utf8");

  const db = createSampleDb(dbPath, { walMode: false });
  insertThread(db, "t1", "项目推进");
  insertMsg(db, "m1", "t1", "2026-12-07T01:00:00.000Z", "user", [{ type: "text", text: "测试记忆提炼" }]);
  insertMsg(db, "m2", "t1", "2026-12-07T01:01:00.000Z", "assistant", [{ type: "text", text: "好的" }]);
  db.close();

  return { almaDir, stateDir, memoryPath };
}

test("dry-run previews changes without writing MEMORY.md, snapshots, or cursor", async () => {
  await withTempDirAsync(async (root) => {
    const { almaDir, stateDir, memoryPath } = setupEnv(root);
    const beforeMemory = fs.readFileSync(memoryPath, "utf8");

    const rc = await main(
      ["--alma-dir", almaDir, "--state-dir", stateDir, "--full-history", "--dry-run"],
      {
        referenceDate: "2026-12-07",
        callApi: async () => ({
          daily_summaries: { "2026-12-07": ["完成 dry-run 测试"] },
          long_term_profile_updates: null,
          daily_log_bullets: null,
        }),
      },
    );

    assert.equal(rc, 0);
    assert.equal(fs.readFileSync(memoryPath, "utf8"), beforeMemory);
    assert.equal(fs.existsSync(path.join(stateDir, "state.json")), false);
    assert.equal(fs.existsSync(path.join(stateDir, "snapshots")), false);
  });
});

test("invalid JSON or API failure never advances cursor or corrupts MEMORY.md", async () => {
  await withTempDirAsync(async (root) => {
    const { almaDir, stateDir, memoryPath } = setupEnv(root);
    const beforeMemory = fs.readFileSync(memoryPath, "utf8");

    saveState(path.join(stateDir, "state.json"), { created_at: "2026-12-07T00:00:00.000Z", message_id: "m0" }, 0);
    const beforeState = fs.readFileSync(path.join(stateDir, "state.json"), "utf8");

    const rc = await main(["--alma-dir", almaDir, "--state-dir", stateDir], {
      callApi: async () => {
        throw new DistillValidationError("bad json");
      },
    });

    assert.equal(rc, 1);
    assert.equal(fs.readFileSync(memoryPath, "utf8"), beforeMemory);
    assert.equal(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"), beforeState);
  });
});

test("successful run snapshots MEMORY.md, writes atomically, advances cursor, and skips subsequent no-op", async () => {
  await withTempDirAsync(async (root) => {
    const { almaDir, stateDir, memoryPath } = setupEnv(root);

    const rc = await main(
      ["--alma-dir", almaDir, "--state-dir", stateDir, "--full-history", "--write-daily-log"],
      {
        referenceDate: "2026-12-07",
        callApi: async () => ({
          daily_summaries: { "2026-12-07": ["确认增量提炼成功"] },
          long_term_profile_updates: null,
          daily_log_bullets: { "2026-12-07": ["跑通 node --test 单元测试"] },
        }),
      },
    );

    assert.equal(rc, 0);
    const updated = fs.readFileSync(memoryPath, "utf8");
    assert.match(updated, /原有内容/);
    assert.match(updated, /确认增量提炼成功/);

    const snapshots = fs
      .readdirSync(path.join(stateDir, "snapshots"))
      .filter((name) => name.startsWith("MEMORY.md.") && name.endsWith(".bak"));
    assert.equal(snapshots.length, 1);
    const snapText = fs.readFileSync(path.join(stateDir, "snapshots", snapshots[0]), "utf8");
    assert.match(snapText, /原有内容/);
    assert.doesNotMatch(snapText, /确认增量提炼成功/);

    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    assert.equal(state.last_message_id, "m2");
    assert.equal(state.last_distilled_count, 2);

    const dailyFile = path.join(almaDir, "memory", "2026-12-07.md");
    assert.equal(fs.existsSync(dailyFile), true);
    assert.match(fs.readFileSync(dailyFile, "utf8"), /跑通 node --test 单元测试/);

    // Subsequent run with no new messages must not call API.
    const rc2 = await main(["--alma-dir", almaDir, "--state-dir", stateDir], {
      callApi: async () => {
        throw new Error("should not call API when no new messages exist");
      },
    });
    assert.equal(rc2, 0);
  });
});

test("incremental cursor picks up only newly inserted messages", async () => {
  await withTempDirAsync(async (root) => {
    const { almaDir, stateDir } = setupEnv(root);

    const rc1 = await main(["--alma-dir", almaDir, "--state-dir", stateDir, "--full-history"], {
      referenceDate: "2026-12-07",
      callApi: async () => ({
        daily_summaries: { "2026-12-07": ["第一批"] },
        long_term_profile_updates: null,
        daily_log_bullets: null,
      }),
    });
    assert.equal(rc1, 0);

    const db = new DatabaseSync(path.join(almaDir, "chat_threads.db"));
    insertMsg(db, "m3", "t1", "2026-12-07T02:00:00.000Z", "user", [{ type: "text", text: "新增一条" }]);
    db.close();

    const seenTranscripts = [];
    const rc2 = await main(["--alma-dir", almaDir, "--state-dir", stateDir], {
      referenceDate: "2026-12-07",
      callApi: async (transcript) => {
        seenTranscripts.push(transcript);
        return {
          daily_summaries: { "2026-12-07": ["第二批"] },
          long_term_profile_updates: null,
          daily_log_bullets: null,
        };
      },
    });
    assert.equal(rc2, 0);
    assert.equal(seenTranscripts.length, 1);
    assert.match(seenTranscripts[0], /新增一条/);
    assert.doesNotMatch(seenTranscripts[0], /测试记忆提炼/);
  });
});

test("atomicWriteText cleans up temp file when renameSync fails", () => {
  withTempDir((tmp) => {
    const target = path.join(tmp, "MEMORY.md");
    fs.writeFileSync(target, "original", "utf8");
    assert.throws(() => {
      atomicWriteText(target, "new-content", {
        renameSync: () => {
          throw new Error("disk full");
        },
      });
    }, /disk full/);
    assert.equal(fs.readFileSync(target, "utf8"), "original");
    assert.deepEqual(fs.readdirSync(tmp), ["MEMORY.md"]);
  });
});

test("parseAndValidateResponse rejects invalid JSON and bad schemas", () => {
  assert.throws(() => parseAndValidateResponse("not json at all"), DistillValidationError);
  assert.throws(() => parseAndValidateResponse('{"daily_summaries": {"2026-02-30": ["x"]}}'), DistillValidationError);
  assert.throws(
    () => parseAndValidateResponse('{"daily_summaries": {}, "long_term_profile_updates": "invalid"}'),
    DistillValidationError,
  );

  const parsed = parseAndValidateResponse(
    '{"daily_summaries": {"2026-12-07": ["- 要点一"]}, "long_term_profile_updates": null}',
  );
  assert.deepEqual(parsed.daily_summaries, { "2026-12-07": ["要点一"] });
  assert.equal(parsed.long_term_profile_updates, null);
});

test("parseCliArgs parses numeric and boolean options", () => {
  const opts = parseCliArgs(["--dry-run", "--model", "custom/model", "--max-total-chars", "8000"]);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.model, "custom/model");
  assert.equal(opts.maxTotalChars, 8000);
});

test("callDistillApi executes real HTTP fetch and retries invalid JSON once", async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, "group/all-fast-pool");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (hits === 1) {
        res.end(JSON.stringify({ choices: [{ message: { content: "broken-json" } }] }));
      } else {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    daily_summaries: { "2026-12-07": ["HTTP 集成测试通过"] },
                    long_term_profile_updates: null,
                    daily_log_bullets: null,
                  }),
                },
              },
            ],
          }),
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    const result = await callDistillApi("### Thread: Test\n[2026-12-07 10:00] user: hi", {
      apiUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
      retries: 1,
    });
    assert.equal(hits, 2);
    assert.deepEqual(result.daily_summaries, { "2026-12-07": ["HTTP 集成测试通过"] });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
