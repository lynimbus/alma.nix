/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio server
 * exposing hot memory blocks, Git audit/rollback, cold FTS5 verbatim search,
 * and Obelisk-compatible query tools + readable MCP resources.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { createObeliskQueryApi } from "./cold-store.mjs";
import { MemoryError } from "./errors.mjs";
import { getMemoryHistory } from "./git-store.mjs";
import {
  ALL_HOT_BLOCKS,
  CORE_BLOCKS,
  isRollingBlock,
  loadHotState,
  projectHotBlocksAsOf,
  renderHotBlockMarkdown,
} from "./hot-store.mjs";
import { searchColdWithSelector } from "./selector.mjs";
import { retireHotEntry, rollbackHotMemory, upsertHotEntry } from "./service.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = {
  name: "alma-memory",
  version: "0.1.0",
};

export const MCP_TOOLS = [
  {
    name: "memory_read_blocks",
    description:
      "Read resident hot memory blocks (profile, preferences, decisions, and rolling 72h working_state) with mandatory timestamps, optional sunken archive entries, or point-in-time `as_of` temporal projection.",
    inputSchema: {
      type: "object",
      properties: {
        block: {
          type: "string",
          enum: ALL_HOT_BLOCKS,
          description: "Optional single block name; omit to read all hot blocks.",
        },
        include_archived: {
          type: "boolean",
          description: "Include sunken/superseded archive entries alongside active hot entries.",
        },
        as_of: {
          type: "string",
          description:
            "Optional ISO-8601 date/timestamp for point-in-time temporal projection across hot + archive validity intervals.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_upsert",
    description:
      "Add or explicitly override an entry in a hot memory block (profile, preferences, decisions, or rolling 72h working_state). Slow-variable blocks sink superseded/stale entries to archive/; working_state rolls and expires without archiving.",
    inputSchema: {
      type: "object",
      required: ["block", "key", "content"],
      properties: {
        block: { type: "string", enum: ALL_HOT_BLOCKS },
        key: { type: "string", description: "Stable semantic key (e.g. nix-env, editor-choice)." },
        content: { type: "string", description: "Concise single-line fact or active decision." },
        timestamp: {
          type: "string",
          description: "Optional ISO-8601 observation timestamp (defaults to current UTC time).",
        },
        valid_from: {
          type: "string",
          description:
            "Optional ISO-8601 start of validity interval when distinct from observation timestamp.",
        },
        supersedes: {
          type: "array",
          items: { type: "string" },
          description: "Optional existing keys (or block:key) invalidated by this entry.",
        },
        expires_at: {
          type: "string",
          description: "Optional ISO-8601 expiration timestamp for temporary decisions.",
        },
        pinned: { type: "boolean", description: "Protect entry from TTL/budget demotion." },
        source: { type: "string", description: "Optional source reference (session_id/message_id)." },
        force: { type: "boolean", description: "Allow overwriting a newer timestamped entry." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_retire",
    description:
      "Explicitly invalidate/retire an active hot memory entry (slow-variable blocks move to archive/; working_state discards without archiving), recompiling MEMORY.md and committing to Git.",
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        block: { type: "string", enum: ALL_HOT_BLOCKS },
        key: { type: "string" },
        reason: { type: "string", description: "Why this memory entry is no longer active." },
        timestamp: { type: "string", description: "Optional ISO-8601 retirement timestamp." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_search",
    description:
      "Search structured memories (hot/archive/obelisk) and the cold lossless SQLite FTS5 conversation archive (including external Obelisk DB) by keywords, natural-language user messages, or time range. Returns Alma-native `memories` (`[{id, content}]`) plus relevance-filtered cold `hits` with verbatim surrounding turns.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords, phrase, or natural-language message (supports Chinese & English).",
        },
        context: {
          type: "string",
          description: "Optional current task or user prompt context used by the relevance selector.",
        },
        since: { type: "string", description: "Start date/timestamp (YYYY-MM-DD or ISO-8601)." },
        until: { type: "string", description: "End date/timestamp (YYYY-MM-DD or ISO-8601)." },
        as_of: {
          type: "string",
          description:
            "Point-in-time ISO date/timestamp; isolates structured memories and cold turns valid as of that moment.",
        },
        include_superseded: {
          type: "boolean",
          description:
            "Include superseded/retired/expired historical memories instead of isolating to currently valid facts (default false).",
        },
        project: {
          type: "string",
          description: "Filter sessions and hits by workspace/project path or name.",
        },
        file: {
          type: "string",
          description:
            "Direct lookup of conversations referencing a specific file path (e.g. pkgs/alma-memory/src/hot-store.mjs).",
        },
        session_id: { type: "string" },
        role: { type: "string", enum: ["user", "assistant"] },
        source: {
          type: "string",
          description: "Optional source filter (e.g. 'alma', 'obelisk', 'obelisk:claude').",
        },
        before: { type: "integer", minimum: 0, description: "Turns before match to include." },
        after: { type: "integer", minimum: 0, description: "Turns after match to include." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        include_obelisk: {
          type: "boolean",
          description:
            "Also query configured external Obelisk SQLite DB read-only (defaults to true when cold.obeliskDbPath is configured).",
        },
        include_memories: {
          type: "boolean",
          description:
            "Also include matching structured memories (hot/archive/obelisk) in the returned `memories` list alongside cold conversation hits (defaults to config mcp.includeMemories).",
        },
        select: {
          type: "boolean",
          description: "Enable or disable lightweight relevance filtering and summary.",
        },
        selector_mode: {
          type: "string",
          enum: ["auto", "heuristic", "llm", "off"],
          description: "Relevance selector mode override.",
        },
        max_selected: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum relevant hits kept by the selector (default 5).",
        },
        max_candidates: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum cold candidates fetched before relevance selection.",
        },
        exclude_message_ids: {
          type: "array",
          items: { type: "string" },
          description: "Already-surfaced message IDs (or candidate IDs) to exclude from selection.",
        },
        summary_only: {
          type: "boolean",
          description:
            "Progressive disclosure mode: return lightweight relevance summaries & match metadata without full surrounding context turns.",
        },
        raw_fts: { type: "boolean", description: "Treat query as raw SQLite FTS5 syntax." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_context",
    description:
      "Retrieve verbatim surrounding turns from a specific session (local archive or external Obelisk DB) around a message_id/turn_index, or slice by turn range, time window, role, or grep.",
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: { type: "string" },
        message_id: { type: "string" },
        turn_index: { type: "integer", minimum: 0 },
        from_turn: { type: "integer", minimum: 0 },
        to_turn: { type: "integer", minimum: 0 },
        since: { type: "string", description: "Optional start ISO date/timestamp within session." },
        until: { type: "string", description: "Optional end ISO date/timestamp within session." },
        role: { type: "string", enum: ["user", "assistant"] },
        grep: { type: "string", description: "Optional substring filter within the session." },
        source: { type: "string" },
        before: { type: "integer", minimum: 0 },
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
        include_obelisk: {
          type: "boolean",
          description:
            "Fall back to external Obelisk SQLite DB when session is not in local archive (defaults to true when configured).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_fs",
    description:
      "Browse and directly read raw archived conversation logs like a virtual filesystem (`/` root, `/dates/YYYY-MM-DD`, `/projects/<name>`, `/sources/<src>`, or session file `/dates/YYYY-MM-DD/<source>/<session_id>.md#L0-L20`), with optional file-path, project, time-range, turn-range, and grep filters.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Virtual log path to list or read (default '/'). Supports `#L<start>-L<end>` turn anchors on session files.",
        },
        project: { type: "string", description: "Filter by workspace/project path or name." },
        file: { type: "string", description: "Filter sessions referencing a specific file path." },
        source: { type: "string", description: "Optional source filter (e.g. 'alma', 'obelisk:claude')." },
        since: { type: "string", description: "Optional start ISO date/timestamp." },
        until: { type: "string", description: "Optional end ISO date/timestamp." },
        from_turn: { type: "integer", minimum: 0 },
        to_turn: { type: "integer", minimum: 0 },
        role: { type: "string", enum: ["user", "assistant"] },
        grep: { type: "string", description: "Optional substring filter when reading a session file." },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
        include_obelisk: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_history",
    description: "Inspect Git commit history of the hot MemFS memory repository.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_rollback",
    description:
      "Safely roll back hot memory blocks to a previous Git commit (creates a new restore commit without rewriting history) and recompile MEMORY.md.",
    inputSchema: {
      type: "object",
      required: ["commit"],
      properties: {
        commit: { type: "string", description: "Target Git commit SHA or ref." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "obelisk_query",
    description:
      "Obelisk-compatible query interface over the cold archive and external Obelisk DB (overview / sessions / search / messages / memories / fs / read-only sql).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["overview", "sessions", "search", "messages", "memories", "fs", "sql"],
        },
        path: { type: "string", description: "Virtual log filesystem path (for action='fs')." },
        query: { type: "string" },
        context: { type: "string" },
        session_id: { type: "string" },
        message_id: { type: "string" },
        turn_index: { type: "integer", minimum: 0 },
        from_turn: { type: "integer", minimum: 0 },
        to_turn: { type: "integer", minimum: 0 },
        grep: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        as_of: { type: "string" },
        active_only: { type: "boolean" },
        include_superseded: { type: "boolean" },
        project: { type: "string" },
        file: { type: "string" },
        role: { type: "string" },
        source: { type: "string" },
        block: { type: "string", enum: CORE_BLOCKS },
        tier: { type: "string", enum: ["hot", "archive", "obelisk"] },
        before: { type: "integer", minimum: 0 },
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
        sql: { type: "string", description: "Read-only SQL statement (for action='sql')." },
        params: { type: "array", description: "Positional SQL parameters." },
        target: {
          type: "string",
          enum: ["local", "obelisk"],
          description: "Target DB for action='sql' (default: 'local').",
        },
        include_obelisk: { type: "boolean" },
        select: { type: "boolean" },
        selector_mode: { type: "string", enum: ["auto", "heuristic", "llm", "off"] },
        max_selected: { type: "integer", minimum: 1, maximum: 50 },
        max_candidates: { type: "integer", minimum: 1, maximum: 100 },
        exclude_message_ids: { type: "array", items: { type: "string" } },
        summary_only: { type: "boolean" },
        raw_fts: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
];

export const MCP_RESOURCES = [
  {
    uri: "memory://compiled/MEMORY.md",
    name: "Compiled Hot Memory (MEMORY.md)",
    description: "Compiled resident hot memory blocks with usage instructions.",
    mimeType: "text/markdown",
  },
  ...ALL_HOT_BLOCKS.map((name) => ({
    uri: `memory://system/${name}.md`,
    name: `Hot Block: ${name}`,
    description: isRollingBlock(name)
      ? `Active 72h rolling dynamic state block (${name}).`
      : `Active resident memory block (${name}).`,
    mimeType: "text/markdown",
  })),
  ...CORE_BLOCKS.map((name) => ({
    uri: `memory://archive/${name}.md`,
    name: `Archive Block: ${name}`,
    description: `Superseded, retired, or sunken archive entries (${name}).`,
    mimeType: "text/markdown",
  })),
  {
    uri: "memory://logs/index.md",
    name: "Virtual Log Filesystem Root Index",
    description: "Directory overview of archived raw conversation logs by date, project, and source.",
    mimeType: "text/markdown",
  },
];

export const MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: "memory://logs/dates/{date}",
    name: "Daily Raw Conversation Log Directory",
    description: "List archived raw conversation sessions for a specific date (YYYY-MM-DD).",
    mimeType: "text/markdown",
  },
  {
    uriTemplate: "memory://logs/sessions/{session_id}",
    name: "Raw Conversation Session Transcript",
    description: "Read clean verbatim transcript turns for a specific session ID.",
    mimeType: "text/markdown",
  },
];

function toolResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

async function dispatchToolCall(name, args, { cfg, now, callSelectorApi, fetchImpl }) {
  const safeArgs = args && typeof args === "object" ? args : {};
  const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
    obeliskDbPath: cfg.cold.obeliskDbPath,
  });
  const includeObelisk =
    safeArgs.include_obelisk === undefined ? undefined : Boolean(safeArgs.include_obelisk);

  switch (name) {
    case "memory_read_blocks": {
      const state = loadHotState(cfg.memoryDir, cfg.hot);
      if (safeArgs.as_of) {
        const projected = projectHotBlocksAsOf(state, safeArgs.as_of, { hotConfig: cfg.hot });
        if (safeArgs.block) {
          if (isRollingBlock(safeArgs.block)) {
            return toolResult({
              as_of: projected.as_of,
              blocks: { [safeArgs.block]: { meta: state.hot[safeArgs.block].meta, entries: [] } },
            });
          }
          return toolResult({
            as_of: projected.as_of,
            blocks: { [safeArgs.block]: projected.blocks[safeArgs.block] },
          });
        }
        return toolResult(projected);
      }
      const selected = safeArgs.block ? [safeArgs.block] : ALL_HOT_BLOCKS;
      const blocks = {};
      for (const b of selected) {
        blocks[b] = {
          meta: state.hot[b].meta,
          entries: state.hot[b].entries,
          ...(safeArgs.include_archived && !isRollingBlock(b)
            ? { archived: state.archive[b].entries }
            : {}),
        };
      }
      return toolResult({ blocks });
    }

    case "memory_upsert": {
      const res = upsertHotEntry(
        cfg,
        {
          block: safeArgs.block,
          key: safeArgs.key,
          content: safeArgs.content,
          timestamp: safeArgs.timestamp,
          valid_from: safeArgs.valid_from,
          supersedes: safeArgs.supersedes,
          expires_at: safeArgs.expires_at,
          pinned: safeArgs.pinned,
          source: safeArgs.source,
          force: safeArgs.force,
        },
        { now: now() },
      );
      return toolResult({
        changed: res.changed,
        summary: res.summary,
        git: res.git,
      });
    }

    case "memory_retire": {
      const res = retireHotEntry(
        cfg,
        {
          block: safeArgs.block,
          key: safeArgs.key,
          reason: safeArgs.reason,
          timestamp: safeArgs.timestamp,
        },
        { now: now() },
      );
      return toolResult({
        changed: res.changed,
        summary: res.summary,
        git: res.git,
      });
    }

    case "memory_search": {
      const configuredTimeout = cfg.cold?.selector?.timeout ?? 15;
      const mcpTimeoutCap = cfg.mcp?.selectorTimeout ?? 5;
      const includeMemories =
        safeArgs.include_memories === undefined
          ? Boolean(cfg.mcp?.includeMemories ?? true)
          : Boolean(safeArgs.include_memories);
      const result = await searchColdWithSelector(obelisk, safeArgs.query ?? "", cfg, {
        contextHint: safeArgs.context ?? "",
        since: safeArgs.since,
        until: safeArgs.until,
        asOf: safeArgs.as_of,
        includeSuperseded: Boolean(safeArgs.include_superseded),
        project: safeArgs.project,
        file: safeArgs.file,
        sessionId: safeArgs.session_id,
        role: safeArgs.role,
        source: safeArgs.source,
        before: safeArgs.before ?? cfg.cold.contextBefore,
        after: safeArgs.after ?? cfg.cold.contextAfter,
        limit: safeArgs.limit,
        includeObelisk,
        includeMemories,
        requireQueryOrFilter: true,
        select: safeArgs.select,
        selectorMode: safeArgs.selector_mode,
        selectorTimeout: Math.min(configuredTimeout, mcpTimeoutCap),
        maxSelected: safeArgs.max_selected,
        maxCandidates: safeArgs.max_candidates,
        excludeMessageIds: safeArgs.exclude_message_ids,
        summaryOnly: Boolean(safeArgs.summary_only),
        rawFts: Boolean(safeArgs.raw_fts),
        callSelectorApi,
        fetchImpl,
        now: now(),
      });
      return toolResult(result);
    }

    case "memory_context": {
      const ctx = obelisk.messages(safeArgs.session_id, {
        messageId: safeArgs.message_id,
        turnIndex: safeArgs.turn_index,
        fromTurn: safeArgs.from_turn,
        toTurn: safeArgs.to_turn,
        since: safeArgs.since,
        until: safeArgs.until,
        role: safeArgs.role,
        grep: safeArgs.grep,
        source: safeArgs.source,
        before: safeArgs.before ?? cfg.cold.contextBefore,
        after: safeArgs.after ?? cfg.cold.contextAfter,
        limit: safeArgs.limit ?? 20,
        offset: safeArgs.offset ?? 0,
        includeObelisk,
      });
      return toolResult(ctx ?? { found: false, session_id: safeArgs.session_id });
    }

    case "memory_fs": {
      const res = obelisk.fs(safeArgs.path ?? "/", {
        project: safeArgs.project,
        file: safeArgs.file,
        source: safeArgs.source,
        since: safeArgs.since,
        until: safeArgs.until,
        fromTurn: safeArgs.from_turn,
        toTurn: safeArgs.to_turn,
        role: safeArgs.role,
        grep: safeArgs.grep,
        limit: safeArgs.limit ?? 50,
        offset: safeArgs.offset ?? 0,
        includeObelisk,
      });
      return toolResult(res);
    }

    case "memory_history": {
      const commits = getMemoryHistory(cfg.memoryDir, { limit: safeArgs.limit ?? 20 });
      return toolResult({ count: commits.length, commits });
    }

    case "memory_rollback": {
      const res = rollbackHotMemory(cfg, safeArgs.commit);
      return toolResult({
        targetCommit: res.targetCommit,
        committed: res.committed,
        commit: res.commit,
        message: res.message,
      });
    }

    case "obelisk_query": {
      const action = safeArgs.action;
      if (action === "overview") {
        return toolResult(obelisk.overview({ includeObelisk }));
      }
      if (action === "sessions") {
        const sessions = obelisk.sessions({
          source: safeArgs.source,
          since: safeArgs.since,
          until: safeArgs.until,
          query: safeArgs.query,
          project: safeArgs.project,
          file: safeArgs.file,
          limit: safeArgs.limit ?? 20,
          offset: safeArgs.offset ?? 0,
          includeObelisk,
        });
        return toolResult({ count: sessions.length, sessions });
      }
      if (action === "search") {
        const result = await searchColdWithSelector(obelisk, safeArgs.query ?? "", cfg, {
          contextHint: safeArgs.context ?? "",
          since: safeArgs.since,
          until: safeArgs.until,
          asOf: safeArgs.as_of,
          includeSuperseded: Boolean(safeArgs.include_superseded),
          project: safeArgs.project,
          file: safeArgs.file,
          sessionId: safeArgs.session_id,
          role: safeArgs.role,
          source: safeArgs.source,
          before: safeArgs.before ?? cfg.cold.contextBefore,
          after: safeArgs.after ?? cfg.cold.contextAfter,
          limit: safeArgs.limit,
          includeObelisk,
          select: safeArgs.select,
          selectorMode: safeArgs.selector_mode,
          maxSelected: safeArgs.max_selected,
          maxCandidates: safeArgs.max_candidates,
          excludeMessageIds: safeArgs.exclude_message_ids,
          summaryOnly: Boolean(safeArgs.summary_only),
          rawFts: Boolean(safeArgs.raw_fts),
          callSelectorApi,
          fetchImpl,
          now: now(),
        });
        return toolResult(result);
      }
      if (action === "messages") {
        const res = obelisk.messages(safeArgs.session_id, {
          messageId: safeArgs.message_id,
          turnIndex: safeArgs.turn_index,
          fromTurn: safeArgs.from_turn,
          toTurn: safeArgs.to_turn,
          since: safeArgs.since,
          until: safeArgs.until,
          role: safeArgs.role,
          grep: safeArgs.grep,
          source: safeArgs.source,
          before: safeArgs.before ?? cfg.cold.contextBefore,
          after: safeArgs.after ?? cfg.cold.contextAfter,
          limit: safeArgs.limit ?? 20,
          offset: safeArgs.offset ?? 0,
          includeObelisk,
        });
        return toolResult(res ?? { found: false });
      }
      if (action === "memories") {
        const memories = obelisk.memories({
          tier: safeArgs.tier,
          block: safeArgs.block,
          query: safeArgs.query,
          activeOnly: Boolean(safeArgs.active_only),
          asOf: safeArgs.as_of,
          since: safeArgs.since,
          until: safeArgs.until,
          now: now(),
          limit: safeArgs.limit ?? 50,
          includeObelisk,
        });
        return toolResult({ count: memories.length, memories });
      }
      if (action === "fs") {
        const res = obelisk.fs(safeArgs.path ?? "/", {
          project: safeArgs.project,
          file: safeArgs.file,
          source: safeArgs.source,
          since: safeArgs.since,
          until: safeArgs.until,
          fromTurn: safeArgs.from_turn,
          toTurn: safeArgs.to_turn,
          role: safeArgs.role,
          grep: safeArgs.grep,
          limit: safeArgs.limit ?? 50,
          offset: safeArgs.offset ?? 0,
          includeObelisk,
        });
        return toolResult(res);
      }
      if (action === "sql") {
        const rows = obelisk.sql(safeArgs.sql, safeArgs.params ?? [], {
          target: safeArgs.target ?? "local",
        });
        return toolResult({ count: rows.length, rows });
      }
      throw new MemoryError(`unknown obelisk_query action: ${JSON.stringify(action)}`);
    }

    default:
      throw new MemoryError(`unknown tool: ${name}`);
  }
}

function renderVirtualDirMarkdown(dirResult) {
  const lines = [`# Raw Conversation Logs: \`${dirResult.path}\``, ""];
  if (!dirResult.entries?.length) {
    lines.push("*(empty)*");
    return `${lines.join("\n")}\n`;
  }
  for (const e of dirResult.entries) {
    if (e.type === "dir") {
      const meta =
        e.session_count !== undefined
          ? `(${e.session_count} sessions, ${e.message_count} msgs${e.project ? ` | ${e.project}` : ""})`
          : e.description || `(${e.count ?? 0})`;
      lines.push(`- \`${e.path}\` — ${meta}`);
    } else {
      lines.push(
        `- \`${e.path}\` — ${e.title} (${e.source}, ${e.message_count} turns${e.project ? `, ${e.project}` : ""})`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function readResource(uri, cfg) {
  if (uri === "memory://compiled/MEMORY.md") {
    const text = fs.existsSync(cfg.compiledMemoryPath)
      ? fs.readFileSync(cfg.compiledMemoryPath, "utf8")
      : "";
    return { contents: [{ uri, mimeType: "text/markdown", text }] };
  }
  if (uri === "memory://logs/index.md" || /^memory:\/\/logs(?:\/.*)?$/i.test(uri)) {
    const obelisk = createObeliskQueryApi(cfg.archiveDbPath, {
      obeliskDbPath: cfg.cold.obeliskDbPath,
    });
    const rel =
      uri === "memory://logs/index.md" || uri === "memory://logs" || uri === "memory://logs/"
        ? "/"
        : uri.slice("memory://logs".length);
    const fsRes = obelisk.fs(rel, { limit: 100 });
    if (fsRes.kind === "not_found") {
      throw new MemoryError(`log resource not found: ${uri}`);
    }
    const text =
      fsRes.kind === "file" ? fsRes.markdown : renderVirtualDirMarkdown(fsRes);
    return { contents: [{ uri, mimeType: "text/markdown", text }] };
  }
  const match =
    /^memory:\/\/(?:(system)\/(profile|preferences|decisions|working_state)|(archive)\/(profile|preferences|decisions))\.md$/.exec(
      uri,
    );
  if (!match) {
    throw new MemoryError(`unknown resource URI: ${uri}`);
  }
  const dir = match[1] ?? match[3];
  const block = match[2] ?? match[4];
  const target = path.join(cfg.memoryDir, dir, `${block}.md`);
  let text;
  if (fs.existsSync(target)) {
    text = fs.readFileSync(target, "utf8");
  } else {
    const state = loadHotState(cfg.memoryDir, cfg.hot);
    text = dir === "system" ? renderHotBlockMarkdown(state.hot[block]) : "";
  }
  return { contents: [{ uri, mimeType: "text/markdown", text }] };
}

/**
 * Handle a single parsed JSON-RPC 2.0 request/notification object.
 * Returns a JSON-RPC response object, or `null` for notifications.
 */
export async function handleMcpMessage(
  msg,
  { cfg, now = () => new Date(), callSelectorApi, fetchImpl },
) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  const isNotification = msg.id === undefined;
  const ok = (result) => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) =>
    isNotification ? null : { jsonrpc: "2.0", id: msg.id, error: { code, message } };

  try {
    switch (msg.method) {
      case "initialize":
        return ok({
          protocolVersion: msg.params?.protocolVersion || MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: SERVER_INFO,
        });

      case "notifications/initialized":
      case "notifications/cancelled":
        return null;

      case "ping":
        return ok({});

      case "tools/list":
        return ok({ tools: MCP_TOOLS });

      case "tools/call": {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments ?? {};
        try {
          return ok(
            await dispatchToolCall(toolName, toolArgs, { cfg, now, callSelectorApi, fetchImpl }),
          );
        } catch (err) {
          return ok({
            content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
            isError: true,
          });
        }
      }

      case "resources/list":
        return ok({ resources: MCP_RESOURCES });

      case "resources/templates/list":
        return ok({ resourceTemplates: MCP_RESOURCE_TEMPLATES });

      case "resources/read": {
        const uri = msg.params?.uri;
        return ok(readResource(uri, cfg));
      }

      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    return fail(-32603, err?.message || String(err));
  }
}

/**
 * Run the newline-delimited JSON-RPC 2.0 MCP server on `input`/`output` streams.
 */
export function startMcpServer({
  cfg,
  input = process.stdin,
  output = process.stdout,
  now = () => new Date(),
  callSelectorApi,
  fetchImpl,
}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let queue = Promise.resolve();

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      queue = queue.then(async () => {
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch (err) {
          const parseErr = {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: `Parse error: ${err.message}` },
          };
          output.write(`${JSON.stringify(parseErr)}\n`);
          return;
        }
        const response = await handleMcpMessage(parsed, { cfg, now, callSelectorApi, fetchImpl });
        if (response !== null) {
          output.write(`${JSON.stringify(response)}\n`);
        }
      });
    });
    rl.on("close", () => {
      queue.finally(() => resolve(0));
    });
  });
}
