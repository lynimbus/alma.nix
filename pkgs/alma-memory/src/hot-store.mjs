/**
 * Hot-layer MemFS + Memory Blocks store (inspired by Letta Code).
 *
 * Layout inside `memoryDir`:
 *   system/
 *     profile.md       — Long-term user persona & background (长期画像)
 *     preferences.md   — Stable communication/tooling/workflow preferences (稳定偏好)
 *     decisions.md     — Currently active decisions (当前生效决策)
 *   archive/
 *     profile.md       — Superseded / retired / stale / demoted profile entries
 *     preferences.md   — Superseded / retired / stale / demoted preference entries
 *     decisions.md     — Superseded / retired / stale / demoted decision entries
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
  sanitizeSingleLine,
} from "./utils.mjs";

export const CORE_BLOCKS = ["profile", "preferences", "decisions"];

export const BLOCK_DEFINITIONS = {
  profile: {
    block: "profile",
    title: "长期画像",
    description:
      "用户长期稳定的身份背景、主力技术栈、核心项目与生活概况；仅记录高置信度事实，变化时以新结论覆盖旧条目。",
  },
  preferences: {
    block: "preferences",
    title: "稳定偏好",
    description:
      "用户的协作风格、表达偏好、工具链取向与长期习惯；偏好变更时直接顶掉旧条目，不堆叠矛盾规则。",
  },
  decisions: {
    block: "decisions",
    title: "当前生效决策",
    description:
      "当前仍在执行的架构方案、技术选型、工作流约定与阶段性决策；新决策立即覆盖旧账，过时或超预算条目沉底移出常驻层。",
  },
};

export const INJECTION_INSTRUCTIONS = `> 使用说明：以下记忆块为背景参考，**仅在与当前对话主题直接相关时自然使用**。不要生硬提及“我记得/记忆中写着”，不要在无关话题中强行套用或复述；若用户当下表述与记忆冲突，以用户当前最新说法为准。需要查证历史细节或原话时，请调用冷层检索工具（\`memory_search\` / \`memory_context\`）按关键词和时间范围调取原文，不要凭记忆猜测。`;

// Eviction priority when global hot budget is exceeded: decisions sink first, profile last.
const GLOBAL_EVICTION_ORDER = ["decisions", "preferences", "profile"];

export function getBlockConfig(blockName, hotConfig = DEFAULT_HOT_CONFIG) {
  const def = BLOCK_DEFINITIONS[blockName];
  if (!def) {
    throw new MemoryValidationError(
      `unknown memory block ${JSON.stringify(blockName)}; expected one of: ${CORE_BLOCKS.join(", ")}`,
    );
  }
  const merged = { ...DEFAULT_HOT_CONFIG, ...hotConfig };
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
  let pinned = false;

  // Parse trailing deterministic tags right-to-left: [src:...], [exp:...], [pinned]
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
    const pinMatch = /\s+`\[pinned\]`$/.exec(content);
    if (pinMatch && !pinned) {
      pinned = true;
      content = content.slice(0, pinMatch.index).trimEnd();
      changed = true;
    }
  }

  return { content: content.trim(), pinned, expires_at, source };
}

export function formatHotEntryLine(entry) {
  const tags = [];
  if (entry.pinned) {
    tags.push("`[pinned]`");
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
  const suffix = entry.source ? ` \`[src:${entry.source}]\`` : "";
  const reason = sanitizeSingleLine(entry.reason || "retired");
  return `- \`[${entry.key}]\` (${entry.observed_at} -> retired ${entry.retired_at} | ${reason}) ${entry.content}${suffix}`;
}

const HOT_LINE_RE = /^-\s+`\[([^\]]+)\]`\s+\(([^)]+)\)\s+(.+)$/;
const ARCHIVE_LINE_RE =
  /^-\s+`\[([^\]]+)\]`\s+\(([^\s)]+)\s+->\s+retired\s+([^\s|)]+)\s*\|\s*([^)]+)\)\s+(.+)$/;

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
    const { content, pinned, expires_at, source } = stripTrailingTags(match[3]);
    if (!content) {
      throw new MemoryValidationError(`empty content in ${blockName}.md for key ${key}`);
    }
    entries.push({
      key,
      observed_at,
      observed_at_ms,
      content,
      pinned,
      expires_at,
      source,
    });
  }

  return {
    meta: {
      block: blockName,
      title: typeof meta.title === "string" && meta.title ? meta.title : defaults.title,
      tier: "hot",
      description:
        typeof meta.description === "string" && meta.description
          ? meta.description
          : defaults.description,
      limit_chars: defaults.limit_chars,
      limit_entries: defaults.limit_entries,
      ttl_days: defaults.ttl_days,
      updated_at: typeof meta.updated_at === "string" ? meta.updated_at : null,
    },
    entries,
  };
}

export function parseArchiveBlockMarkdown(blockName, markdownText, hotConfig = DEFAULT_HOT_CONFIG) {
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
    const { content, source } = stripTrailingTags(match[5]);
    if (!content) continue;
    entries.push({
      key,
      observed_at,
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
    return "<!-- 暂无常驻条目 -->";
  }
  return block.entries.map((entry) => formatHotEntryLine(entry)).join("\n");
}

export function renderHotBlockMarkdown(block) {
  const fm = renderFrontmatter({
    block: block.meta.block,
    title: block.meta.title,
    tier: "hot",
    description: block.meta.description,
    limit_chars: block.meta.limit_chars,
    limit_entries: block.meta.limit_entries,
    ttl_days: block.meta.ttl_days,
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
  for (const name of CORE_BLOCKS) {
    const def = getBlockConfig(name, hotConfig);
    hot[name] = {
      meta: {
        block: name,
        title: def.title,
        tier: "hot",
        description: def.description,
        limit_chars: def.limit_chars,
        limit_entries: def.limit_entries,
        ttl_days: def.ttl_days,
        updated_at: nowIso,
      },
      entries: [],
    };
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
  return { hot, archive };
}

export function loadHotState(memoryDir, hotConfig = DEFAULT_HOT_CONFIG) {
  const state = createEmptyHotState(hotConfig, null);
  const systemDir = getHotSystemDir(memoryDir);
  const archiveDir = getHotArchiveDir(memoryDir);

  for (const name of CORE_BLOCKS) {
    const hotPath = path.join(systemDir, `${name}.md`);
    if (fs.existsSync(hotPath)) {
      state.hot[name] = parseHotBlockMarkdown(name, fs.readFileSync(hotPath, "utf8"), hotConfig);
    }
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
  for (const name of CORE_BLOCKS) {
    const hotPath = path.join(systemDir, `${name}.md`);
    const nextHot = renderHotBlockMarkdown(state.hot[name]);
    const prevHot = fs.existsSync(hotPath) ? fs.readFileSync(hotPath, "utf8") : null;
    if (prevHot !== nextHot) {
      atomicWriteText(hotPath, nextHot);
      writtenFiles.push(hotPath);
    }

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
  state.archive[blockName].entries.unshift({
    key: entry.key,
    observed_at: entry.observed_at,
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
    if (CORE_BLOCKS.includes(maybeBlock)) {
      return { block: maybeBlock, key: normalizeKey(maybeKey) };
    }
  }
  return { block: defaultBlock, key: normalizeKey(trimmed) };
}

function cloneHotState(state) {
  return structuredClone(state);
}

/**
 * Validate and normalize an incoming hot patch payload:
 *   { upserts?: [...], retire?: [...] }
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
    if (!CORE_BLOCKS.includes(item.block)) {
      throw new MemoryValidationError(
        `invalid upsert block ${JSON.stringify(item.block)}; expected one of ${CORE_BLOCKS.join(", ")}`,
      );
    }
    const key = normalizeKey(item.key);
    const content = sanitizeSingleLine(item.content);
    if (!content) {
      throw new MemoryValidationError(`upsert content cannot be empty for key ${key}`);
    }
    const observed_at = normalizeTimestamp(item.observed_at, "observed_at");
    const observed_at_ms = parseStrictTimestamp(observed_at, "observed_at").getTime();

    let expires_at = null;
    if (item.expires_at !== undefined && item.expires_at !== null && item.expires_at !== "") {
      expires_at = normalizeTimestamp(item.expires_at, "expires_at");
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
        supersedes.push(s.trim());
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
      supersedes,
      expires_at,
      pinned: Boolean(item.pinned),
      source,
      force: Boolean(item.force),
    });
  }

  const retire = [];
  for (const item of rawRetire) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MemoryValidationError("patch.retire item must be an object");
    }
    if (item.block !== undefined && item.block !== null && !CORE_BLOCKS.includes(item.block)) {
      throw new MemoryValidationError(
        `invalid retire block ${JSON.stringify(item.block)}; expected one of ${CORE_BLOCKS.join(", ")}`,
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

  return { upserts, retire };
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
  };

  // Refresh configured limits on each block's metadata.
  for (const name of CORE_BLOCKS) {
    const cfg = getBlockConfig(name, mergedConfig);
    next.hot[name].meta.limit_chars = cfg.limit_chars;
    next.hot[name].meta.limit_entries = cfg.limit_entries;
    next.hot[name].meta.ttl_days = cfg.ttl_days;
  }

  // 1. Explicit retire / invalidation operations.
  for (const op of patch.retire) {
    const candidateBlocks = op.block ? [op.block] : CORE_BLOCKS;
    for (const blockName of candidateBlocks) {
      const list = next.hot[blockName].entries;
      const idx = list.findIndex((e) => e.key === op.key);
      if (idx >= 0) {
        const [removed] = list.splice(idx, 1);
        archiveEntry(next, blockName, removed, op.retired_at, `invalidated: ${op.reason}`);
        touchedHotBlocks.add(blockName);
        touchedArchiveBlocks.add(blockName);
        summary.retired.push({ block: blockName, key: op.key, reason: op.reason });
      }
    }
  }

  // 2. Upserts with mandatory timestamp monotonicity & explicit override/supersedes.
  for (const op of patch.upserts) {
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
        existing.expires_at === op.expires_at &&
        existing.source === op.source &&
        existing.observed_at === op.observed_at
      ) {
        summary.unchanged.push({ block: op.block, key: op.key });
        continue;
      }
      // Replace old conclusion directly; archive the old version when the content actually changed.
      list.splice(existingIdx, 1);
      if (existing.content !== op.content) {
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
        archiveEntry(
          next,
          target.block,
          oldEntry,
          op.observed_at,
          `superseded by ${op.block}:${op.key}`,
        );
        touchedHotBlocks.add(target.block);
        touchedArchiveBlocks.add(target.block);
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
      content: op.content,
      pinned: op.pinned,
      expires_at: op.expires_at,
      source: op.source,
    });
    touchedHotBlocks.add(op.block);
  }

  // 3. Sort & sweep expired, stale (TTL), and per-block over-budget entries to archive/.
  for (const blockName of CORE_BLOCKS) {
    const block = next.hot[blockName];
    const cfg = getBlockConfig(blockName, mergedConfig);
    sortHotEntries(block.entries);

    // Pass 3a: explicit expires_at and block TTL sinking.
    const surviving = [];
    for (const entry of block.entries) {
      if (entry.expires_at) {
        const expMs = parseStrictTimestamp(entry.expires_at, "expires_at").getTime();
        if (expMs < nowMs) {
          archiveEntry(next, blockName, entry, nowIso, `expired (${entry.expires_at})`);
          touchedHotBlocks.add(blockName);
          touchedArchiveBlocks.add(blockName);
          summary.demoted.push({ block: blockName, key: entry.key, reason: "expired" });
          continue;
        }
      }
      if (!entry.pinned && cfg.ttl_days > 0) {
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

    // Pass 3b: per-block entry count and character budget sinking (oldest non-pinned sink first).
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

  // 4. Global hot-layer char budget enforcement.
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

  for (const blockName of CORE_BLOCKS) {
    const block = state.hot[blockName];
    const cfg = getBlockConfig(blockName, mergedConfig);
    const body = renderHotBlockBody(block);
    const usedChars = block.entries.length === 0 ? 0 : body.length;
    const updatedAttr = block.meta.updated_at ? ` updated_at="${block.meta.updated_at}"` : "";

    parts.push(
      `<block name="${blockName}" title="${block.meta.title}"${updatedAttr} chars="${usedChars}/${cfg.limit_chars}">`,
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
  for (const blockName of CORE_BLOCKS) {
    const block = state.hot[blockName];
    sections.push(`### ${blockName} (${block.meta.title})`);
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
