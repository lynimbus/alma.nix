/**
 * Hot-layer MemFS + Memory Blocks store (inspired by Letta Code).
 *
 * Layout inside `memoryDir`:
 *   system/
 *     profile.md        — Long-term user persona & background (长期画像)
 *     preferences.md    — Stable communication/tooling/workflow preferences (稳定偏好)
 *     decisions.md      — Currently active decisions (当前生效决策)
 *     working_state.md  — Rolling 72h dynamic state (近 72 小时动态状态，低预算滚动覆写，不归档)
 *   archive/
 *     profile.md        — Superseded / retired / stale / demoted profile entries
 *     preferences.md    — Superseded / retired / stale / demoted preference entries
 *     decisions.md      — Superseded / retired / stale / demoted decision entries
 *
 * Compiles resident `system/*.md` blocks into `MEMORY.md` with explicit natural-use
 * injection instructions and a compact progressive-disclosure archive/cold index.
 */

import fs from "node:fs";
import path from "node:path";

import { DEFAULT_HOT_CONFIG } from "./config.mjs";
import { MemoryValidationError } from "./errors.mjs";
import {
  atomicWriteText,
  formatUtcIsoSeconds,
  normalizeKey,
  normalizeTimestamp,
  parseStrictTimestamp,
  parseTimeBoundMs,
  sanitizeSingleLine,
} from "./utils.mjs";

export const CORE_BLOCKS = ["profile", "preferences", "decisions"];
export const ROLLING_BLOCKS = ["working_state"];
export const ALL_HOT_BLOCKS = [...CORE_BLOCKS, ...ROLLING_BLOCKS];
export const WORKING_STATE_BLOCK = "working_state";

export function isRollingBlock(blockName) {
  return ROLLING_BLOCKS.includes(blockName);
}

export const BLOCK_DEFINITIONS = {
  profile: {
    block: "profile",
    title: "长期画像",
    rolling: false,
    archive: true,
    description:
      "用户长期稳定的身份背景、主力技术栈、核心项目与生活概况；仅记录高置信度事实，变化时以新结论覆盖旧条目。",
  },
  preferences: {
    block: "preferences",
    title: "稳定偏好",
    rolling: false,
    archive: true,
    description:
      "用户的协作风格、表达偏好、工具链取向与长期习惯；偏好变更时直接顶掉旧条目，不堆叠矛盾规则。",
  },
  decisions: {
    block: "decisions",
    title: "当前生效决策",
    rolling: false,
    archive: true,
    description:
      "当前仍在执行的架构方案、技术选型、工作流约定与阶段性决策；新决策立即覆盖旧账，过时或超预算条目沉底移出常驻层。",
  },
  working_state: {
    block: "working_state",
    title: "近 72 小时动态状态",
    rolling: true,
    archive: false,
    description:
      "近 72 小时内高频推进的主线、当下卡点、近期精力与情绪基调；每次同步滚动覆写，超 72 小时自动淘汰，不进入长期归档。",
  },
};

export const INJECTION_INSTRUCTIONS = `> 使用说明：以下记忆块为背景参考，**仅在与当前对话主题直接相关时自然使用**。不要生硬提及“我记得/记忆中写着”，不要在无关话题中强行套用或复述；若用户当下表述与记忆冲突，以用户当前最新说法为准。需要查证历史细节、某个历史时点有效结论或原话时，请调用冷层检索/直查工具（\`memory_search\` / \`memory_context\` / \`memory_fs\`）按关键词、文件路径与时间范围调取原文，不要凭记忆猜测。`;

// Eviction priority when global hot budget is exceeded: decisions sink first, profile last.
const GLOBAL_EVICTION_ORDER = ["decisions", "preferences", "profile"];

export function getBlockConfig(blockName, hotConfig = DEFAULT_HOT_CONFIG) {
  const def = BLOCK_DEFINITIONS[blockName];
  if (!def) {
    throw new MemoryValidationError(
      `unknown memory block ${JSON.stringify(blockName)}; expected one of: ${ALL_HOT_BLOCKS.join(", ")}`,
    );
  }
  const merged = { ...DEFAULT_HOT_CONFIG, ...hotConfig };
  if (def.rolling) {
    return {
      ...def,
      limit_chars: merged.workingStateLimitChars,
      limit_entries: merged.workingStateMaxEntries,
      ttl_days: 0,
      ttl_hours: merged.workingStateTtlHours,
    };
  }
  const limitCharsByBlock = {
    profile: merged.profileLimitChars,
    preferences: merged.preferencesLimitChars,
    decisions: merged.decisionsLimitChars,
  };
  const ttlDaysByBlock = {
    profile: merged.profileTtlDays,
    preferences: merged.preferencesTtlDays,
    decisions: merged.decisionsTtlDays,
  };
  return {
    ...def,
    limit_chars: limitCharsByBlock[blockName],
    limit_entries: merged.maxEntriesPerBlock,
    ttl_days: ttlDaysByBlock[blockName],
    ttl_hours: null,
  };
}

function parseFrontmatter(markdownText) {
  const text = markdownText.replace(/^\uFEFF/, "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { meta: {}, body: text };
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) {
    return { meta: {}, body: text };
  }
  const meta = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    let val = line.slice(colonIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (/^\d+$/.test(val)) {
      meta[key] = Number.parseInt(val, 10);
    } else {
      meta[key] = val;
    }
  }
  return { meta, body: match[2] };
}

function renderFrontmatter(meta) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null) continue;
    lines.push(`${k}: ${v}`);
  }
  lines.push("---");
  return lines.join("\n");
}

function stripTrailingTags(rawContent) {
  let content = rawContent.trim();
  let source = null;
  let expires_at = null;
  let valid_from = null;
  let pinned = false;

  // Parse trailing deterministic tags right-to-left: [src:...], [exp:...], [from:...], [pinned]
  let changed = true;
  while (changed) {
    changed = false;
    const srcMatch = /\s+`\[src:([^\]]+)\]`$/.exec(content);
    if (srcMatch && source === null) {
      source = srcMatch[1].trim();
      content = content.slice(0, srcMatch.index).trimEnd();
      changed = true;
      continue;
    }
    const expMatch = /\s+`\[exp:([^\]]+)\]`$/.exec(content);
    if (expMatch && expires_at === null) {
      expires_at = normalizeTimestamp(expMatch[1].trim(), "expires_at");
      content = content.slice(0, expMatch.index).trimEnd();
      changed = true;
      continue;
    }
    const fromMatch = /\s+`\[from:([^\]]+)\]`$/.exec(content);
    if (fromMatch && valid_from === null) {
      valid_from = normalizeTimestamp(fromMatch[1].trim(), "valid_from");
      content = content.slice(0, fromMatch.index).trimEnd();
      changed = true;
      continue;
    }
    const pinMatch = /\s+`\[pinned\]`$/.exec(content);
    if (pinMatch && !pinned) {
      pinned = true;
      content = content.slice(0, pinMatch.index).trimEnd();
      changed = true;
    }
  }

  return { content: content.trim(), pinned, valid_from, expires_at, source };
}

export function formatHotEntryLine(entry) {
  const tags = [];
  if (entry.pinned) {
    tags.push("`[pinned]`");
  }
  if (entry.valid_from && entry.valid_from !== entry.observed_at) {
    tags.push(`\`[from:${entry.valid_from}]\``);
  }
  if (entry.expires_at) {
    tags.push(`\`[exp:${entry.expires_at}]\``);
  }
  if (entry.source) {
    tags.push(`\`[src:${entry.source}]\``);
  }
  const suffix = tags.length > 0 ? ` ${tags.join(" ")}` : "";
  return `- \`[${entry.key}]\` (${entry.observed_at}) ${entry.content}${suffix}`;
}

export function formatArchiveEntryLine(entry) {
  const tags = [];
  if (entry.valid_from && entry.valid_from !== entry.observed_at) {
    tags.push(`\`[from:${entry.valid_from}]\``);
  }
  if (entry.source) {
    tags.push(`\`[src:${entry.source}]\``);
  }
  const suffix = tags.length > 0 ? ` ${tags.join(" ")}` : "";
  const reason = sanitizeSingleLine(entry.reason || "retired");
  return `- \`[${entry.key}]\` (${entry.observed_at} -> retired ${entry.retired_at} | ${reason}) ${entry.content}${suffix}`;
}

const HOT_LINE_RE = /^-\s+`\[([^\]]+)\]`\s+\(([^)]+)\)\s+(.+)$/;
const ARCHIVE_LINE_RE =
  /^-\s+`\[([^\]]+)\]`\s+\(([^\s)]+)\s+->\s+retired\s+([^\s|)]+)\s*\|\s*((?:[^()]|\([^()]*\))+)\)\s+(.+)$/;

export function parseHotBlockMarkdown(blockName, markdownText, hotConfig = DEFAULT_HOT_CONFIG) {
  const defaults = getBlockConfig(blockName, hotConfig);
  const { meta, body } = parseFrontmatter(markdownText || "");
  const entries = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("- ")) continue;
    const match = HOT_LINE_RE.exec(line);
    if (!match) {
      throw new MemoryValidationError(
        `malformed hot entry in ${blockName}.md (key and ISO timestamp required): ${line}`,
      );
    }
    const key = normalizeKey(match[1]);
    const observed_at = normalizeTimestamp(match[2], "observed_at");
    const observed_at_ms = parseStrictTimestamp(observed_at, "observed_at").getTime();
    const { content, pinned, valid_from, expires_at, source } = stripTrailingTags(match[3]);
    if (!content) {
      throw new MemoryValidationError(`empty content in ${blockName}.md for key ${key}`);
    }
    entries.push({
      key,
      observed_at,
      observed_at_ms,
      valid_from: valid_from ?? observed_at,
      content,
      pinned: defaults.rolling ? false : pinned,
      expires_at,
      source,
    });
  }

  return {
    meta: {
      block: blockName,
      title: typeof meta.title === "string" && meta.title ? meta.title : defaults.title,
      tier: "hot",
      rolling: Boolean(defaults.rolling),
      description:
        typeof meta.description === "string" && meta.description
          ? meta.description
          : defaults.description,
      limit_chars: defaults.limit_chars,
      limit_entries: defaults.limit_entries,
      ttl_days: defaults.ttl_days,
      ttl_hours: defaults.ttl_hours,
      updated_at: typeof meta.updated_at === "string" ? meta.updated_at : null,
    },
    entries,
  };
}

export function parseArchiveBlockMarkdown(blockName, markdownText, hotConfig = DEFAULT_HOT_CONFIG) {
  if (!CORE_BLOCKS.includes(blockName)) {
    throw new MemoryValidationError(
      `rolling memory block ${JSON.stringify(blockName)} does not use long-term archive`,
    );
  }
  const defaults = getBlockConfig(blockName, hotConfig);
  const { meta, body } = parseFrontmatter(markdownText || "");
  const entries = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("- ")) continue;
    const match = ARCHIVE_LINE_RE.exec(line);
    if (!match) continue;
    const key = normalizeKey(match[1]);
    const observed_at = normalizeTimestamp(match[2], "observed_at");
    const retired_at = normalizeTimestamp(match[3], "retired_at");
    const reason = match[4].trim();
    const { content, valid_from, source } = stripTrailingTags(match[5]);
    if (!content) continue;
    entries.push({
      key,
      observed_at,
      valid_from: valid_from ?? observed_at,
      retired_at,
      reason,
      content,
      source,
    });
  }

  return {
    meta: {
      block: blockName,
      title: `${defaults.title}（已沉底归档）`,
      tier: "archive",
      updated_at: typeof meta.updated_at === "string" ? meta.updated_at : null,
    },
    entries,
  };
}

export function renderHotBlockBody(block) {
  if (block.entries.length === 0) {
    return block.meta?.rolling ? "<!-- 暂无近 72 小时动态状态 -->" : "<!-- 暂无常驻条目 -->";
  }
  return block.entries.map((entry) => formatHotEntryLine(entry)).join("\n");
}

export function renderHotBlockMarkdown(block) {
  const fm = renderFrontmatter({
    block: block.meta.block,
    title: block.meta.title,
    tier: "hot",
    mode: block.meta.rolling ? "rolling" : undefined,
    description: block.meta.description,
    limit_chars: block.meta.limit_chars,
    limit_entries: block.meta.limit_entries,
    ttl_days: block.meta.rolling ? undefined : block.meta.ttl_days,
    ttl_hours: block.meta.rolling ? block.meta.ttl_hours : undefined,
    updated_at: block.meta.updated_at ?? "",
  });
  return `${fm}\n\n# ${block.meta.title}\n\n${renderHotBlockBody(block)}\n`;
}

export function renderArchiveBlockMarkdown(archiveBlock) {
  const fm = renderFrontmatter({
    block: archiveBlock.meta.block,
    title: archiveBlock.meta.title,
    tier: "archive",
    updated_at: archiveBlock.meta.updated_at ?? "",
  });
  const body =
    archiveBlock.entries.length === 0
      ? "<!-- 暂无沉底归档条目 -->"
      : archiveBlock.entries.map((e) => formatArchiveEntryLine(e)).join("\n");
  return `${fm}\n\n# ${archiveBlock.meta.title}\n\n${body}\n`;
}

export function getHotSystemDir(memoryDir) {
  return path.join(memoryDir, "system");
}

export function getHotArchiveDir(memoryDir) {
  return path.join(memoryDir, "archive");
}

export function createEmptyHotState(hotConfig = DEFAULT_HOT_CONFIG, nowIso = null) {
  const hot = {};
  const archive = {};
  for (const name of ALL_HOT_BLOCKS) {
    const def = getBlockConfig(name, hotConfig);
    hot[name] = {
      meta: {
        block: name,
        title: def.title,
        tier: "hot",
        rolling: Boolean(def.rolling),
        description: def.description,
        limit_chars: def.limit_chars,
        limit_entries: def.limit_entries,
        ttl_days: def.ttl_days,
        ttl_hours: def.ttl_hours,
        updated_at: nowIso,
      },
      entries: [],
    };
    if (!def.rolling) {
      archive[name] = {
        meta: {
          block: name,
          title: `${def.title}（已沉底归档）`,
          tier: "archive",
          updated_at: nowIso,
        },
        entries: [],
      };
    }
  }
  return { hot, archive };
}

export function loadHotState(memoryDir, hotConfig = DEFAULT_HOT_CONFIG) {
  const state = createEmptyHotState(hotConfig, null);
  const systemDir = getHotSystemDir(memoryDir);
  const archiveDir = getHotArchiveDir(memoryDir);

  for (const name of ALL_HOT_BLOCKS) {
    const hotPath = path.join(systemDir, `${name}.md`);
    if (fs.existsSync(hotPath)) {
      state.hot[name] = parseHotBlockMarkdown(name, fs.readFileSync(hotPath, "utf8"), hotConfig);
    }
  }
  for (const name of CORE_BLOCKS) {
    const archPath = path.join(archiveDir, `${name}.md`);
    if (fs.existsSync(archPath)) {
      state.archive[name] = parseArchiveBlockMarkdown(
        name,
        fs.readFileSync(archPath, "utf8"),
        hotConfig,
      );
    }
  }
  return state;
}

export function saveHotState(memoryDir, state) {
  const systemDir = getHotSystemDir(memoryDir);
  const archiveDir = getHotArchiveDir(memoryDir);
  fs.mkdirSync(systemDir, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });

  const writtenFiles = [];
  for (const name of ALL_HOT_BLOCKS) {
    if (!state.hot[name]) continue;
    const hotPath = path.join(systemDir, `${name}.md`);
    const nextHot = renderHotBlockMarkdown(state.hot[name]);
    const prevHot = fs.existsSync(hotPath) ? fs.readFileSync(hotPath, "utf8") : null;
    if (prevHot !== nextHot) {
      atomicWriteText(hotPath, nextHot);
      writtenFiles.push(hotPath);
    }
  }
  for (const name of CORE_BLOCKS) {
    const archPath = path.join(archiveDir, `${name}.md`);
    const nextArch = renderArchiveBlockMarkdown(state.archive[name]);
    const prevArch = fs.existsSync(archPath) ? fs.readFileSync(archPath, "utf8") : null;
    if (prevArch !== nextArch) {
      atomicWriteText(archPath, nextArch);
      writtenFiles.push(archPath);
    }
  }
  return writtenFiles;
}

function sortHotEntries(entries) {
  entries.sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    if (a.observed_at_ms !== b.observed_at_ms) {
      return b.observed_at_ms - a.observed_at_ms;
    }
    return a.key.localeCompare(b.key);
  });
}

function archiveEntry(state, blockName, entry, retiredAt, reason) {
  if (isRollingBlock(blockName) || !state.archive[blockName]) {
    return;
  }
  state.archive[blockName].entries.unshift({
    key: entry.key,
    observed_at: entry.observed_at,
    valid_from: entry.valid_from ?? entry.observed_at,
    retired_at: retiredAt,
    reason,
    content: entry.content,
    source: entry.source ?? null,
  });
}

function parseSupersedeTarget(rawTarget, defaultBlock) {
  if (typeof rawTarget !== "string" || !rawTarget.trim()) {
    throw new MemoryValidationError("supersedes target must be a non-empty string");
  }
  const trimmed = rawTarget.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const maybeBlock = trimmed.slice(0, colonIdx).trim();
    const maybeKey = trimmed.slice(colonIdx + 1).trim();
    if (ALL_HOT_BLOCKS.includes(maybeBlock)) {
      return { block: maybeBlock, key: normalizeKey(maybeKey) };
    }
  }
  return { block: defaultBlock, key: normalizeKey(trimmed) };
}

function truncateEntryToCharLimit(entry, limitChars) {
  const rendered = formatHotEntryLine(entry);
  if (rendered.length <= limitChars) {
    return entry;
  }
  const overhead = formatHotEntryLine({ ...entry, content: "" }).length;
  const avail = limitChars - overhead;
  if (avail <= 0) {
    return null;
  }
  const truncated =
    avail === 1 ? entry.content.slice(0, 1) : `${entry.content.slice(0, avail - 1).trimEnd()}…`;
  return {
    ...entry,
    content: truncated || entry.content.slice(0, avail),
  };
}

function serializeEntriesForDiff(entries) {
  return JSON.stringify(
    entries.map((e) => ({
      key: e.key,
      observed_at: e.observed_at,
      valid_from: e.valid_from ?? e.observed_at,
      content: e.content,
      pinned: Boolean(e.pinned),
      expires_at: e.expires_at ?? null,
      source: e.source ?? null,
    })),
  );
}

function cloneHotState(state) {
  return structuredClone(state);
}

/**
 * Validate and normalize an incoming hot patch payload:
 *   { upserts?: [...], retire?: [...], working_state?: [...] | null }
 * Enforces mandatory ISO-8601 timestamps on every operation.
 */
export function validateHotPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new MemoryValidationError("hot patch must be a JSON object");
  }

  const rawUpserts = patch.upserts ?? [];
  const rawRetire = patch.retire ?? [];
  if (!Array.isArray(rawUpserts)) {
    throw new MemoryValidationError("patch.upserts must be an array");
  }
  if (!Array.isArray(rawRetire)) {
    throw new MemoryValidationError("patch.retire must be an array");
  }

  const upserts = [];
  for (const item of rawUpserts) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MemoryValidationError("patch.upserts item must be an object");
    }
    if (!ALL_HOT_BLOCKS.includes(item.block)) {
      throw new MemoryValidationError(
        `invalid upsert block ${JSON.stringify(item.block)}; expected one of ${ALL_HOT_BLOCKS.join(", ")}`,
      );
    }
    const rolling = isRollingBlock(item.block);
    const key = normalizeKey(item.key);
    const content = sanitizeSingleLine(item.content);
    if (!content) {
      throw new MemoryValidationError(`upsert content cannot be empty for key ${key}`);
    }
    const observed_at = normalizeTimestamp(item.observed_at, "observed_at");
    const observed_at_ms = parseStrictTimestamp(observed_at, "observed_at").getTime();

    let valid_from = observed_at;
    if (item.valid_from !== undefined && item.valid_from !== null && item.valid_from !== "") {
      valid_from = normalizeTimestamp(item.valid_from, "valid_from");
    }

    let expires_at = null;
    if (item.expires_at !== undefined && item.expires_at !== null && item.expires_at !== "") {
      expires_at = normalizeTimestamp(item.expires_at, "expires_at");
      const validFromMs = parseStrictTimestamp(valid_from, "valid_from").getTime();
      const expiresAtMs = parseStrictTimestamp(expires_at, "expires_at").getTime();
      if (validFromMs > expiresAtMs) {
        throw new MemoryValidationError(
          `valid_from (${valid_from}) cannot be after expires_at (${expires_at}) for key ${key}`,
        );
      }
    }

    const supersedes = [];
    if (item.supersedes !== undefined && item.supersedes !== null) {
      if (!Array.isArray(item.supersedes)) {
        throw new MemoryValidationError(`supersedes must be an array for key ${key}`);
      }
      for (const s of item.supersedes) {
        if (typeof s !== "string" || !s.trim()) {
          throw new MemoryValidationError(`supersedes entries must be non-empty strings for key ${key}`);
        }
        const trimmed = s.trim();
        if (rolling) {
          const parsedTarget = parseSupersedeTarget(trimmed, item.block);
          if (!isRollingBlock(parsedTarget.block)) {
            throw new MemoryValidationError(
              `rolling block ${item.block} cannot supersede slow block ${parsedTarget.block}:${parsedTarget.key}`,
            );
          }
        }
        supersedes.push(trimmed);
      }
    }

    const source =
      typeof item.source === "string" && item.source.trim()
        ? sanitizeSingleLine(item.source).replaceAll("]", "")
        : null;

    upserts.push({
      block: item.block,
      key,
      content,
      observed_at,
      observed_at_ms,
      valid_from,
      supersedes,
      expires_at,
      pinned: rolling ? false : Boolean(item.pinned),
      source,
      force: Boolean(item.force),
    });
  }

  const retire = [];
  for (const item of rawRetire) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MemoryValidationError("patch.retire item must be an object");
    }
    if (item.block !== undefined && item.block !== null && !ALL_HOT_BLOCKS.includes(item.block)) {
      throw new MemoryValidationError(
        `invalid retire block ${JSON.stringify(item.block)}; expected one of ${ALL_HOT_BLOCKS.join(", ")}`,
      );
    }
    const key = normalizeKey(item.key);
    const retired_at = normalizeTimestamp(item.retired_at, "retired_at");
    const reason = sanitizeSingleLine(item.reason || "invalidated");
    retire.push({
      block: item.block ?? null,
      key,
      retired_at,
      reason: reason || "invalidated",
    });
  }

  let working_state = null;
  if (patch.working_state !== undefined && patch.working_state !== null) {
    if (!Array.isArray(patch.working_state)) {
      throw new MemoryValidationError("patch.working_state must be an array or null");
    }
    working_state = [];
    for (const item of patch.working_state) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new MemoryValidationError("patch.working_state item must be an object");
      }
      const key = normalizeKey(item.key);
      const content = sanitizeSingleLine(item.content);
      if (!content) {
        throw new MemoryValidationError(`working_state content cannot be empty for key ${key}`);
      }
      const observed_at = normalizeTimestamp(item.observed_at, "observed_at");
      const observed_at_ms = parseStrictTimestamp(observed_at, "observed_at").getTime();

      let valid_from = observed_at;
      if (item.valid_from !== undefined && item.valid_from !== null && item.valid_from !== "") {
        valid_from = normalizeTimestamp(item.valid_from, "valid_from");
      }

      let expires_at = null;
      if (item.expires_at !== undefined && item.expires_at !== null && item.expires_at !== "") {
        expires_at = normalizeTimestamp(item.expires_at, "expires_at");
        if (
          parseStrictTimestamp(valid_from, "valid_from").getTime() >
          parseStrictTimestamp(expires_at, "expires_at").getTime()
        ) {
          throw new MemoryValidationError(
            `valid_from (${valid_from}) cannot be after expires_at (${expires_at}) for working_state key ${key}`,
          );
        }
      }

      const source =
        typeof item.source === "string" && item.source.trim()
          ? sanitizeSingleLine(item.source).replaceAll("]", "")
          : null;

      working_state.push({
        key,
        content,
        observed_at,
        observed_at_ms,
        valid_from,
        expires_at,
        pinned: false,
        source,
      });
    }
  }

  return { upserts, retire, working_state };
}

function findOldestEvictableIndex(entries) {
  // Entries are sorted pinned DESC, observed_at_ms DESC, so scan from the bottom.
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (!entries[i].pinned) {
      return i;
    }
  }
  return -1;
}

/**
 * Apply validated upserts, explicit retirements/overrides, and staleness/budget sinking
 * to a hot memory state without mutating the caller's object.
 */
export function applyHotPatch(
  initialState,
  rawPatch,
  { now = new Date(), hotConfig = DEFAULT_HOT_CONFIG } = {},
) {
  const patch = validateHotPatch(rawPatch);
  const mergedConfig = { ...DEFAULT_HOT_CONFIG, ...hotConfig };
  const nowDt = now instanceof Date ? now : parseStrictTimestamp(String(now), "now");
  const nowIso = formatUtcIsoSeconds(nowDt);
  const nowMs = nowDt.getTime();

  const next = cloneHotState(initialState);
  const emptyBaseline = createEmptyHotState(mergedConfig, null);
  for (const name of ALL_HOT_BLOCKS) {
    if (!next.hot[name]) {
      next.hot[name] = emptyBaseline.hot[name];
    }
  }
  const prevRollingSerialized = {};
  for (const name of ROLLING_BLOCKS) {
    prevRollingSerialized[name] = serializeEntriesForDiff(next.hot[name].entries);
  }

  const touchedHotBlocks = new Set();
  const touchedArchiveBlocks = new Set();

  const summary = {
    added: [],
    overridden: [],
    superseded: [],
    retired: [],
    demoted: [],
    staleIgnored: [],
    unchanged: [],
    workingStateUpdated: false,
  };

  // Refresh configured limits on each block's metadata.
  for (const name of ALL_HOT_BLOCKS) {
    const cfg = getBlockConfig(name, mergedConfig);
    next.hot[name].meta.rolling = Boolean(cfg.rolling);
    next.hot[name].meta.limit_chars = cfg.limit_chars;
    next.hot[name].meta.limit_entries = cfg.limit_entries;
    next.hot[name].meta.ttl_days = cfg.ttl_days;
    next.hot[name].meta.ttl_hours = cfg.ttl_hours;
  }

  // 1. Explicit retire / invalidation operations.
  for (const op of patch.retire) {
    const candidateBlocks = op.block ? [op.block] : ALL_HOT_BLOCKS;
    for (const blockName of candidateBlocks) {
      const list = next.hot[blockName].entries;
      const idx = list.findIndex((e) => e.key === op.key);
      if (idx >= 0) {
        const [removed] = list.splice(idx, 1);
        if (!isRollingBlock(blockName)) {
          archiveEntry(next, blockName, removed, op.retired_at, `invalidated: ${op.reason}`);
          touchedArchiveBlocks.add(blockName);
        }
        touchedHotBlocks.add(blockName);
        summary.retired.push({ block: blockName, key: op.key, reason: op.reason });
      }
    }
  }

  // 2. Upserts with mandatory timestamp monotonicity & explicit override/supersedes.
  for (const op of patch.upserts) {
    const rolling = isRollingBlock(op.block);
    const list = next.hot[op.block].entries;
    const existingIdx = list.findIndex((e) => e.key === op.key);

    if (existingIdx >= 0) {
      const existing = list[existingIdx];
      if (existing.observed_at_ms > op.observed_at_ms && !op.force) {
        summary.staleIgnored.push({
          block: op.block,
          key: op.key,
          incomingAt: op.observed_at,
          existingAt: existing.observed_at,
        });
        continue;
      }
      if (
        existing.content === op.content &&
        existing.pinned === op.pinned &&
        (existing.valid_from ?? existing.observed_at) === (op.valid_from ?? op.observed_at) &&
        existing.expires_at === op.expires_at &&
        existing.source === op.source &&
        existing.observed_at === op.observed_at
      ) {
        summary.unchanged.push({ block: op.block, key: op.key });
        continue;
      }
      // Replace old conclusion directly; archive the old version only for slow-variable blocks.
      list.splice(existingIdx, 1);
      if (!rolling && existing.content !== op.content) {
        archiveEntry(next, op.block, existing, op.observed_at, `superseded by ${op.key}`);
        touchedArchiveBlocks.add(op.block);
      }
      summary.overridden.push({
        block: op.block,
        key: op.key,
        previousContent: existing.content,
        previousAt: existing.observed_at,
      });
    } else {
      summary.added.push({ block: op.block, key: op.key });
    }

    // Retire any explicitly superseded keys (same block or cross-block `block:key`).
    for (const rawTarget of op.supersedes) {
      const target = parseSupersedeTarget(rawTarget, op.block);
      if (target.block === op.block && target.key === op.key) {
        continue;
      }
      const targetList = next.hot[target.block].entries;
      const tIdx = targetList.findIndex((e) => e.key === target.key);
      if (tIdx >= 0) {
        const [oldEntry] = targetList.splice(tIdx, 1);
        if (!isRollingBlock(target.block)) {
          archiveEntry(
            next,
            target.block,
            oldEntry,
            op.observed_at,
            `superseded by ${op.block}:${op.key}`,
          );
          touchedArchiveBlocks.add(target.block);
        }
        touchedHotBlocks.add(target.block);
        summary.superseded.push({
          block: target.block,
          key: target.key,
          by: `${op.block}:${op.key}`,
        });
      }
    }

    list.push({
      key: op.key,
      observed_at: op.observed_at,
      observed_at_ms: op.observed_at_ms,
      valid_from: op.valid_from ?? op.observed_at,
      content: op.content,
      pinned: rolling ? false : op.pinned,
      expires_at: op.expires_at,
      source: op.source,
    });
    touchedHotBlocks.add(op.block);
  }

  // 2b. Full rolling overwrite for `working_state` when supplied by distillation/sync.
  //     Never archives displaced rolling entries and never touches slow-variable blocks.
  if (patch.working_state !== null) {
    const deduped = new Map();
    for (const item of patch.working_state) {
      const prev = deduped.get(item.key);
      if (!prev || item.observed_at_ms >= prev.observed_at_ms) {
        deduped.set(item.key, {
          key: item.key,
          observed_at: item.observed_at,
          observed_at_ms: item.observed_at_ms,
          valid_from: item.valid_from ?? item.observed_at,
          content: item.content,
          pinned: false,
          expires_at: item.expires_at,
          source: item.source,
        });
      }
    }
    next.hot[WORKING_STATE_BLOCK].entries = [...deduped.values()];
  }

  // 3. Sort & sweep expired, stale (TTL), and per-block over-budget entries.
  //    Slow-variable blocks sink into archive/; rolling blocks evict without archiving.
  for (const blockName of ALL_HOT_BLOCKS) {
    const block = next.hot[blockName];
    const cfg = getBlockConfig(blockName, mergedConfig);
    const rolling = Boolean(cfg.rolling);
    sortHotEntries(block.entries);

    // Pass 3a: explicit expires_at and block TTL sinking / rolling expiry.
    const surviving = [];
    for (const entry of block.entries) {
      if (entry.expires_at) {
        const expMs = parseStrictTimestamp(entry.expires_at, "expires_at").getTime();
        if (expMs < nowMs) {
          if (!rolling) {
            archiveEntry(next, blockName, entry, nowIso, `expired (${entry.expires_at})`);
            touchedArchiveBlocks.add(blockName);
          }
          touchedHotBlocks.add(blockName);
          summary.demoted.push({
            block: blockName,
            key: entry.key,
            reason: "expired",
            ...(rolling ? { archived: false } : {}),
          });
          continue;
        }
      }
      if (rolling) {
        if (cfg.ttl_hours > 0) {
          const ageMs = nowMs - entry.observed_at_ms;
          if (ageMs > cfg.ttl_hours * 3_600_000) {
            summary.demoted.push({
              block: blockName,
              key: entry.key,
              reason: `stale (>${cfg.ttl_hours}h)`,
              archived: false,
            });
            continue;
          }
        }
      } else if (!entry.pinned && cfg.ttl_days > 0) {
        const ageMs = nowMs - entry.observed_at_ms;
        if (ageMs > cfg.ttl_days * 86_400_000) {
          archiveEntry(next, blockName, entry, nowIso, `stale (>${cfg.ttl_days}d)`);
          touchedHotBlocks.add(blockName);
          touchedArchiveBlocks.add(blockName);
          summary.demoted.push({
            block: blockName,
            key: entry.key,
            reason: `stale (>${cfg.ttl_days}d)`,
          });
          continue;
        }
      }
      surviving.push(entry);
    }
    block.entries = surviving;

    // Pass 3b: per-block entry count and character budget enforcement.
    if (rolling) {
      while (
        block.entries.length > cfg.limit_entries ||
        (block.entries.length > 1 && renderHotBlockBody(block).length > cfg.limit_chars)
      ) {
        const evicted = block.entries.pop();
        summary.demoted.push({
          block: blockName,
          key: evicted.key,
          reason: "budget",
          archived: false,
        });
      }
      if (block.entries.length === 1 && renderHotBlockBody(block).length > cfg.limit_chars) {
        const trimmed = truncateEntryToCharLimit(block.entries[0], cfg.limit_chars);
        if (trimmed) {
          block.entries[0] = trimmed;
        } else {
          const [evicted] = block.entries.splice(0, 1);
          summary.demoted.push({
            block: blockName,
            key: evicted.key,
            reason: "budget",
            archived: false,
          });
        }
      }
    } else {
      while (
        block.entries.length > cfg.limit_entries ||
        renderHotBlockBody(block).length > cfg.limit_chars
      ) {
        const evictIdx = findOldestEvictableIndex(block.entries);
        if (evictIdx < 0) {
          break;
        }
        const [evicted] = block.entries.splice(evictIdx, 1);
        archiveEntry(next, blockName, evicted, nowIso, "demoted (budget)");
        touchedHotBlocks.add(blockName);
        touchedArchiveBlocks.add(blockName);
        summary.demoted.push({ block: blockName, key: evicted.key, reason: "budget" });
      }
    }
  }

  // Reconcile actual rolling-block diffs so no-op rolling overwrites stay idempotent.
  for (const name of ROLLING_BLOCKS) {
    const afterSerialized = serializeEntriesForDiff(next.hot[name].entries);
    if (afterSerialized !== prevRollingSerialized[name]) {
      touchedHotBlocks.add(name);
      if (name === WORKING_STATE_BLOCK) {
        summary.workingStateUpdated = true;
      }
    } else {
      touchedHotBlocks.delete(name);
    }
  }

  // 4. Global hot-layer char budget enforcement (slow-variable CORE_BLOCKS only;
  //    working_state has its own independent 600-char budget and never affects slow blocks).
  const totalHotChars = () =>
    CORE_BLOCKS.reduce((sum, name) => sum + renderHotBlockBody(next.hot[name]).length, 0);

  while (totalHotChars() > mergedConfig.maxHotChars) {
    let evictedAny = false;
    for (const blockName of GLOBAL_EVICTION_ORDER) {
      const block = next.hot[blockName];
      const evictIdx = findOldestEvictableIndex(block.entries);
      if (evictIdx >= 0) {
        const [evicted] = block.entries.splice(evictIdx, 1);
        archiveEntry(next, blockName, evicted, nowIso, "demoted (global-budget)");
        touchedHotBlocks.add(blockName);
        touchedArchiveBlocks.add(blockName);
        summary.demoted.push({ block: blockName, key: evicted.key, reason: "global-budget" });
        evictedAny = true;
        break;
      }
    }
    if (!evictedAny) {
      break;
    }
  }

  for (const blockName of touchedHotBlocks) {
    next.hot[blockName].meta.updated_at = nowIso;
  }
  for (const blockName of touchedArchiveBlocks) {
    next.archive[blockName].meta.updated_at = nowIso;
  }

  const changed = touchedHotBlocks.size > 0 || touchedArchiveBlocks.size > 0;
  return { state: next, changed, summary };
}

/**
 * Compile resident hot memory blocks into a thin, prompt-ready MEMORY.md projection
 * with explicit natural-use instructions and progressive-disclosure archive pointers.
 */
export function compileHotMemoryMarkdown(
  state,
  { coldStats = null, hotConfig = DEFAULT_HOT_CONFIG } = {},
) {
  const mergedConfig = { ...DEFAULT_HOT_CONFIG, ...hotConfig };
  const parts = ["# Alma Memory (Hot Layer)", "", INJECTION_INSTRUCTIONS, "", "<memory_blocks>"];

  for (const blockName of ALL_HOT_BLOCKS) {
    const cfg = getBlockConfig(blockName, mergedConfig);
    const block = state.hot[blockName] ?? createEmptyHotState(mergedConfig, null).hot[blockName];
    const body = renderHotBlockBody(block);
    const usedChars = block.entries.length === 0 ? 0 : body.length;
    const updatedAttr = block.meta.updated_at ? ` updated_at="${block.meta.updated_at}"` : "";
    const rollingAttrs = cfg.rolling ? ` mode="rolling" ttl_hours="${cfg.ttl_hours}"` : "";

    parts.push(
      `<block name="${blockName}" title="${block.meta.title}"${rollingAttrs}${updatedAttr} chars="${usedChars}/${cfg.limit_chars}">`,
    );
    parts.push(`<!-- ${block.meta.description} -->`);
    parts.push(body);
    parts.push("</block>");
    parts.push("");
  }

  parts.push("</memory_blocks>");
  parts.push("");

  const archiveSummary = CORE_BLOCKS.map(
    (name) => `archive/${name}.md (${state.archive[name].entries.length})`,
  ).join(" | ");

  parts.push("<memory_archive_index>");
  parts.push(`已沉底归档：${archiveSummary}`);
  if (coldStats) {
    parts.push(
      `冷层原文库：${coldStats.sessionCount} 个会话 / ${coldStats.messageCount} 条原始消息（通过 MCP 工具 memory_search / memory_context 或 CLI \`alma-memory search\` 按关键词与时间范围调取相关性筛选摘要及前后原话）。`,
    );
    if (coldStats.externalObelisk?.available) {
      const ext = coldStats.externalObelisk;
      const extSources = (ext.sources ?? []).map((s) => `${s.source}(${s.messageCount})`).join(", ");
      const srcNote = extSources ? `，来源：${extSources}` : "";
      parts.push(
        `外部 Obelisk 补充库：${ext.sessionCount} 个会话 / ${ext.messageCount} 条消息${srcNote}（冷层检索默认联合查询并做轻量相关性筛选摘要）。`,
      );
    }
  } else {
    parts.push(
      "冷层原文库：可通过 MCP 工具 `memory_search` / `memory_context` 或 CLI `alma-memory search` 按关键词与时间范围调取相关性筛选摘要及前后原话。",
    );
  }
  parts.push("</memory_archive_index>");

  return `${parts.join("\n").trimEnd()}\n`;
}

/**
 * Format current hot blocks compactly for LLM distillation context so the model
 * can reuse existing keys, explicitly supersede stale claims, or retire old decisions.
 */
export function formatHotStateForPrompt(state) {
  const sections = [];
  for (const blockName of ALL_HOT_BLOCKS) {
    const block = state.hot[blockName];
    if (!block) continue;
    const headingSuffix = block.meta?.rolling
      ? ` — 滚动覆写，仅保留近 ${block.meta.ttl_hours ?? DEFAULT_HOT_CONFIG.workingStateTtlHours} 小时，上限 ${block.meta.limit_chars ?? DEFAULT_HOT_CONFIG.workingStateLimitChars} 字符`
      : "";
    sections.push(`### ${blockName} (${block.meta.title}${headingSuffix})`);
    if (block.entries.length === 0) {
      sections.push("(empty)");
    } else {
      for (const entry of block.entries) {
        sections.push(formatHotEntryLine(entry));
      }
    }
    sections.push("");
  }
  return sections.join("\n").trim();
}

/**
 * Best-effort migration helper: parse sections from a pre-existing monolithic MEMORY.md
 * into timestamped upserts for the new blocks.
 */
export function buildMigrationPatchFromLegacyMemory(legacyMarkdown, { now = new Date() } = {}) {
  const nowDt = now instanceof Date ? now : parseStrictTimestamp(String(now), "now");
  const nowIso = formatUtcIsoSeconds(nowDt);

  const upserts = [];
  let currentBlock = "profile";
  let skipRolling = false;
  let seq = 0;

  for (const rawLine of legacyMarkdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("## ")) {
      const heading = line.slice(3).trim();
      if (heading.includes("近 7 天") || heading.includes("动态摘要")) {
        skipRolling = true;
        continue;
      }
      skipRolling = false;
      if (/偏好|风格|习惯|preference/i.test(heading)) {
        currentBlock = "preferences";
      } else if (/决策|约定|原则|计划|decision/i.test(heading)) {
        currentBlock = "decisions";
      } else {
        currentBlock = "profile";
      }
      continue;
    }

    if (skipRolling) continue;
    if (line.startsWith("- ")) {
      const text = sanitizeSingleLine(line.slice(2));
      if (!text) continue;
      seq += 1;
      upserts.push({
        block: currentBlock,
        key: `migrated-${currentBlock}-${seq}`,
        content: text,
        observed_at: nowIso,
        source: "legacy:MEMORY.md",
      });
    }
  }

  return { upserts, retire: [] };
}

/**
 * Parse an archive entry's free-text reason into a normalized temporal validity status
 * and optional canonical supersession target (`block:key`).
 */
export function parseArchiveReason(reason, defaultBlock) {
  const trimmed = String(reason || "").trim();
  const supMatch = /^superseded by\s+([^\s|)]+)/i.exec(trimmed);
  if (supMatch) {
    try {
      const target = parseSupersedeTarget(supMatch[1], defaultBlock);
      return {
        validity_status: "superseded",
        superseded_by: `${target.block}:${target.key}`,
      };
    } catch {
      return { validity_status: "superseded", superseded_by: supMatch[1].trim() };
    }
  }
  if (/^invalidated\b/i.test(trimmed)) {
    return { validity_status: "retired", superseded_by: null };
  }
  if (/^expired\b/i.test(trimmed)) {
    return { validity_status: "expired", superseded_by: null };
  }
  if (/^(?:stale|demoted)\b/i.test(trimmed)) {
    return { validity_status: "demoted", superseded_by: null };
  }
  return { validity_status: "retired", superseded_by: null };
}

/**
 * Derive canonical temporal validity intervals `[valid_from, valid_until)` and supersession
 * lineage for all slow-variable hot & archive entries.
 *
 * Crucial conflict-isolation invariant:
 *   - `superseded`, `retired` (invalidated), and `expired` entries have closed validity intervals
 *     ending at `retired_at` (`valid_until`), isolating them from current-truth recall.
 *   - `demoted` / `stale` entries were merely evicted from the resident MEMORY.md budget and stay
 *     uncontradicted (`valid_until = null`) UNLESS a newer entry exists for the same `block:key`,
 *     in which case they transition to `superseded` ending at the successor's `valid_from`.
 */
export function buildTemporalMemoryRecords(hotState, { now = new Date() } = {}) {
  const nowDt = now instanceof Date ? now : parseStrictTimestamp(String(now), "now");
  const nowMs = nowDt.getTime();
  const records = [];

  for (const blockName of CORE_BLOCKS) {
    const hotEntries = hotState.hot?.[blockName]?.entries ?? [];
    const archEntries = hotState.archive?.[blockName]?.entries ?? [];

    // Collect valid_from timelines per key across hot + archive so budget-demoted entries
    // superseded later by a fresh entry on the same key get an exact closed interval.
    const timelineByKey = new Map();
    const recordTimeline = (key, validFrom, validFromMs, isHot) => {
      let arr = timelineByKey.get(key);
      if (!arr) {
        arr = [];
        timelineByKey.set(key, arr);
      }
      arr.push({ valid_from: validFrom, valid_from_ms: validFromMs, isHot });
    };

    for (const e of hotEntries) {
      const vf = e.valid_from ?? e.observed_at;
      const vfMs = parseStrictTimestamp(vf, "valid_from").getTime();
      recordTimeline(e.key, vf, vfMs, true);
    }
    for (const e of archEntries) {
      const vf = e.valid_from ?? e.observed_at;
      const vfMs = parseStrictTimestamp(vf, "valid_from").getTime();
      recordTimeline(e.key, vf, vfMs, false);
    }

    for (const arr of timelineByKey.values()) {
      arr.sort((a, b) => a.valid_from_ms - b.valid_from_ms);
    }

    for (const e of hotEntries) {
      const observedMs =
        e.observed_at_ms ?? parseStrictTimestamp(e.observed_at, "observed_at").getTime();
      const validFrom = e.valid_from ?? e.observed_at;
      const validFromMs = parseStrictTimestamp(validFrom, "valid_from").getTime();
      const validUntil = e.expires_at ?? null;
      const validUntilMs = validUntil
        ? parseStrictTimestamp(validUntil, "valid_until").getTime()
        : null;
      const validityStatus =
        validUntilMs !== null && validUntilMs <= nowMs ? "expired" : "active";

      records.push({
        id: `hot:${blockName}:${e.key}`,
        tier: "hot",
        block: blockName,
        key: e.key,
        content: e.content,
        observed_at: e.observed_at,
        observed_at_ms: observedMs,
        valid_from: validFrom,
        valid_from_ms: validFromMs,
        valid_until: validUntil,
        valid_until_ms: validUntilMs,
        retired_at: null,
        reason: null,
        validity_status: validityStatus,
        superseded_by: null,
        source: e.source ?? null,
        pinned: e.pinned ? 1 : 0,
      });
    }

    archEntries.forEach((e, idx) => {
      const observedMs = parseStrictTimestamp(e.observed_at, "observed_at").getTime();
      const validFrom = e.valid_from ?? e.observed_at;
      const validFromMs = parseStrictTimestamp(validFrom, "valid_from").getTime();
      const retiredMs = parseStrictTimestamp(e.retired_at, "retired_at").getTime();
      const parsed = parseArchiveReason(e.reason, blockName);

      let validityStatus = parsed.validity_status;
      let supersededBy = parsed.superseded_by;
      let validUntil = e.retired_at;
      let validUntilMs = retiredMs;

      if (validityStatus === "demoted") {
        const keyTimeline = timelineByKey.get(e.key) ?? [];
        const successor =
          keyTimeline.find((item) => item.valid_from_ms > validFromMs) ??
          keyTimeline.find((item) => item.isHot && item.valid_from_ms >= validFromMs) ??
          null;
        if (successor) {
          validityStatus = "superseded";
          supersededBy = `${blockName}:${e.key}`;
          validUntil = successor.valid_from;
          validUntilMs = successor.valid_from_ms;
        } else {
          validUntil = null;
          validUntilMs = null;
        }
      }

      records.push({
        id: `archive:${blockName}:${e.key}:${idx}`,
        tier: "archive",
        block: blockName,
        key: e.key,
        content: e.content,
        observed_at: e.observed_at,
        observed_at_ms: observedMs,
        valid_from: validFrom,
        valid_from_ms: validFromMs,
        valid_until: validUntil,
        valid_until_ms: validUntilMs,
        retired_at: e.retired_at,
        reason: e.reason,
        validity_status: validityStatus,
        superseded_by: supersededBy,
        source: e.source ?? null,
        pinned: 0,
      });
    });
  }

  return records;
}

/**
 * Reconstruct which slow-variable memory entries were valid at a specific point in time (`asOf`),
 * evaluating interval containment `valid_from <= asOf < valid_until` without mixing old/new facts.
 */
export function projectHotBlocksAsOf(hotState, asOf, { hotConfig = DEFAULT_HOT_CONFIG } = {}) {
  const asOfMs = parseTimeBoundMs(asOf, { isEnd: true });
  if (asOfMs === null) {
    throw new MemoryValidationError("as_of must be a valid ISO-8601 date or timestamp");
  }
  const asOfDt = new Date(asOfMs);
  const allRecords = buildTemporalMemoryRecords(hotState, { now: asOfDt });

  const bestByBlockKey = new Map();
  for (const r of allRecords) {
    if (r.valid_from_ms > asOfMs) continue;
    if (r.valid_until_ms !== null && r.valid_until_ms <= asOfMs) continue;
    const bk = `${r.block}:${r.key}`;
    const prev = bestByBlockKey.get(bk);
    if (
      !prev ||
      r.valid_from_ms > prev.valid_from_ms ||
      (r.valid_from_ms === prev.valid_from_ms && r.tier === "hot" && prev.tier !== "hot")
    ) {
      bestByBlockKey.set(bk, r);
    }
  }

  const blocks = {};
  for (const blockName of CORE_BLOCKS) {
    const cfg = getBlockConfig(blockName, hotConfig);
    const entries = [...bestByBlockKey.values()]
      .filter((r) => r.block === blockName)
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        if (b.valid_from_ms !== a.valid_from_ms) return b.valid_from_ms - a.valid_from_ms;
        return a.key.localeCompare(b.key);
      })
      .map((r) => ({
        key: r.key,
        content: r.content,
        observed_at: r.observed_at,
        valid_from: r.valid_from,
        valid_until: r.valid_until,
        validity_status: r.validity_status,
        superseded_by: r.superseded_by,
        tier: r.tier,
        source: r.source,
        pinned: Boolean(r.pinned),
      }));

    blocks[blockName] = {
      meta: {
        ...(hotState.hot?.[blockName]?.meta ?? {
          block: blockName,
          title: cfg.title,
          tier: "hot",
          rolling: false,
          description: cfg.description,
        }),
        as_of: formatUtcIsoSeconds(asOfDt),
      },
      entries,
    };
  }

  return {
    as_of: formatUtcIsoSeconds(asOfDt),
    blocks,
  };
}
