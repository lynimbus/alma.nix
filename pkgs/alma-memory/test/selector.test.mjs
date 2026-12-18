import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createObeliskQueryApi, ingestIntoColdArchive, withColdDb } from "../src/cold-store.mjs";
import { resolveConfig } from "../src/config.mjs";
import {
  buildCandidateId,
  buildCandidateManifest,
  callColdMemorySelectorApi,
  searchColdWithSelector,
  selectColdHitsHeuristic,
  selectRelevantColdHits,
  selectRelevantStructuredMemories,
} from "../src/selector.mjs";

function makeHit({
  source = "alma",
  sessionId = "s1",
  sessionTitle = "Session",
  messageId = "m1",
  turnIndex = 0,
  role = "user",
  createdAt = "2026-12-10T10:00:00Z",
  content = "",
  rank = -2.5,
  context = null,
}) {
  return {
    source,
    session_id: sessionId,
    session_title: sessionTitle,
    match: {
      message_id: messageId,
      turn_index: turnIndex,
      role,
      created_at: createdAt,
      content,
      model: null,
      rank,
    },
    context:
      context ?? [
        {
          message_id: messageId,
          turn_index: turnIndex,
          role,
          created_at: createdAt,
          content,
          model: null,
          is_match: true,
        },
      ],
  };
}

test("heuristic memorySelector scores relevance, deduplicates overlapping turns, excludes already-surfaced IDs, and builds lightweight summaries", () => {
  const candidates = [
    makeHit({
      source: "alma",
      sessionId: "s-mem",
      sessionTitle: "alma-memory 冷层 Obelisk 集成",
      messageId: "m1",
      turnIndex: 1,
      createdAt: "2026-12-10T10:00:00Z",
      content: "决定在 alma-memory 冷层检索接入 Obelisk 数据库（cold.obeliskDbPath），并增加轻量相关性筛选摘要。",
      rank: -5.2,
    }),
    // Adjacent overlapping turn in the same session -> should be deduplicated against m1.
    makeHit({
      source: "alma",
      sessionId: "s-mem",
      sessionTitle: "alma-memory 冷层 Obelisk 集成",
      messageId: "m2",
      turnIndex: 2,
      createdAt: "2026-12-10T10:01:00Z",
      content: "好的，我来整理一下 cold.obeliskDbPath 的配置细节。",
      rank: -2.1,
    }),
    // Distinct complementary session from external Obelisk.
    makeHit({
      source: "obelisk:claude",
      sessionId: "claude-s9",
      sessionTitle: "Claude Code memorySelector 调研",
      messageId: "cm9",
      turnIndex: 4,
      createdAt: "2026-12-09T09:00:00Z",
      content: "Claude Code 的 memorySelector 会先读取轻量清单，最多选出 5 条高相关记忆并跳过已展示条目。",
      rank: -4.1,
    }),
    // Already-surfaced turn -> should be excluded.
    makeHit({
      source: "alma",
      sessionId: "s-old",
      sessionTitle: "已展示记忆",
      messageId: "already-seen",
      turnIndex: 0,
      createdAt: "2026-12-10T08:00:00Z",
      content: "Obelisk 与 memorySelector 的早期草稿讨论。",
      rank: -4.8,
    }),
    // Unrelated noise -> should be filtered out below minScore.
    makeHit({
      source: "alma",
      sessionId: "s-noise",
      sessionTitle: "周末做饭",
      messageId: "m-noise",
      turnIndex: 0,
      createdAt: "2026-12-10T12:00:00Z",
      content: "今天晚上做番茄炒蛋和排骨汤。",
      rank: null,
    }),
  ];

  const res = selectColdHitsHeuristic(candidates, {
    query: "Obelisk memorySelector 相关性筛选",
    maxSelected: 5,
    minScore: 0.15,
    excludeMessageIds: ["already-seen"],
    now: new Date("2026-12-11T00:00:00Z"),
  });

  assert.equal(res.selector.enabled, true);
  assert.equal(res.selector.mode, "heuristic");
  assert.equal(res.selector.excluded_count, 1);
  assert.equal(res.total_candidates, 4);
  assert.equal(res.count, 2);
  assert.deepEqual(
    res.hits.map((h) => h.match.message_id),
    ["m1", "cm9"],
  );
  assert.ok(res.hits[0].selection.score >= 0.4);
  assert.match(res.hits[0].selection.reason, /命中关键词/);
  assert.match(res.summary, /从 4 条冷层候选中筛选出 2 条高相关记录/);
  assert.match(res.summary, /obelisk:claude/);
  // Verbatim context is preserved by default.
  assert.equal(res.hits[0].context.length, 1);

  // Progressive disclosure (`summaryOnly: true`) omits bulky context arrays.
  const summaryOnlyRes = selectColdHitsHeuristic(candidates, {
    query: "Obelisk memorySelector 相关性筛选",
    excludeMessageIds: ["already-seen"],
    summaryOnly: true,
    now: new Date("2026-12-11T00:00:00Z"),
  });
  assert.equal(summaryOnlyRes.count, 2);
  assert.equal(summaryOnlyRes.hits[0].context, undefined);
  assert.ok(summaryOnlyRes.hits[0].selection.summary.length > 0);
});

test("LLM memorySelector side-query sends compact manifest, rejects hallucinated IDs, supports empty selection, and falls back to heuristic in auto mode", async () => {
  const longBody = `前导铺垫。${"无关冗长日志。".repeat(80)} 关键结论：Obelisk 采用只读 SQLite 联合检索，避免污染源库。`;
  const hit1 = makeHit({
    source: "obelisk:claude",
    sessionId: "cs1",
    sessionTitle: "Obelisk 只读设计",
    messageId: "c1",
    turnIndex: 3,
    content: longBody,
  });
  const hit2 = makeHit({
    source: "alma",
    sessionId: "as1",
    sessionTitle: "杂谈",
    messageId: "a1",
    turnIndex: 0,
    content: "顺便提到了 Obelisk 这个词，但没有技术细节。",
  });
  const id1 = buildCandidateId(hit1);

  let modeCase = "select_with_hallucination";
  let requestCount = 0;
  let capturedPrompt = "";

  const server = http.createServer((req, res) => {
    requestCount += 1;
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const payload = JSON.parse(raw);
      capturedPrompt = payload.messages[1].content;

      if (modeCase === "select_with_hallucination") {
        if (requestCount === 1) {
          // Simulate provider rejecting response_format once.
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported response_format" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    selected: [
                      {
                        id: id1,
                        relevance: 0.95,
                        reason: "明确说明了 Obelisk 只读联合检索架构",
                        summary: "Obelisk 接入采用只读 SQLite 联合查询以防止污染源库。",
                      },
                      {
                        id: "hallucinated|fake|id",
                        relevance: 0.99,
                        reason: "编造条目应被过滤",
                        summary: "不应出现",
                      },
                    ],
                    overview: "筛选出 1 条直接相关的 Obelisk 只读集成记录，过滤掉 1 条低相关提及。",
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      if (modeCase === "empty_selection") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    selected: [],
                    overview: "候选记录均与当前查询无实质相关性。",
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      // Simulate server error for fallback test.
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream unavailable" }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const apiUrl = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;

    // 1. Manifest stays compact (does not send the full 500+ char raw message to selector LLM).
    const { manifest } = buildCandidateManifest([hit1], { query: "Obelisk", snippetChars: 160 });
    assert.ok(manifest[0].snippet.length <= 165);
    assert.match(manifest[0].snippet, /Obelisk/);

    // 2. LLM mode with response_format fallback + hallucinated ID stripping.
    const llmRes = await selectRelevantColdHits([hit1, hit2], {
      query: "Obelisk 只读架构",
      contextHint: "确认 alma-memory 如何安全读取 external obelisk.sqlite",
      mode: "llm",
      maxSelected: 5,
      snippetChars: 160,
      apiUrl,
      model: "group/all-fast-pool",
      timeout: 10,
    });
    assert.equal(requestCount, 2);
    assert.ok(capturedPrompt.length < longBody.length + 500);
    assert.equal(llmRes.selector.mode, "llm");
    assert.equal(llmRes.selector.fallback, false);
    assert.equal(llmRes.count, 1);
    assert.equal(llmRes.hits[0].match.message_id, "c1");
    assert.equal(llmRes.hits[0].match.content, longBody); // Verbatim full content preserved!
    assert.equal(llmRes.hits[0].selection.score, 0.95);
    assert.match(llmRes.summary, /筛选出 1 条直接相关/);

    // 3. Empty selection is honored cleanly (Claude Code "return empty if none relevant").
    modeCase = "empty_selection";
    const emptyRes = await selectRelevantColdHits([hit1, hit2], {
      query: "量子计算",
      mode: "llm",
      apiUrl,
    });
    assert.equal(emptyRes.count, 0);
    assert.equal(emptyRes.hits.length, 0);
    assert.match(emptyRes.summary, /无实质相关性/);

    // 4. `auto` mode degrades gracefully to heuristic when LLM returns 503.
    modeCase = "server_error";
    const autoFallback = await selectRelevantColdHits([hit1, hit2], {
      query: "Obelisk 只读",
      mode: "auto",
      apiUrl,
    });
    assert.equal(autoFallback.selector.mode, "heuristic");
    assert.equal(autoFallback.selector.fallback, true);
    assert.match(autoFallback.selector.fallback_reason, /503/);
    assert.ok(autoFallback.count >= 1);
    assert.equal(autoFallback.hits[0].match.message_id, "c1");

    // Direct API helper sanity check on strict error.
    await assert.rejects(
      () => callColdMemorySelectorApi(manifest, { query: "Obelisk", apiUrl }),
      /HTTP 503/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("searchColdWithSelector end-to-end federates local archive + external Obelisk DB and applies relevance selection", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "alma-mem-selector-e2e-"));
  try {
    const almaDir = path.join(tmp, "alma");
    const stateDir = path.join(tmp, "state");
    const obeliskDbPath = path.join(tmp, "obelisk.sqlite");
    fs.mkdirSync(almaDir, { recursive: true });

    const cfg = resolveConfig({
      ignoreConfigFile: true,
      almaDir,
      stateDir,
      cold: {
        obeliskDbPath,
        selector: { mode: "heuristic", maxSelected: 3, maxCandidates: 10 },
      },
    });

    withColdDb(cfg.archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "alma-1",
            source: "alma",
            title: "NixOS Flake 架构",
            created_at: "2026-12-10T01:00:00Z",
            updated_at: "2026-12-10T01:05:00Z",
          },
        ],
        messages: [
          {
            id: "am1",
            session_id: "alma-1",
            role: "user",
            content: "alma-memory 在 NixOS flake check 中会自动跑单测和 home-manager-eval。",
            created_at: "2026-12-10T01:00:00Z",
          },
        ],
      });
    });

    const odb = new DatabaseSync(obeliskDbPath);
    odb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, started_at TEXT, ended_at TEXT);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
    `);
    odb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)")
      .run("claude-ob1", "claude", "Obelisk Flake Verification", "2026-12-09T10:00:00Z", "2026-12-09T10:05:00Z");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("cu1", "claude-ob1", "assistant", "Verified NixOS flake check with obeliskDbPath configured.", "2026-12-09T10:01:00Z");
    odb.exec("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;");
    odb.close();

    const api = createObeliskQueryApi(cfg.archiveDbPath, { obeliskDbPath: cfg.cold.obeliskDbPath });
    const result = await searchColdWithSelector(api, "NixOS flake", cfg);

    assert.equal(result.count, 2);
    assert.equal(result.selector.enabled, true);
    assert.equal(result.selector.sources.alma, 1);
    assert.equal(result.selector.sources["obelisk:claude"], 1);
    assert.match(result.summary, /alma:1/);
    assert.match(result.summary, /obelisk:claude:1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("searchColdWithSelector short-circuits chitchat/emoji queries at entry without querying DB or LLM", async () => {
  let searchCalled = 0;
  let memoriesCalled = 0;
  let llmCalled = 0;
  const fakeObelisk = {
    search() {
      searchCalled += 1;
      return [makeHit({ content: "好的，收到，哈哈👀 ok 晚安" })];
    },
    memories() {
      memoriesCalled += 1;
      return [{ id: "hot:profile:p1", tier: "hot", block: "profile", key: "p1", content: "好的 晚安", observed_at: "2026-12-10T00:00:00Z" }];
    },
  };
  const cfg = resolveConfig({
    ignoreConfigFile: true,
    cold: { selector: { mode: "auto" } },
  });

  for (const q of ["好的", "👀", "哈哈", "ok", "晚安", "好的👀", "收到！", "???"]) {
    const res = await searchColdWithSelector(fakeObelisk, q, cfg, {
      includeMemories: true,
      requireQueryOrFilter: true,
      callSelectorApi: async () => {
        llmCalled += 1;
        return { selected: [], overview: "" };
      },
    });
    assert.equal(res.count, 0, `expected 0 hits for ${q}`);
    assert.deepEqual(res.hits, []);
    assert.deepEqual(res.memories, []);
    assert.equal(res.selector.skipped_reason, "low_information_query");
  }

  assert.equal(searchCalled, 0);
  assert.equal(memoriesCalled, 0);
  assert.equal(llmCalled, 0);
});

test("heuristic selector and structured memory filter enforce concept coverage and strip residual system wrappers", () => {
  // 3-concept query: single generic word match ("配置") or context-only match must be filtered out even at low minScore.
  const candidates = [
    makeHit({
      source: "obelisk:antigravity-cli",
      sessionId: "s-wrapped",
      sessionTitle: "[Message sent-at: 2026-12-13T09:00:00Z] 代理与路由排查",
      messageId: "m-good",
      turnIndex: 1,
      content:
        "[Context: <reminder>Authoritative Local DateTime: 2026-12-13 18:00:00.</reminder>\n\nACTIVE TASKS:\n- foo]\n\n[Message sent-at: 2026-12-13 18:00:00 Sun]\n修改 sing-box 透明代理的 DNS 路由配置。\n\n## Response Guidelines\n- Be clear and concise",
      rank: -4.0,
    }),
    makeHit({
      source: "alma",
      sessionId: "s-scatter",
      sessionTitle: "随便聊聊",
      messageId: "m-scatter",
      turnIndex: 0,
      content: "今天改了一下终端字体的普通配置。",
      rank: -1.5,
    }),
    makeHit({
      source: "alma",
      sessionId: "s-ctxonly",
      sessionTitle: "无关会话",
      messageId: "m-ctxonly",
      turnIndex: 1,
      content: "嗯，我先去吃个饭。",
      rank: -2.0,
      context: [
        {
          message_id: "m-prev",
          turn_index: 0,
          role: "user",
          created_at: "2026-12-10T10:00:00Z",
          content: "刚才顺嘴提了一句 sing-box 透明代理配置。",
          is_match: false,
        },
        {
          message_id: "m-ctxonly",
          turn_index: 1,
          role: "assistant",
          created_at: "2026-12-10T10:01:00Z",
          content: "嗯，我先去吃个饭。",
          is_match: true,
        },
      ],
    }),
  ];

  const res = selectColdHitsHeuristic(candidates, {
    query: "sing-box 透明代理 配置",
    minScore: 0.15,
    now: new Date("2026-12-14T00:00:00Z"),
  });

  assert.equal(res.count, 1);
  assert.equal(res.hits[0].match.message_id, "m-good");
  assert.equal(res.hits[0].match.content, "修改 sing-box 透明代理的 DNS 路由配置。");
  assert.equal(res.hits[0].session_title, "代理与路由排查");
  assert.doesNotMatch(res.memories[0].content, /Authoritative Local DateTime|Message sent-at|Response Guidelines|ACTIVE TASKS/);

  // Structured memories also reject low-info queries and weak single-word scatter.
  const structured = [
    {
      id: "hot:decisions:proxy",
      tier: "hot",
      block: "decisions",
      key: "proxy-setup",
      content: "sing-box 透明代理走 nftables 路由配置。",
      observed_at: "2026-12-10T00:00:00Z",
    },
    {
      id: "hot:preferences:font",
      tier: "hot",
      block: "preferences",
      key: "font-cfg",
      content: "终端字体普通配置为 JetBrains Mono。",
      observed_at: "2026-12-10T00:00:00Z",
    },
  ];
  assert.deepEqual(selectRelevantStructuredMemories(structured, { query: "好的👀" }), []);
  const keptStructured = selectRelevantStructuredMemories(structured, {
    query: "sing-box 透明代理 配置",
    minScore: 0.15,
  });
  assert.equal(keptStructured.length, 1);
  assert.equal(keptStructured[0].id, "hot:decisions:proxy");
});

test("conflict isolation suppresses superseded structured memories by default and labels superseded cold source turns", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "alma-mem-selector-conflict-"));
  try {
    const almaDir = path.join(tmp, "alma");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(almaDir, { recursive: true });

    const cfg = resolveConfig({
      ignoreConfigFile: true,
      almaDir,
      stateDir,
      cold: { selector: { mode: "heuristic", maxSelected: 5, minScore: 0.15 } },
    });

    const { applyHotPatch, createEmptyHotState } = await import("../src/hot-store.mjs");
    const { syncHotStateToColdMemories } = await import("../src/cold-store.mjs");

    // Seed old and new conversation turns.
    withColdDb(cfg.archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s-old",
            source: "alma",
            title: "早期同步方案",
            created_at: "2026-12-08T01:00:00Z",
            updated_at: "2026-12-08T01:05:00Z",
          },
          {
            id: "s-new",
            source: "alma",
            title: "新版记忆架构",
            created_at: "2026-12-10T09:00:00Z",
            updated_at: "2026-12-10T09:05:00Z",
          },
        ],
        messages: [
          {
            id: "m-old",
            session_id: "s-old",
            role: "user",
            content: "我们决定记忆引擎采用 legacy-sync 单文件方案。",
            created_at: "2026-12-08T01:00:00Z",
          },
          {
            id: "m-new",
            session_id: "s-new",
            role: "user",
            content: "今天推翻 legacy-sync，记忆引擎统一升级为热冷分层方案。",
            created_at: "2026-12-10T09:00:00Z",
          },
        ],
      });

      const s1 = applyHotPatch(
        createEmptyHotState(),
        {
          upserts: [
            {
              block: "decisions",
              key: "mem-engine",
              content: "记忆引擎采用 legacy-sync 单文件方案。",
              observed_at: "2026-12-08T01:00:00Z",
              source: "s-old/m-old",
            },
          ],
        },
        { now: "2026-12-08T02:00:00Z" },
      );
      const s2 = applyHotPatch(
        s1.state,
        {
          upserts: [
            {
              block: "decisions",
              key: "mem-engine",
              content: "记忆引擎已升级为热冷分层方案，废除 legacy-sync。",
              observed_at: "2026-12-10T09:00:00Z",
              source: "s-new/m-new",
            },
          ],
        },
        { now: "2026-12-10T10:00:00Z" },
      );
      syncHotStateToColdMemories(db, s2.state, { now: new Date("2026-12-11T00:00:00Z") });
    });

    const api = createObeliskQueryApi(cfg.archiveDbPath);

    // 1. Default search isolates out the superseded archive memory and labels/downweights `s-old/m-old`.
    const currentRes = await searchColdWithSelector(api, "记忆引擎 legacy-sync", cfg, {
      includeMemories: true,
      now: new Date("2026-12-11T00:00:00Z"),
    });
    const structuredIds = currentRes.memories.filter((m) => m.tier !== "cold").map((m) => m.id);
    assert.deepEqual(structuredIds, ["hot:decisions:mem-engine"]);
    assert.equal(
      currentRes.memories.some((m) => m.id.startsWith("archive:decisions:mem-engine")),
      false,
    );
    // Cold hit from `s-new/m-new` ranks ahead of superseded `s-old/m-old`.
    assert.equal(currentRes.hits[0].match.message_id, "m-new");
    const oldColdHit = currentRes.hits.find((h) => h.match.message_id === "m-old");
    if (oldColdHit) {
      assert.equal(oldColdHit.conflict.superseded_by, "decisions:mem-engine");
      const oldMem = currentRes.memories.find((m) => m.message_id === "m-old");
      assert.match(oldMem.content, /历史旧记录/);
    }

    // 2. Point-in-time `asOf: "2026-12-09"` returns ONLY the Dec 8 historical fact & turn (never Dec 10!).
    const pastRes = await searchColdWithSelector(api, "记忆引擎", cfg, {
      includeMemories: true,
      asOf: "2026-12-09",
      now: new Date("2026-12-11T00:00:00Z"),
    });
    assert.ok(pastRes.memories.some((m) => m.id === "archive:decisions:mem-engine:0"));
    assert.equal(pastRes.memories.some((m) => m.id === "hot:decisions:mem-engine"), false);
    assert.deepEqual(
      pastRes.hits.map((h) => h.match.message_id),
      ["m-old"],
    );

    // 3. Explicit `includeSuperseded: true` surfaces both active & superseded lineage with validity spans.
    const fullRes = await searchColdWithSelector(api, "记忆引擎", cfg, {
      includeMemories: true,
      includeSuperseded: true,
      now: new Date("2026-12-11T00:00:00Z"),
    });
    assert.ok(fullRes.memories.some((m) => m.id === "hot:decisions:mem-engine"));
    const oldLineage = fullRes.memories.find((m) => m.id === "archive:decisions:mem-engine:0");
    assert.ok(oldLineage);
    assert.match(oldLineage.content, /valid 2026-12-08\.\.2026-12-10 -> superseded by decisions:mem-engine/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
