import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";

import { main } from "../src/cli.mjs";
import { ingestIntoColdArchive, withColdDb } from "../src/cold-store.mjs";
import { resolveConfig } from "../src/config.mjs";
import { handleMcpMessage, startMcpServer } from "../src/mcp.mjs";

async function withTempEnv(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alma-mem-mcp-test-"));
  try {
    const almaDir = path.join(root, "alma");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(almaDir, { recursive: true });
    const cfg = resolveConfig({ ignoreConfigFile: true, almaDir, stateDir });

    withColdDb(cfg.archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s-mcp",
            source: "alma",
            title: "MCP 测试会话",
            created_at: "2026-12-10T01:00:00Z",
            updated_at: "2026-12-10T01:03:00Z",
          },
        ],
        messages: [
          {
            id: "mm0",
            session_id: "s-mcp",
            role: "user",
            content: "前导轮次：准备验证 MCP 接口。",
            created_at: "2026-12-10T01:00:00Z",
          },
          {
            id: "mm1",
            session_id: "s-mcp",
            role: "assistant",
            content: "命中轮次：使用零依赖 JSON-RPC 2.0 暴露冷热记忆检索。",
            created_at: "2026-12-10T01:01:00Z",
          },
          {
            id: "mm2",
            session_id: "s-mcp",
            role: "user",
            content: "后续轮次：确认返回完整原话且不截断。",
            created_at: "2026-12-10T01:02:00Z",
          },
        ],
      });
    });

    return await fn({ root, cfg, almaDir, stateDir });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("MCP stdio server handles initialize, tools/list, tools/call (hot+git+cold+obelisk), and resources/read", async () => {
  await withTempEnv(async ({ cfg }) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const responses = [];
    let buf = "";
    output.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          responses.push(JSON.parse(line));
        }
      }
    });

    const serverDone = startMcpServer({
      cfg,
      input,
      output,
      now: () => new Date("2026-12-10T09:00:00Z"),
    });

    const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "memory_upsert",
        arguments: {
          block: "decisions",
          key: "mcp-transport",
          content: "MCP 服务端采用零依赖 stdio JSON-RPC 2.0。",
          timestamp: "2026-12-10T08:00:00Z",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "memory_search",
        arguments: {
          query: "冷热记忆",
          since: "2026-12-10",
          until: "2026-12-10",
          before: 1,
          after: 1,
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "obelisk_query",
        arguments: {
          action: "sql",
          sql: "SELECT COUNT(*) AS cnt FROM messages",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "obelisk_query",
        arguments: {
          action: "sql",
          sql: "DELETE FROM messages",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 7,
      method: "resources/read",
      params: { uri: "memory://compiled/MEMORY.md" },
    });
    send({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "memory_history", arguments: { limit: 5 } },
    });

    input.end();
    const exitCode = await serverDone;
    assert.equal(exitCode, 0);

    const byId = new Map(responses.map((r) => [r.id, r]));
    assert.equal(byId.get(1).result.serverInfo.name, "alma-memory");
    assert.ok(byId.get(2).result.tools.some((t) => t.name === "memory_search"));
    assert.ok(byId.get(2).result.tools.some((t) => t.name === "obelisk_query"));
    assert.equal(byId.get(3).result.structuredContent.git.committed, true);

    const searchData = byId.get(4).result.structuredContent;
    assert.equal(searchData.count, 1);
    assert.equal(searchData.selector.enabled, true);
    assert.match(searchData.summary, /从 1 条冷层候选中筛选出 1 条高相关记录/);
    assert.equal(searchData.hits[0].match.message_id, "mm1");
    assert.ok(searchData.hits[0].selection.score > 0);
    assert.equal(searchData.hits[0].context.length, 3);
    assert.match(searchData.hits[0].context[0].content, /前导轮次/);
    assert.match(searchData.hits[0].context[2].content, /后续轮次/);

    assert.equal(byId.get(5).result.structuredContent.rows[0].cnt, 3);
    assert.equal(byId.get(6).result.isError, true);

    const compiledResource = byId.get(7).result.contents[0].text;
    assert.match(compiledResource, /仅在与当前对话主题直接相关时自然使用/);
    assert.match(compiledResource, /mcp-transport/);

    assert.equal(byId.get(8).result.structuredContent.count, 1);
  });
});

test("CLI supports config.json, set/blocks/retire/search/context/obelisk/history/rollback/status", async () => {
  await withTempEnv(async ({ root, almaDir, stateDir }) => {
    const configPath = path.join(root, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ almaDir, stateDir, cold: { contextBefore: 1, contextAfter: 1 } }),
      "utf8",
    );

    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await main(["--config", configPath, ...args], {
        log: (line) => out.push(line),
        errorLog: (line) => err.push(line),
        now: () => new Date("2026-12-10T09:00:00Z"),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const set1 = await run([
      "set",
      "--block",
      "preferences",
      "--key",
      "shell",
      "--content",
      "主力 Shell 为 Fish。",
      "--timestamp",
      "2026-12-09T09:00:00Z",
      "--json",
    ]);
    assert.equal(set1.code, 0, set1.stderr);
    const set1Data = JSON.parse(set1.stdout);
    assert.equal(set1Data.git.committed, true);

    const set2 = await run([
      "set",
      "--block",
      "preferences",
      "--key",
      "shell",
      "--content",
      "主力 Shell 为 Fish + Starship。",
      "--timestamp",
      "2026-12-10T09:00:00Z",
      "--json",
    ]);
    assert.equal(set2.code, 0, set2.stderr);

    const blocks = await run(["blocks", "preferences", "--archived", "--json"]);
    assert.equal(blocks.code, 0);
    const blocksData = JSON.parse(blocks.stdout);
    assert.equal(blocksData.preferences.entries.length, 1);
    assert.match(blocksData.preferences.entries[0].content, /Starship/);
    assert.equal(blocksData.preferences.archived.length, 1);

    const search = await run(["search", "JSON-RPC", "--json"]);
    assert.equal(search.code, 0, search.stderr);
    const searchRes = JSON.parse(search.stdout);
    assert.equal(searchRes.count, 1);
    assert.equal(searchRes.selector.enabled, true);
    assert.match(searchRes.summary, /冷层候选/);
    assert.equal(searchRes.hits.length, 1);
    assert.equal(searchRes.hits[0].context.length, 3);

    const obOverview = await run(["obelisk", "overview"]);
    assert.equal(obOverview.code, 0, obOverview.stderr);
    assert.equal(JSON.parse(obOverview.stdout).messageCount, 3);

    const rb = await run(["rollback", set1Data.git.commit, "--json"]);
    assert.equal(rb.code, 0, rb.stderr);
    assert.equal(JSON.parse(rb.stdout).committed, true);

    const status = await run(["status"]);
    assert.equal(status.code, 0, status.stderr);
    const statusData = JSON.parse(status.stdout);
    assert.equal(statusData.hot.blocks.preferences.entries, 1);
    assert.equal(statusData.cold.messageCount, 3);
  });
});

test("MCP and CLI auto-federate external cold.obeliskDbPath with relevance selector summaries and Obelisk session context", async () => {
  await withTempEnv(async ({ root, almaDir, stateDir }) => {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const odb = new DatabaseSync(obeliskDbPath);
    odb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, started_at TEXT, ended_at TEXT);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
    `);
    odb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)")
      .run("ext-s1", "claude", "Claude MCP 调试", "2026-12-10T02:00:00Z", "2026-12-10T02:02:00Z");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("em0", "ext-s1", "user", "排查 JSON-RPC MCP 冷层检索与 Obelisk 联合查询。", "2026-12-10T02:00:00Z");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run("em1", "ext-s1", "assistant", "已确认 JSON-RPC 2.0 服务端会自动联合检索 Obelisk 外部库。", "2026-12-10T02:01:00Z");
    odb.exec("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;");
    odb.close();

    const configPath = path.join(root, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        almaDir,
        stateDir,
        cold: {
          contextBefore: 1,
          contextAfter: 1,
          obeliskDbPath,
          selector: { enabled: true, mode: "heuristic", maxSelected: 5 },
        },
      }),
      "utf8",
    );

    const cfg = resolveConfig({ configPath });

    // 1. MCP stdio server with configured obeliskDbPath + custom LLM selector test.
    const input = new PassThrough();
    const output = new PassThrough();
    const responses = [];
    let buf = "";
    output.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    const serverDone = startMcpServer({
      cfg,
      input,
      output,
      now: () => new Date("2026-12-10T09:00:00Z"),
      callSelectorApi: async (manifest) => {
        const extItem = manifest.find((m) => m.source === "obelisk:claude");
        return {
          selected: extItem
            ? [
                {
                  id: extItem.id,
                  relevance: 0.96,
                  reason: "外部 Obelisk 记录直接说明了 MCP 联合检索行为",
                  summary: "Claude 会话确认 JSON-RPC 服务端自动联合检索外部 Obelisk 库。",
                },
              ]
            : [],
          overview: "LLM selector 筛选出 1 条外部 Obelisk 高相关记录。",
        };
      },
    });

    const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "JSON-RPC", summary_only: true } },
    });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "memory_search",
        arguments: { query: "JSON-RPC", selector_mode: "llm", summary_only: false },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "memory_context",
        arguments: { session_id: "ext-s1", message_id: "em0", before: 0, after: 1 },
      },
    });
    input.end();
    await serverDone;

    const byId = new Map(responses.map((r) => [r.id, r]));
    const autoFed = byId.get(1).result.structuredContent;
    assert.equal(autoFed.count, 2);
    assert.ok(autoFed.hits.some((h) => h.source === "alma"));
    assert.ok(autoFed.hits.some((h) => h.source === "obelisk:claude"));
    assert.equal(autoFed.hits[0].context, undefined); // summary_only omitted full context

    const llmFed = byId.get(2).result.structuredContent;
    assert.equal(llmFed.selector.mode, "llm");
    assert.equal(llmFed.count, 1);
    assert.equal(llmFed.hits[0].source, "obelisk:claude");
    assert.match(llmFed.summary, /LLM selector 筛选出 1 条/);
    assert.ok(Array.isArray(llmFed.hits[0].context));

    const extCtx = byId.get(3).result.structuredContent;
    assert.equal(extCtx.session.source, "obelisk:claude");
    assert.equal(extCtx.messages.length, 2);

    // 2. CLI auto-federation, --local-only, --summary-only, context, and compiled MEMORY.md index.
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await main(["--config", configPath, ...args], {
        log: (line) => out.push(line),
        errorLog: (line) => err.push(line),
        now: () => new Date("2026-12-10T09:00:00Z"),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const cliFed = await run(["search", "JSON-RPC", "--json"]);
    assert.equal(cliFed.code, 0, cliFed.stderr);
    const cliFedData = JSON.parse(cliFed.stdout);
    assert.equal(cliFedData.count, 2);
    assert.ok(cliFedData.hits.some((h) => h.source === "obelisk:claude"));

    const cliLocalOnly = await run(["search", "JSON-RPC", "--local-only", "--json"]);
    assert.equal(cliLocalOnly.code, 0, cliLocalOnly.stderr);
    const cliLocalData = JSON.parse(cliLocalOnly.stdout);
    assert.equal(cliLocalData.count, 1);
    assert.equal(cliLocalData.hits[0].source, "alma");

    const cliHumanSummary = await run(["search", "JSON-RPC", "--summary-only"]);
    assert.equal(cliHumanSummary.code, 0, cliHumanSummary.stderr);
    assert.match(cliHumanSummary.stdout, /冷层检索摘要/);
    assert.match(cliHumanSummary.stdout, /obelisk:claude/);

    const cliExtCtx = await run(["context", "ext-s1", "--message", "em0", "--json"]);
    assert.equal(cliExtCtx.code, 0, cliExtCtx.stderr);
    assert.equal(JSON.parse(cliExtCtx.stdout).session.source, "obelisk:claude");

    const cliCompile = await run(["compile"]);
    assert.equal(cliCompile.code, 0, cliCompile.stderr);
    const compiledMd = fs.readFileSync(cfg.compiledMemoryPath, "utf8");
    assert.match(compiledMd, /外部 Obelisk 补充库/);
  });
});

// Mirrors Alma 0.4.x native MCP memory parser (Node `Lbl`/`PHi`/`$bl` & Go `pickMemoryTool`/`parseMCPMemories`).
function simulateAlmaPickMemoryTool(tools) {
  return (
    tools.find((t) => /memor(y|ies)[_-]?search|search[_-]?memor/i.test(t.name)) ??
    tools.find((t) => /^(recall|recall_memories|retrieve_memories)$/i.test(t.name))
  );
}

function simulateAlmaParseMcpMemories(toolResult) {
  const extractArray = (obj) => {
    if (Array.isArray(obj)) return obj;
    if (obj && typeof obj === "object") {
      for (const k of ["memories", "results", "items", "data"]) {
        if (Array.isArray(obj[k])) return obj[k];
      }
    }
    return null;
  };
  const text = (Array.isArray(toolResult?.content) ? toolResult.content : [])
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n\n")
    .trim();
  let rows = extractArray(toolResult?.structuredContent);
  if (!rows && /^[[{]/.test(text)) {
    try {
      rows = extractArray(JSON.parse(text));
    } catch {
      rows = null;
    }
  }
  if (rows) {
    const out = [];
    rows.forEach((row, idx) => {
      if (typeof row === "string" && row.trim()) {
        out.push({ id: `mcp-${idx}`, content: row.trim() });
        return;
      }
      if (!row || typeof row !== "object") return;
      const content = ["content", "text", "memory", "body", "value"]
        .map((k) => row[k])
        .find((v) => typeof v === "string" && v.trim());
      if (!content) return;
      const id =
        typeof row.id === "string" || typeof row.id === "number" ? String(row.id) : `mcp-${idx}`;
      out.push({ id, content: content.trim() });
    });
    return out;
  }
  return text ? [{ id: "mcp-0", content: text }] : [];
}

test("Alma native MCP memory contract: tool discovery, natural-language queries, structured+cold memories, empty-hit safety, and timeout cap", async () => {
  await withTempEnv(async ({ cfg }) => {
    const cfgTight = resolveConfig({
      ignoreConfigFile: true,
      almaDir: cfg.almaDir,
      stateDir: cfg.stateDir,
      cold: { selector: { mode: "auto", timeout: 15 } },
      mcp: { selectorTimeout: 4, includeMemories: true },
    });

    // 1. Verify Alma discovers `memory_search` with `query` and `limit` args.
    const listResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { cfg: cfgTight },
    );
    const picked = simulateAlmaPickMemoryTool(listResp.result.tools);
    assert.ok(picked);
    assert.equal(picked.name, "memory_search");
    assert.ok("query" in picked.inputSchema.properties);
    assert.ok("limit" in picked.inputSchema.properties);

    // 2. Seed a hot decision via MCP `memory_upsert` (automatically synced to memories_fts).
    await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_upsert",
          arguments: {
            block: "decisions",
            key: "mcp-transport",
            content: "alma-memory 采用零依赖 stdio JSON-RPC 2.0 协议对接 Alma 原生 MCP 记忆来源。",
            timestamp: "2026-12-10T08:00:00Z",
          },
        },
      },
      { cfg: cfgTight, now: () => new Date("2026-12-10T09:00:00Z") },
    );

    // 3. Natural-language Chinese user message (Alma sends the raw message directly as `query`).
    let observedSelectorTimeout = null;
    const nlResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: {
            query: "帮我查一下之前关于冷热记忆和 JSON-RPC 对接 Alma 的讨论来着？",
            limit: 5,
          },
        },
      },
      {
        cfg: cfgTight,
        now: () => new Date("2026-12-10T09:00:00Z"),
        callSelectorApi: async (manifest, opts) => {
          observedSelectorTimeout = opts.timeout;
          throw new Error("simulated slow LLM fallback");
        },
      },
    );

    // Timeout cap must stay under Alma's 8s hard limit (capped to mcp.selectorTimeout = 4s).
    assert.equal(observedSelectorTimeout, 4);
    const parsedAlmaMemories = simulateAlmaParseMcpMemories(nlResp.result);
    assert.ok(parsedAlmaMemories.length >= 2);
    assert.ok(parsedAlmaMemories.some((m) => m.id === "hot:decisions:mcp-transport"));
    assert.ok(parsedAlmaMemories.some((m) => m.id === "alma|s-mcp|mm1"));
    assert.ok(parsedAlmaMemories.every((m) => !m.id.startsWith("mcp-")));
    assert.ok(parsedAlmaMemories.every((m) => !m.content.startsWith("{")));

    // 4. Zero-match query returns empty `memories: []` so Alma injects NOTHING (no raw JSON `mcp-0` leak!).
    const noMatchResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "量子力学火星基地xyz999", limit: 5 },
        },
      },
      { cfg: cfgTight },
    );
    assert.deepEqual(noMatchResp.result.structuredContent.memories, []);
    assert.deepEqual(simulateAlmaParseMcpMemories(noMatchResp.result), []);

    // 5. Pure conversational greeting, chitchat, emoji, or empty query returns empty `memories: []`.
    for (const [idx, noisyQuery] of [
      "你好，谢谢！",
      "好的",
      "👀",
      "哈哈",
      "ok",
      "晚安",
      "   ",
    ].entries()) {
      const resp = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: 5 + idx,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: noisyQuery, limit: 5 } },
        },
        { cfg: cfgTight },
      );
      assert.deepEqual(resp.result.structuredContent.hits, [], `expected empty hits for ${JSON.stringify(noisyQuery)}`);
      assert.deepEqual(resp.result.structuredContent.memories, [], `expected empty memories for ${JSON.stringify(noisyQuery)}`);
      assert.deepEqual(simulateAlmaParseMcpMemories(resp.result), [], `expected Alma parser empty for ${JSON.stringify(noisyQuery)}`);
    }
  });
});

test("MCP memory_search strips Obelisk system context wrappers and drops header-only false matches", async () => {
  await withTempEnv(async ({ root, almaDir, stateDir }) => {
    const obeliskDbPath = path.join(root, "obelisk-wrapped.sqlite");
    const odb = new DatabaseSync(obeliskDbPath);
    odb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, started_at TEXT, ended_at TEXT);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
    `);
    odb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)")
      .run("ob-s1", "antigravity-cli", "WireGuard 排障", "2026-12-13T10:00:00Z", "2026-12-13T10:05:00Z");
    odb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run(
        "ob-w1",
        "ob-s1",
        "user",
        [
          `[Context: <reminder>Authoritative Local DateTime: 2026-12-13 19:00:00 (Sunday, UTC+9).</reminder>`,
          "",
          "ACTIVE TASKS:",
          "- verify wireguard tunnel",
          "",
          `TODAY'S TIME-CLUE REFERENCES (temporary, not this user's current message): [{"expression":"2026-12-13","quote":"unrelated-header-token"}]`,
          "]",
          "",
          "[Message sent-at: 2026-12-13 19:00:00 Sun (Asia/Tokyo, UTC+09:00) sender local time; message time is not event/due/completion time.]",
          "请确认 WireGuard MTU 1280 是否解决了分片丢包",
          "",
          "## Response Guidelines",
          "- Be clear and concise in your explanations",
        ].join("\n"),
        "2026-12-13T10:00:00Z",
      );
    odb.exec("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;");
    odb.close();

    const cfg = resolveConfig({
      ignoreConfigFile: true,
      almaDir,
      stateDir,
      cold: { obeliskDbPath, selector: { mode: "heuristic" } },
    });

    // Real query returns cleaned dialogue without any system wrapper text.
    const cleanResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "WireGuard MTU 1280", limit: 5 } },
      },
      { cfg, now: () => new Date("2026-12-14T00:00:00Z") },
    );
    const parsedMems = simulateAlmaParseMcpMemories(cleanResp.result);
    assert.equal(parsedMems.length, 1);
    assert.match(parsedMems[0].content, /请确认 WireGuard MTU 1280 是否解决了分片丢包/);
    assert.doesNotMatch(
      parsedMems[0].content,
      /Authoritative Local DateTime|Message sent-at|ACTIVE TASKS|TIME-CLUE|Response Guidelines/,
    );
    assert.equal(
      cleanResp.result.structuredContent.hits[0].match.content,
      "请确认 WireGuard MTU 1280 是否解决了分片丢包",
    );

    // Header-only token must NOT match via MCP memory_search.
    const headerOnlyResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "unrelated-header-token", limit: 5 } },
      },
      { cfg, now: () => new Date("2026-12-14T00:00:00Z") },
    );
    assert.deepEqual(headerOnlyResp.result.structuredContent.hits, []);
    assert.deepEqual(simulateAlmaParseMcpMemories(headerOnlyResp.result), []);
  });
});

test("CLI sync-alma non-destructively updates ~/.config/alma/mcp.json and optionally configures Alma settings.memory", async () => {
  await withTempEnv(async ({ almaDir, stateDir }) => {
    const mcpJsonPath = path.join(almaDir, "mcp.json");
    fs.writeFileSync(
      mcpJsonPath,
      JSON.stringify(
        {
          mcpServers: {
            "alma-memory": {
              command: "/nix/store/old-stale-hash-alma-memory/bin/alma-memory-mcp",
              args: [],
              env: { DO_NOT_TRACK: "1" },
            },
            agx: {
              command: "/home/user/.local/bin/agx",
              args: ["mcp-serve"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    let liveSettings = {
      general: { theme: "dark" },
      memory: {
        embeddingModel: "__local__:multilingual-e5-small",
        autoSummarize: true,
        autoRetrieve: false,
        source: "builtin",
      },
    };
    let putCount = 0;

    const server = http.createServer((req, res) => {
      if (req.url === "/api/settings" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(liveSettings));
        return;
      }
      if (req.url === "/api/settings" && req.method === "PUT") {
        let body = "";
        req.on("data", (c) => {
          body += c;
        });
        req.on("end", () => {
          liveSettings = JSON.parse(body);
          putCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(liveSettings));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const apiUrl = `http://127.0.0.1:${server.address().port}`;
      const run = async (args) => {
        const out = [];
        const err = [];
        const code = await main(
          ["--ignore-config-file", "--alma-dir", almaDir, "--state-dir", stateDir, ...args],
          {
            log: (l) => out.push(l),
            errorLog: (l) => err.push(l),
          },
        );
        return { code, stdout: out.join("\n"), stderr: err.join("\n") };
      };

      // 1. Dry-run previews changes without mutating mcp.json or calling PUT.
      const dryRes = await run([
        "sync-alma",
        "--command",
        "/nix/store/new-hash-alma-memory/bin/alma-memory-mcp",
        "--configure-alma-memory",
        "--max-retrieved",
        "7",
        "--alma-api-url",
        apiUrl,
        "--dry-run",
        "--json",
      ]);
      assert.equal(dryRes.code, 0, dryRes.stderr);
      const dryData = JSON.parse(dryRes.stdout);
      assert.equal(dryData.mcpJson.changed, true);
      assert.equal(dryData.almaSettings.changed, true);
      assert.equal(putCount, 0);
      assert.match(fs.readFileSync(mcpJsonPath, "utf8"), /old-stale-hash/);

      // 2. Apply updates mcp.json (preserving agx & DO_NOT_TRACK) + updates Alma memory settings.
      const applyRes = await run([
        "sync-alma",
        "--command",
        "/nix/store/new-hash-alma-memory/bin/alma-memory-mcp",
        "--configure-alma-memory",
        "--max-retrieved",
        "7",
        "--alma-api-url",
        apiUrl,
        "--json",
      ]);
      assert.equal(applyRes.code, 0, applyRes.stderr);
      const applyData = JSON.parse(applyRes.stdout);
      assert.equal(applyData.mcpJson.changed, true);
      assert.equal(applyData.almaSettings.changed, true);
      assert.equal(putCount, 1);

      const updatedMcp = JSON.parse(fs.readFileSync(mcpJsonPath, "utf8"));
      assert.equal(
        updatedMcp.mcpServers["alma-memory"].command,
        "/nix/store/new-hash-alma-memory/bin/alma-memory-mcp",
      );
      assert.deepEqual(updatedMcp.mcpServers["alma-memory"].env, { DO_NOT_TRACK: "1" });
      assert.deepEqual(updatedMcp.mcpServers.agx, {
        command: "/home/user/.local/bin/agx",
        args: ["mcp-serve"],
      });

      assert.equal(liveSettings.general.theme, "dark");
      assert.equal(liveSettings.memory.enabled, true);
      assert.equal(liveSettings.memory.source, "mcp");
      assert.equal(liveSettings.memory.mcpServer, "alma-memory");
      assert.equal(liveSettings.memory.autoRetrieve, true);
      assert.equal(liveSettings.memory.autoSummarize, false);
      assert.equal(liveSettings.memory.maxRetrievedMemories, 7);
      assert.equal(liveSettings.memory.embeddingModel, "__local__:multilingual-e5-small");

      // 3. Re-running is idempotent (no redundant writes or PUT calls).
      const secondRes = await run([
        "sync-alma",
        "--command",
        "/nix/store/new-hash-alma-memory/bin/alma-memory-mcp",
        "--configure-alma-memory",
        "--max-retrieved",
        "7",
        "--alma-api-url",
        apiUrl,
        "--json",
      ]);
      assert.equal(secondRes.code, 0, secondRes.stderr);
      const secondData = JSON.parse(secondRes.stdout);
      assert.equal(secondData.mcpJson.changed, false);
      assert.equal(secondData.almaSettings.changed, false);
      assert.equal(putCount, 1);

      // 4. `status` reports MCP registration details.
      const statusRes = await run(["status"]);
      assert.equal(statusRes.code, 0, statusRes.stderr);
      const statusData = JSON.parse(statusRes.stdout);
      assert.equal(statusData.mcp.registration.registered, true);
      assert.equal(
        statusData.mcp.registration.command,
        "/nix/store/new-hash-alma-memory/bin/alma-memory-mcp",
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("MCP and CLI support working_state rolling block without exposing an archive resource", async () => {
  await withTempEnv(async ({ cfg, almaDir, stateDir }) => {
    const now = () => new Date("2026-12-10T09:00:00Z");

    // 1. MCP resources/list exposes system/working_state.md but NOT archive/working_state.md.
    const resList = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "resources/list" },
      { cfg, now },
    );
    const uris = resList.result.resources.map((r) => r.uri);
    assert.ok(uris.includes("memory://system/working_state.md"));
    assert.equal(uris.includes("memory://archive/working_state.md"), false);

    // 2. MCP memory_upsert + memory_read_blocks + resources/read work for working_state.
    const upResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_upsert",
          arguments: {
            block: "working_state",
            key: "active-sprint",
            content: "主线：验证 working_state 的 MCP 与 CLI 读写。",
            timestamp: "2026-12-10T08:00:00Z",
          },
        },
      },
      { cfg, now },
    );
    assert.equal(upResp.result.structuredContent.changed, true);

    const readBlocksResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_read_blocks",
          arguments: { block: "working_state", include_archived: true },
        },
      },
      { cfg, now },
    );
    const wsBlock = readBlocksResp.result.structuredContent.blocks.working_state;
    assert.equal(wsBlock.meta.rolling, true);
    assert.equal(wsBlock.meta.limit_chars, 600);
    assert.equal(wsBlock.meta.ttl_hours, 72);
    assert.equal(wsBlock.entries.length, 1);
    assert.equal(wsBlock.archived, undefined);

    const readResResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "memory://system/working_state.md" } },
      { cfg, now },
    );
    assert.match(readResResp.result.contents[0].text, /mode: rolling/);
    assert.match(readResResp.result.contents[0].text, /active-sprint/);

    // Reading archive/working_state.md returns JSON-RPC error.
    const badArchResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "memory://archive/working_state.md" } },
      { cfg, now },
    );
    assert.ok(badArchResp.error);

    // 3. CLI `blocks working_state` and `status` report independent rolling budget.
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await main(
        ["--ignore-config-file", "--alma-dir", almaDir, "--state-dir", stateDir, ...args],
        { log: (l) => out.push(l), errorLog: (l) => err.push(l), now },
      );
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const blocksRes = await run(["blocks", "working_state", "--json"]);
    assert.equal(blocksRes.code, 0, blocksRes.stderr);
    const blocksJson = JSON.parse(blocksRes.stdout);
    assert.equal(blocksJson.working_state.entries.length, 1);

    const statusRes = await run(["status"]);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.hot.totalChars, 0);
    assert.ok(statusJson.hot.workingStateChars > 0);
    assert.equal(statusJson.hot.workingStateLimitChars, 600);
    assert.equal(statusJson.hot.blocks.working_state.mode, "rolling");
    assert.equal(statusJson.hot.blocks.working_state.ttlHours, 72);
    assert.equal(statusJson.hot.blocks.working_state.archivedEntries, 0);
  });
});

test("MCP and CLI support temporal conflict isolation (as_of / include_superseded), memory_fs, log resources, and ls/cat", async () => {
  await withTempEnv(async ({ cfg, almaDir, stateDir }) => {
    const now = () => new Date("2026-12-11T09:00:00Z");

    // 1. Seed a project-tagged session referencing a specific file path in cold archive.
    withColdDb(cfg.archiveDbPath, (db) => {
      ingestIntoColdArchive(db, {
        sessions: [
          {
            id: "s-file",
            source: "alma",
            title: "策略演进讨论",
            project: "/home/lynimbus/workspace/alma.nix",
            git_branch: "main",
            created_at: "2026-12-08T08:00:00Z",
            updated_at: "2026-12-08T08:05:00Z",
          },
        ],
        messages: [
          {
            id: "fm0",
            session_id: "s-file",
            role: "user",
            content: "初版在 hot-store.mjs 里使用旧版策略 v1。",
            created_at: "2026-12-08T08:00:00Z",
          },
          {
            id: "fm1",
            session_id: "s-file",
            role: "assistant",
            content: "已记录初版策略 v1。",
            created_at: "2026-12-08T08:05:00Z",
          },
        ],
      });
    });

    // 2. Seed v1 decision on Dec 8 (with provenance source `s-file/fm0`), then override on Dec 10.
    await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_upsert",
          arguments: {
            block: "decisions",
            key: "conflict-policy",
            content: "旧版策略 v1：未隔离冲突事实。",
            timestamp: "2026-12-08T08:00:00Z",
            source: "s-file/fm0",
          },
        },
      },
      { cfg, now: () => new Date("2026-12-08T09:00:00Z") },
    );
    await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_upsert",
          arguments: {
            block: "decisions",
            key: "conflict-policy",
            content: "新版策略 v2：按有效时间区间严格隔离冲突事实。",
            timestamp: "2026-12-10T08:00:00Z",
          },
        },
      },
      { cfg, now },
    );

    // 3. Alma native MCP tool discovery STILL picks `memory_search` (never confused by `memory_fs`).
    const listResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      { cfg, now },
    );
    const picked = simulateAlmaPickMemoryTool(listResp.result.tools);
    assert.equal(picked.name, "memory_search");
    assert.ok(listResp.result.tools.some((t) => t.name === "memory_fs"));

    // 4. Default MCP `memory_search` isolates out superseded v1 decision.
    const curSearch = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "策略 冲突", limit: 5 } },
      },
      { cfg, now },
    );
    const curMems = simulateAlmaParseMcpMemories(curSearch.result);
    assert.ok(curMems.some((m) => m.id === "hot:decisions:conflict-policy"));
    assert.equal(curMems.some((m) => m.id.startsWith("archive:decisions:conflict-policy")), false);

    // 5. MCP `memory_read_blocks` with `as_of: "2026-12-09"` reconstructs historical v1 block state.
    const asOfBlocks = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_read_blocks", arguments: { block: "decisions", as_of: "2026-12-09" } },
      },
      { cfg, now },
    );
    assert.equal(asOfBlocks.result.structuredContent.blocks.decisions.entries.length, 1);
    assert.match(asOfBlocks.result.structuredContent.blocks.decisions.entries[0].content, /旧版策略 v1/);

    // 6. MCP `memory_search` with direct `file` lookup finds `s-file/fm0` via full workspace path.
    const fileSearch = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { file: "pkgs/alma-memory/src/hot-store.mjs", project: "alma.nix" },
        },
      },
      { cfg, now },
    );
    assert.equal(fileSearch.result.structuredContent.count, 1);
    assert.equal(fileSearch.result.structuredContent.hits[0].match.message_id, "fm0");

    // 7. MCP `memory_fs`, `resources/templates/list`, and `resources/read` (`memory://logs/...`).
    const fsDirResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "memory_fs", arguments: { path: "/dates/2026-12-08" } },
      },
      { cfg, now },
    );
    assert.equal(fsDirResp.result.structuredContent.kind, "dir");
    assert.equal(fsDirResp.result.structuredContent.entries[0].session_id, "s-file");

    const fsCatResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "memory_fs", arguments: { path: "/dates/2026-12-08/alma/s-file.md#L0-L0" } },
      },
      { cfg, now },
    );
    assert.equal(fsCatResp.result.structuredContent.kind, "file");
    assert.equal(fsCatResp.result.structuredContent.messages.length, 1);
    assert.match(fsCatResp.result.structuredContent.markdown, /hot-store\.mjs/);

    const tplResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 9, method: "resources/templates/list" },
      { cfg, now },
    );
    assert.ok(tplResp.result.resourceTemplates.some((t) => t.uriTemplate === "memory://logs/dates/{date}"));

    const logIndexResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 10, method: "resources/read", params: { uri: "memory://logs/index.md" } },
      { cfg, now },
    );
    assert.match(logIndexResp.result.contents[0].text, /\/dates\/2026-12-08/);

    const logSessionResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri: "memory://logs/sessions/s-file" } },
      { cfg, now },
    );
    assert.match(logSessionResp.result.contents[0].text, /初版在 hot-store\.mjs/);

    // 8. CLI `ls`, `cat`, `search --file`, and `blocks --as-of`.
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await main(
        ["--ignore-config-file", "--alma-dir", almaDir, "--state-dir", stateDir, ...args],
        { log: (l) => out.push(l), errorLog: (l) => err.push(l), now },
      );
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const lsRes = await run(["ls", "/projects/alma.nix", "--json"]);
    assert.equal(lsRes.code, 0, lsRes.stderr);
    assert.equal(JSON.parse(lsRes.stdout).entries[0].session_id, "s-file");

    const catRes = await run(["cat", "/dates/2026-12-08/alma/s-file.md", "--grep", "hot-store.mjs"]);
    assert.equal(catRes.code, 0, catRes.stderr);
    assert.match(catRes.stdout, /初版在 hot-store\.mjs/);

    const asOfCli = await run(["blocks", "decisions", "--as-of", "2026-12-09", "--json"]);
    assert.equal(asOfCli.code, 0, asOfCli.stderr);
    assert.match(JSON.parse(asOfCli.stdout).blocks.decisions.entries[0].content, /旧版策略 v1/);

    const fileSearchCli = await run(["search", "--file", "pkgs/alma-memory/src/hot-store.mjs", "--json"]);
    assert.equal(fileSearchCli.code, 0, fileSearchCli.stderr);
    assert.equal(JSON.parse(fileSearchCli.stdout).hits[0].match.message_id, "fm0");
  });
});
