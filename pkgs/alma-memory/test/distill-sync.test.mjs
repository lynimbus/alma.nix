import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { resolveConfig } from "../src/config.mjs";
import { callHotDistillApi, mergeHotPatches } from "../src/distill.mjs";
import { MemoryValidationError } from "../src/errors.mjs";
import { getMemoryHistory } from "../src/git-store.mjs";
import { createEmptyHotState, loadHotState } from "../src/hot-store.mjs";
import { loadStateFile, migrateLegacyMemory, runSync } from "../src/service.mjs";

function createSampleAlmaDb(dbPath) {
  const db = new DatabaseSync(dbPath);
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
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function insertThreadAndMsgs(db, threadId, title, msgs) {
  db.prepare(
    `INSERT OR REPLACE INTO chat_threads (id, title, created_at, updated_at, is_incognito, is_generating)
     VALUES (?, ?, ?, ?, 0, 0)`,
  ).run(threadId, title, msgs[0].createdAt, msgs[msgs.length - 1].createdAt);

  for (const m of msgs) {
    db.prepare(
      `INSERT INTO chat_messages (id, thread_id, message, timestamp, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      m.id,
      threadId,
      JSON.stringify({ id: m.id, role: m.role, parts: [{ type: "text", text: m.text }] }),
      m.createdAt,
      m.createdAt,
      m.createdAt,
    );
  }
}

async function withTempEnv(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alma-mem-sync-test-"));
  try {
    const almaDir = path.join(root, "alma");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(almaDir, { recursive: true });
    const dbPath = path.join(almaDir, "chat_threads.db");
    const db = createSampleAlmaDb(dbPath);
    insertThreadAndMsgs(db, "t1", "架构迁移", [
      { id: "m1", role: "user", createdAt: "2026-12-09T09:00:00Z", text: "目前用 alma-memory-distill。" },
      { id: "m2", role: "assistant", createdAt: "2026-12-09T09:01:00Z", text: "收到，记录当前方案。" },
    ]);
    db.close();

    const cfg = resolveConfig({ ignoreConfigFile: true, almaDir, stateDir });
    return await fn({ root, cfg, dbPath });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("runSync dry-run previews without creating files, archive DB, git repo, or state cursor", async () => {
  await withTempEnv(async ({ cfg }) => {
    const res = await runSync(cfg, {
      fullHistory: true,
      dryRun: true,
      now: new Date("2026-12-09T10:00:00Z"),
      callApi: async () => ({
        upserts: [
          {
            block: "decisions",
            key: "mem-engine",
            content: "当前使用 alma-memory-distill。",
            observed_at: "2026-12-09T09:00:00Z",
          },
        ],
        retire: [],
      }),
    });

    assert.equal(res.archive.dryRun, true);
    assert.equal(res.archive.messagesFound, 2);
    assert.equal(res.distill.dryRun, true);
    assert.match(res.distill.compiledPreview, /当前使用 alma-memory-distill/);
    assert.equal(fs.existsSync(cfg.archiveDbPath), false);
    assert.equal(fs.existsSync(cfg.compiledMemoryPath), false);
    assert.equal(fs.existsSync(cfg.statePath), false);
    assert.equal(fs.existsSync(path.join(cfg.memoryDir, ".git")), false);
  });
});

test("runSync indexes cold archive, distills hot blocks, overrides across incremental runs, and preserves cursor on API error", async () => {
  await withTempEnv(async ({ cfg, dbPath }) => {
    // Run 1: initial archive + distill
    const r1 = await runSync(cfg, {
      fullHistory: true,
      now: new Date("2026-12-09T10:00:00Z"),
      callApi: async () => ({
        upserts: [
          {
            block: "decisions",
            key: "mem-engine",
            content: "第一阶段仍使用 alma-memory-distill。",
            observed_at: "2026-12-09T09:00:00Z",
            source: "t1/m1",
          },
        ],
        retire: [],
      }),
    });

    assert.equal(r1.archive.messagesInserted, 2);
    assert.equal(r1.distill.changed, true);
    assert.equal(r1.distill.git.committed, true);
    assert.match(fs.readFileSync(cfg.compiledMemoryPath, "utf8"), /第一阶段仍使用 alma-memory-distill/);

    // Insert new conversation messages stating the migration decision.
    const db = new DatabaseSync(dbPath);
    insertThreadAndMsgs(db, "t2", "切换到热冷分层", [
      { id: "m3", role: "user", createdAt: "2026-12-10T09:00:00Z", text: "今天正式切到 alma-memory 热冷分层架构。" },
    ]);
    db.close();

    // Run 2 fails during LLM validation -> cold archive advances, distill cursor does NOT advance!
    const stateBeforeFail = loadStateFile(cfg.statePath);
    await assert.rejects(
      () =>
        runSync(cfg, {
          now: new Date("2026-12-10T09:10:00Z"),
          callApi: async () => {
            throw new MemoryValidationError("simulated bad json");
          },
        }),
      MemoryValidationError,
    );

    const stateAfterFail = loadStateFile(cfg.statePath);
    assert.equal(stateAfterFail.archive_cursor.message_id, "m3");
    assert.equal(stateAfterFail.distill_cursor.message_id, stateBeforeFail.distill_cursor.message_id);

    // Run 3 succeeds and overrides the old decision using the seen existing hot state!
    let sawCurrentBlockInPrompt = false;
    const r3 = await runSync(cfg, {
      now: new Date("2026-12-10T09:15:00Z"),
      callApi: async (transcript, currentHot) => {
        sawCurrentBlockInPrompt = currentHot.hot.decisions.entries.some((e) => e.key === "mem-engine");
        assert.match(transcript, /今天正式切到 alma-memory/);
        assert.doesNotMatch(transcript, /目前用 alma-memory-distill/);
        return {
          upserts: [
            {
              block: "decisions",
              key: "mem-engine",
              content: "已切换至 alma-memory 热冷分层架构。",
              observed_at: "2026-12-10T09:00:00Z",
              source: "t2/m3",
            },
          ],
          retire: [],
        };
      },
    });

    assert.equal(sawCurrentBlockInPrompt, true);
    assert.equal(r3.archive.messagesInserted, 0);
    assert.equal(r3.distill.summary.overridden.length, 1);

    const hot = loadHotState(cfg.memoryDir);
    assert.equal(hot.hot.decisions.entries.length, 1);
    assert.match(hot.hot.decisions.entries[0].content, /已切换至 alma-memory/);
    assert.equal(hot.archive.decisions.entries.length, 1);
    assert.equal(getMemoryHistory(cfg.memoryDir).length, 2);
  });
});

test("callHotDistillApi executes HTTP fetch, handles response_format fallback, and retries invalid JSON once", async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, "group/all-fast-pool");
      if (hits === 1) {
        // Simulate provider rejecting response_format
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unsupported response_format" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (hits === 2) {
        // First valid HTTP response has invalid JSON content -> triggers validation retry
        res.end(JSON.stringify({ choices: [{ message: { content: "not-json" } }] }));
      } else {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    upserts: [
                      {
                        block: "preferences",
                        key: "concise-reply",
                        content: "回复保持简洁直给。",
                        observed_at: "2026-12-10T09:00:00Z",
                      },
                    ],
                    retire: [],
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
    const patch = await callHotDistillApi(
      "### Session: Test (t1)\n[2026-12-10T09:00:00Z | t1/m1] user: 回复简洁一点",
      createEmptyHotState(),
      {
        apiUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
        retries: 1,
      },
    );
    assert.equal(hits, 3);
    assert.equal(patch.upserts.length, 1);
    assert.equal(patch.upserts[0].key, "concise-reply");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("migrateLegacyMemory backs up monolithic MEMORY.md, imports blocks, and commits to Git", async () => {
  await withTempEnv(async ({ cfg }) => {
    fs.writeFileSync(
      cfg.compiledMemoryPath,
      "# 长期记忆\n\n## 1. 背景\n- 运行 NixOS。\n\n## 2. 偏好\n- 喜欢纯文本。\n",
      "utf8",
    );

    const res = migrateLegacyMemory(cfg, { now: new Date("2026-12-10T09:00:00Z") });
    assert.equal(res.skipped, false);
    assert.equal(res.importedCount, 2);
    assert.equal(fs.existsSync(res.backupPath), true);
    assert.equal(res.git.committed, true);
    assert.match(fs.readFileSync(cfg.compiledMemoryPath, "utf8"), /<memory_blocks>/);

    // Second migration attempt skips cleanly.
    const res2 = migrateLegacyMemory(cfg);
    assert.equal(res2.skipped, true);
  });
});

test("working_state distills with 72h window prompt, rolls over across syncs, and auto-expires without archiving", async () => {
  await withTempEnv(async ({ cfg, dbPath }) => {
    // Run 1: initial sync populates both slow decisions and rolling working_state.
    let capturedOpts = null;
    const r1 = await runSync(cfg, {
      fullHistory: true,
      now: new Date("2026-12-09T10:00:00Z"),
      callApi: async (_transcript, _workingHot, opts) => {
        capturedOpts = opts;
        return {
          upserts: [
            {
              block: "decisions",
              key: "mem-engine",
              content: "持续演进 alma-memory 热冷分层架构。",
              observed_at: "2026-12-09T09:00:00Z",
            },
          ],
          retire: [],
          working_state: [
            {
              key: "mainline-1",
              content: "主线：调研 Hermes Agent 增强点并规划落地。",
              observed_at: "2026-12-09T09:01:00Z",
              source: "t1/m2",
            },
          ],
        };
      },
    });

    assert.equal(r1.distill.changed, true);
    assert.equal(r1.distill.summary.workingStateUpdated, true);
    assert.equal(capturedOpts.workingStateTtlHours, 72);
    assert.equal(capturedOpts.workingStateLimitChars, 600);
    assert.equal(fs.existsSync(path.join(cfg.memoryDir, "system", "working_state.md")), true);
    assert.equal(fs.existsSync(path.join(cfg.memoryDir, "archive", "working_state.md")), false);
    assert.match(fs.readFileSync(cfg.compiledMemoryPath, "utf8"), /调研 Hermes Agent/);

    // Run 2 (24h later): new dialogue rolls working_state forward; old working_state entry is overwritten without archiving.
    const db = new DatabaseSync(dbPath);
    insertThreadAndMsgs(db, "t2", "推进落地", [
      { id: "m3", role: "user", createdAt: "2026-12-10T09:00:00Z", text: "已经开始实现 working_state，目前卡在 cron 参数检查。" },
    ]);
    db.close();

    let sawPrevWorkingState = false;
    const r2 = await runSync(cfg, {
      now: new Date("2026-12-10T10:00:00Z"),
      callApi: async (_transcript, currentHot) => {
        sawPrevWorkingState = currentHot.hot.working_state.entries.some((e) => e.key === "mainline-1");
        return {
          upserts: [],
          retire: [],
          working_state: [
            {
              key: "mainline-2",
              content: "主线：落地 working_state；卡点：确认 cron update 参数。",
              observed_at: "2026-12-10T09:00:00Z",
              source: "t2/m3",
            },
          ],
        };
      },
    });

    assert.equal(sawPrevWorkingState, true);
    assert.equal(r2.distill.changed, true);
    const hot2 = loadHotState(cfg.memoryDir);
    assert.deepEqual(
      hot2.hot.working_state.entries.map((e) => e.key),
      ["mainline-2"],
    );
    assert.equal(hot2.hot.decisions.entries.length, 1);
    assert.equal(hot2.archive.decisions.entries.length, 0);

    // Run 3 (4 days later, >72h, zero new messages): LLM is NOT called, working_state auto-expires, slow blocks remain intact.
    let apiCalledOnExpire = false;
    const r3 = await runSync(cfg, {
      now: new Date("2026-12-14T10:00:00Z"),
      callApi: async () => {
        apiCalledOnExpire = true;
        return { upserts: [], retire: [], working_state: null };
      },
    });

    assert.equal(apiCalledOnExpire, false);
    assert.equal(r3.distill.changed, true);
    assert.equal(r3.distill.summary.workingStateUpdated, true);
    const hot3 = loadHotState(cfg.memoryDir);
    assert.equal(hot3.hot.working_state.entries.length, 0);
    assert.equal(hot3.hot.decisions.entries.length, 1);
    assert.equal(fs.existsSync(path.join(cfg.memoryDir, "archive", "working_state.md")), false);
    assert.match(fs.readFileSync(cfg.compiledMemoryPath, "utf8"), /暂无近 72 小时动态状态/);
  });
});

test("callHotDistillApi sends 72h rolling window context and mergeHotPatches keeps latest working_state snapshot", async () => {
  let receivedPrompt = "";
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      receivedPrompt = parsed.messages[1].content;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  upserts: [],
                  retire: [],
                  working_state: [
                    {
                      key: "focus-now",
                      content: "主线：验证 working_state 提炼接口。",
                      observed_at: "2026-12-10T08:30:00Z",
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    const patch = await callHotDistillApi(
      "### Session: Test (t1)\n[2026-12-10T08:30:00Z | t1/m1] user: 今天在调 working_state",
      createEmptyHotState(),
      {
        apiUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
        now: new Date("2026-12-10T09:00:00Z"),
        workingStateTtlHours: 72,
        workingStateLimitChars: 600,
      },
    );
    assert.match(receivedPrompt, /2026-12-10T09:00:00Z/);
    assert.match(receivedPrompt, /2026-12-07T09:00:00Z/);
    assert.match(receivedPrompt, /working_state/);
    assert.equal(patch.working_state.length, 1);
    assert.equal(patch.working_state[0].key, "focus-now");

    const merged = mergeHotPatches([
      { upserts: [], retire: [], working_state: [{ key: "old", content: "old", observed_at: "2026-12-10T01:00:00Z" }] },
      { upserts: [], retire: [], working_state: [{ key: "new", content: "new", observed_at: "2026-12-10T08:00:00Z" }] },
      { upserts: [], retire: [], working_state: null },
    ]);
    assert.deepEqual(
      merged.working_state.map((e) => e.key),
      ["new"],
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
