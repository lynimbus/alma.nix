/**
 * Lightweight cold-layer relevance selector & summarizer inspired by Claude Code's
 * `memorySelector` (`findRelevantMemories`):
 *   1. Represents over-fetched cold hits (local archive + external Obelisk DB) as
 *      a compact metadata manifest (never dumping full transcripts into the selector).
 *   2. Filters out noise, already-surfaced IDs, and overlapping redundant windows,
 *      keeping up to `maxSelected` (default 5) genuinely relevant hits.
 *   3. Produces per-hit relevance reasons/summaries plus a compact overall summary,
 *      while preserving verbatim `match` and `context` turns (or omitting `context`
 *      in `summaryOnly` progressive-disclosure mode).
 *
 * Supports:
 *   - `heuristic`: zero-network, deterministic local scoring & summarization
 *   - `llm`: fast OpenAI-compatible side-query (e.g. Magpie `group/all-fast-pool`)
 *   - `auto`: tries LLM side-query and falls back cleanly to `heuristic` on failure
 *   - `off`: bypasses relevance filtering and returns raw merged hits
 */

import { DEFAULT_API_URL, DEFAULT_COLD_SELECTOR_CONFIG, DEFAULT_MODEL } from "./config.mjs";
import { MemoryError, MemoryValidationError } from "./errors.mjs";
import {
  evaluateConceptMatch,
  extractQueryConcepts,
  isLowInformationQuery,
  QUERY_STOPWORDS,
  sanitizeSessionTitle,
  sanitizeSingleLine,
  stripSystemWrappers,
} from "./utils.mjs";

export const COLD_MEMORY_SELECTOR_SYSTEM_PROMPT = `你是一个冷层记忆相关性筛选器（参考 Claude Code memorySelector 思路）。
你会收到用户的检索查询（以及可选的当前任务上下文）和一组冷层候选对话的轻量清单（包含 id、来源、会话标题、时间、角色与简短片段）。

你的职责：
1. 严格筛选与当前查询/任务**真正相关**的候选条目，最多选择指定数量；若候选均为噪声或无关，请返回空数组 \`"selected": []\`，宁缺毋滥。
2. 对同一会话中重复或高度重叠的讨论去重，优先保留包含明确结论、根因、决策或关键原话的代表性命中；兼顾本地 Alma 与外部 Obelisk 来源的互补信息。
3. 严禁编造清单之外的事实或不存在的 id。
4. 为每条入选结果写一句简短的 \`reason\`（为何相关）与 \`summary\`（不失真的高密度要点摘要），并给出一句整体 \`overview\` 摘要。

你必须返回严格合法的 RFC 8259 JSON 对象（不要输出任何额外说明）：
{
  "selected": [
    {
      "id": "必须原样复制候选清单中的 id",
      "relevance": 0.92,
      "reason": "简短相关性依据",
      "summary": "一句忠实于原片段的要点摘要"
    }
  ],
  "overview": "对本次筛选结果的简明综合摘要"
}`;

export function buildCandidateId(hit) {
  return `${hit.source}|${hit.session_id}|${hit.match?.message_id ?? "unknown"}`;
}

function toTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const dt = new Date(raw.trim());
    if (!Number.isNaN(dt.getTime())) {
      return dt.getTime();
    }
  }
  return null;
}

function shortDate(raw) {
  const s = String(raw || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.slice(0, 10);
  }
  const ms = toTimestampMs(raw);
  if (ms !== null) {
    return new Date(ms).toISOString().slice(0, 10);
  }
  return "";
}

/**
 * Extract normalized query terms (Latin/technical identifiers + CJK runs & 2-grams)
 * for lightweight deterministic relevance scoring and snippet centering.
 */
export function extractQueryTerms(query = "", contextHint = "") {
  const cleanQuery = typeof query === "string" ? query.trim() : "";
  const cleanHint = typeof contextHint === "string" ? contextHint.trim() : "";
  if (!cleanQuery && !cleanHint) {
    return { phrases: [], terms: [], concepts: [] };
  }
  if (cleanQuery && isLowInformationQuery(cleanQuery) && (!cleanHint || isLowInformationQuery(cleanHint))) {
    return { phrases: [], terms: [], concepts: [] };
  }

  const combined = [cleanQuery, cleanHint].filter(Boolean).join(" ");
  const { concepts, terms, quotedPhrases } = extractQueryConcepts(combined, { maxConcepts: 24 });
  if (concepts.length === 0) {
    return { phrases: [], terms: [], concepts: [] };
  }

  const phrases = [...quotedPhrases];
  const rawQueryLower = cleanQuery.replaceAll('"', "").trim().toLowerCase();
  if (
    rawQueryLower &&
    rawQueryLower.length >= 2 &&
    !QUERY_STOPWORDS.has(rawQueryLower) &&
    !isLowInformationQuery(rawQueryLower) &&
    !phrases.includes(rawQueryLower)
  ) {
    phrases.push(rawQueryLower);
  }

  return { phrases, terms, concepts };
}

/**
 * Extract a compact single-line snippet centered around the earliest matching term.
 */
export function extractFocusedSnippet(rawText, terms = [], maxChars = 240) {
  const clean = sanitizeSingleLine(rawText || "");
  if (!clean) return "";
  const safeMax = Math.max(48, Number(maxChars) || 240);
  if (clean.length <= safeMax) {
    return clean;
  }

  const lower = clean.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  if (bestPos < 0 || bestPos < Math.floor(safeMax * 0.35)) {
    return `${clean.slice(0, safeMax - 3).trimEnd()}...`;
  }

  const lead = Math.floor(safeMax * 0.3);
  const start = Math.max(0, bestPos - lead);
  const end = Math.min(clean.length, start + safeMax - 6);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

function sanitizeHit(hit) {
  const cleanedMatchContent = stripSystemWrappers(hit.match?.content || "");
  if (!cleanedMatchContent) {
    return null;
  }
  const cleanedTitle = sanitizeSessionTitle(hit.session_title || "");
  const cleanedContext = Array.isArray(hit.context)
    ? hit.context
        .map((c) => {
          const content = c.is_match ? cleanedMatchContent : stripSystemWrappers(c.content || "");
          return { ...c, content };
        })
        .filter((c) => c.is_match || c.content.length > 0)
    : hit.context;

  return {
    ...hit,
    session_title: cleanedTitle,
    match: {
      ...hit.match,
      content: cleanedMatchContent,
    },
    ...(cleanedContext !== undefined ? { context: cleanedContext } : {}),
  };
}

/**
 * Build a compact Claude Code `memorySelector`-style candidate manifest from raw cold hits.
 * Excludes any hits already surfaced in the current session (`excludeMessageIds`).
 */
export function buildCandidateManifest(
  hits,
  { query = "", contextHint = "", snippetChars = 240, excludeMessageIds = [] } = {},
) {
  const excludeSet = new Set(
    (Array.isArray(excludeMessageIds) ? excludeMessageIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  const { terms } = extractQueryTerms(query, contextHint);

  const manifest = [];
  const hitById = new Map();
  let excludedCount = 0;

  for (const rawHit of hits) {
    const id = buildCandidateId(rawHit);
    const msgId = String(rawHit.match?.message_id ?? "");
    if (excludeSet.has(id) || (msgId && excludeSet.has(msgId))) {
      excludedCount += 1;
      continue;
    }
    if (hitById.has(id)) {
      continue;
    }
    const hit = sanitizeHit(rawHit);
    if (!hit) {
      continue;
    }
    hitById.set(id, hit);

    const neighbors = (hit.context ?? [])
      .filter((c) => !c.is_match)
      .slice(0, 2)
      .map((c) => `${c.role}: ${extractFocusedSnippet(c.content, terms, Math.min(80, Math.floor(snippetChars / 2)))}`)
      .join(" | ");

    manifest.push({
      id,
      source: hit.source,
      session_id: hit.session_id,
      session_title: hit.session_title || "(untitled)",
      message_id: msgId,
      turn_index: Number(hit.match?.turn_index ?? 0),
      role: hit.match?.role || "unknown",
      created_at: hit.match?.created_at || "",
      snippet: extractFocusedSnippet(hit.match?.content || "", terms, snippetChars),
      ...(neighbors ? { neighbor_hint: neighbors } : {}),
    });
  }

  return { manifest, hitById, excludedCount };
}

function countSourceDistribution(hits) {
  const sources = {};
  for (const h of hits) {
    const s = h.source || "unknown";
    sources[s] = (sources[s] || 0) + 1;
  }
  return sources;
}

function buildCompactOverviewText(selectedEntries, { candidateCount, query, sources }) {
  if (selectedEntries.length === 0) {
    const qLabel = query?.trim() ? `查询「${query.trim()}」` : "当前条件";
    return candidateCount === 0
      ? `冷层未检索到与${qLabel}匹配的记录。`
      : `从 ${candidateCount} 条冷层候选中未筛选出与${qLabel}高相关的记录。`;
  }

  const sourceParts = Object.entries(sources).map(([src, cnt]) => `${src}:${cnt}`);
  const dates = selectedEntries
    .map((e) => shortDate(e.hit.match?.created_at))
    .filter(Boolean)
    .sort();
  const dateSpan =
    dates.length === 0
      ? ""
      : dates[0] === dates[dates.length - 1]
        ? `，日期 ${dates[0]}`
        : `，时间跨度 ${dates[0]} ~ ${dates[dates.length - 1]}`;

  const header = `从 ${candidateCount} 条冷层候选中筛选出 ${selectedEntries.length} 条高相关记录（${sourceParts.join(", ")}${dateSpan}）：`;
  const bullets = selectedEntries.map((entry, idx) => {
    const date = shortDate(entry.hit.match?.created_at) || "unknown-date";
    const title = entry.hit.session_title || "(untitled)";
    return `${idx + 1}. [${entry.hit.source} | ${date} | ${title}] ${entry.selection.summary}`;
  });
  return `${header}\n${bullets.join("\n")}`;
}

function lookupHitConflict(hit, supersededSources) {
  if (!supersededSources || !hit?.session_id || !hit?.match?.message_id) {
    return null;
  }
  const composite = `${hit.session_id}/${hit.match.message_id}`;
  const info =
    supersededSources.bySessionMsg?.get(composite) ??
    supersededSources.byExactSource?.get(composite) ??
    null;
  if (!info) {
    return null;
  }
  return {
    status: info.validity_status,
    memory_key: `${info.block}:${info.key}`,
    valid_until: info.valid_until ?? null,
    superseded_by: info.superseded_by ?? null,
  };
}

function formatResultHits(selectedEntries, { summaryOnly = false } = {}) {
  return selectedEntries.map(({ hit, selection }) => {
    const base = {
      source: hit.source,
      session_id: hit.session_id,
      session_title: hit.session_title,
      ...(hit.project ? { project: hit.project } : {}),
      ...(hit.git_branch ? { git_branch: hit.git_branch } : {}),
      ...(hit.conflict ? { conflict: hit.conflict } : {}),
      selection,
      match: hit.match,
    };
    if (!summaryOnly) {
      base.context = hit.context;
    }
    return base;
  });
}

/**
 * Format a selected cold hit as an Alma-native MCP memory item (`{ id, content, ... }`).
 * Alma's native MCP memory parser reads `structuredContent.memories` and expects concise
 * `{ id, content }` objects ready for direct prompt injection.
 */
export function formatColdHitAsMemory(hit, selection = null) {
  const id = buildCandidateId(hit);
  const date = shortDate(hit.match?.created_at) || "unknown-date";
  const rawTitle = sanitizeSingleLine(hit.session_title || "(untitled)");
  const title = rawTitle.length > 60 ? `${rawTitle.slice(0, 57).trimEnd()}...` : rawTitle;
  const body = sanitizeSingleLine(selection?.summary || hit.match?.content || "");
  const clippedBody = body.length > 320 ? `${body.slice(0, 317).trimEnd()}...` : body;
  const conflictPrefix = hit.conflict
    ? `[历史旧记录·已于 ${shortDate(hit.conflict.valid_until) || "后续"} 由 ${hit.conflict.superseded_by || hit.conflict.memory_key} 更替] `
    : "";
  const anchor = `session=${hit.session_id}, msg=${hit.match?.message_id ?? "unknown"}`;
  return {
    id,
    content: `[cold/${hit.source} | ${date} | ${title}] ${conflictPrefix}${clippedBody} (${anchor})`,
    tier: "cold",
    source: hit.source,
    session_id: hit.session_id,
    session_title: hit.session_title || "(untitled)",
    message_id: hit.match?.message_id ?? "",
    timestamp: hit.match?.created_at ?? "",
    score: selection?.score ?? null,
    ...(hit.conflict ? { conflict: hit.conflict } : {}),
    ...(selection?.reason ? { reason: selection.reason } : {}),
  };
}

/**
 * Format a structured memory row (hot / archive / external obelisk) as an Alma-native
 * MCP memory item (`{ id, content, ... }`).
 */
export function formatStructuredMemoryItem(mem, score = null) {
  const tier = mem.tier || "hot";
  const block = mem.block || "memory";
  const validFrom = mem.valid_from || mem.observed_at || "";
  const validUntil = mem.valid_until ?? mem.retired_at ?? null;
  const validityStatus =
    mem.validity_status || (mem.retired_at ? "retired" : "active");
  const date = shortDate(validFrom || mem.observed_at) || "unknown-date";
  const key = sanitizeSingleLine(mem.key || mem.id || "");
  const body = sanitizeSingleLine(mem.content || "");
  const clippedBody = body.length > 320 ? `${body.slice(0, 317).trimEnd()}...` : body;

  let temporalNote = "";
  if (
    validityStatus === "superseded" ||
    validityStatus === "retired" ||
    validityStatus === "expired"
  ) {
    const untilDate = shortDate(validUntil) || validUntil || "ended";
    const detail = mem.superseded_by
      ? ` -> superseded by ${sanitizeSingleLine(mem.superseded_by)}`
      : mem.reason
        ? `: ${sanitizeSingleLine(mem.reason)}`
        : "";
    temporalNote = ` [valid ${date}..${untilDate}${detail}]`;
  } else if (validUntil) {
    temporalNote = ` [valid until ${shortDate(validUntil) || validUntil}]`;
  }

  return {
    id: String(mem.id),
    content: `[${tier}/${block} | ${date}${key ? ` | ${key}` : ""}] ${clippedBody}${temporalNote}`,
    tier,
    block,
    key,
    source: mem.source || "alma-memory",
    timestamp: mem.observed_at || "",
    valid_from: validFrom,
    valid_until: validUntil,
    validity_status: validityStatus,
    ...(mem.superseded_by ? { superseded_by: mem.superseded_by } : {}),
    score,
  };
}

/**
 * Score and filter structured memories (hot / archive / obelisk) against a query
 * so only genuinely relevant curated memories enter Alma's `memories` array.
 * Enforces conflict isolation by default (skipping superseded/retired/expired entries
 * and deduplicating active keys across tiers).
 */
export function selectRelevantStructuredMemories(
  structuredMemories,
  {
    query = "",
    contextHint = "",
    minScore = DEFAULT_COLD_SELECTOR_CONFIG.minScore,
    maxItems = 5,
    allowEmptyQuery = false,
    includeSuperseded = false,
  } = {},
) {
  if (!Array.isArray(structuredMemories) || structuredMemories.length === 0) {
    return [];
  }
  const cleanQuery = String(query ?? "").trim();
  const cleanHint = String(contextHint ?? "").trim();
  if (cleanQuery && isLowInformationQuery(cleanQuery) && (!cleanHint || isLowInformationQuery(cleanHint))) {
    return [];
  }

  const { phrases, concepts } = extractQueryTerms(cleanQuery, cleanHint);
  const hasQuerySignal = concepts.length > 0 || phrases.length > 0;
  if (!hasQuerySignal && !allowEmptyQuery) {
    return [];
  }
  const combinedQuery = [cleanQuery, cleanHint].filter(Boolean).join(" ");
  const safeMin = Math.max(0, Math.min(1, Number(minScore ?? DEFAULT_COLD_SELECTOR_CONFIG.minScore)));
  const safeMax = Math.max(1, Math.min(50, Number(maxItems) || 5));
  const denom = Math.max(1, Math.min(concepts.length, 4));

  const scored = [];
  for (const mem of structuredMemories) {
    const status = mem.validity_status || (mem.retired_at ? "retired" : "active");
    if (
      !includeSuperseded &&
      !allowEmptyQuery &&
      (status === "superseded" || status === "retired" || status === "expired")
    ) {
      continue;
    }

    const cleanedContent = stripSystemWrappers(String(mem.content || ""));
    if (!cleanedContent) {
      continue;
    }

    let score = 0;
    if (hasQuerySignal) {
      const contentLower = cleanedContent.toLowerCase();
      const keyLower = String(mem.key || "").toLowerCase();
      const blockLower = String(mem.block || "").toLowerCase();
      const headerText = `${keyLower} ${blockLower}`.trim();

      const evalRes = evaluateConceptMatch(cleanedContent, headerText, combinedQuery, {
        relaxed: concepts.length >= 2,
      });

      let phraseHit = false;
      for (const phrase of phrases) {
        if (contentLower.includes(phrase) || keyLower.includes(phrase)) {
          phraseHit = true;
          break;
        }
      }

      if (!evalRes.passed && !phraseHit) {
        continue;
      }

      score = Math.min(1, evalRes.matchedConcepts / denom) * 0.72;
      if (phraseHit) score += 0.18;
      if (evalRes.titleHit) score += 0.1;
      if (mem.tier === "hot") score += 0.04;
      if (status === "superseded" || status === "retired" || status === "expired") {
        score = Math.max(0.05, score - 0.18);
      }
    } else {
      // Point-in-time (`as_of`) structured memory recall without keywords.
      score = mem.tier === "hot" ? 0.88 : 0.78;
    }

    const rounded = Math.round(Math.min(1, Math.max(0, score)) * 100) / 100;
    if (hasQuerySignal && rounded < safeMin) {
      continue;
    }
    scored.push({
      item: formatStructuredMemoryItem({ ...mem, content: cleanedContent }, rounded),
      score: rounded,
      tierRank: mem.tier === "hot" ? 3 : mem.tier === "archive" ? 2 : 1,
      tsMs: toTimestampMs(mem.valid_from || mem.observed_at) ?? 0,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.tierRank !== a.tierRank) return b.tierRank - a.tierRank;
    return b.tsMs - a.tsMs;
  });

  if (!includeSuperseded) {
    const seenBlockKeys = new Set();
    const deduped = [];
    for (const entry of scored) {
      const bk = `${entry.item.block}:${entry.item.key}`;
      if (entry.item.key && seenBlockKeys.has(bk)) {
        continue;
      }
      if (entry.item.key) seenBlockKeys.add(bk);
      deduped.push(entry.item);
      if (deduped.length >= safeMax) break;
    }
    return deduped;
  }

  return scored.slice(0, safeMax).map((s) => s.item);
}

function buildSelectorPayload({
  enabled,
  mode,
  fallback = false,
  fallbackReason = null,
  skippedReason = null,
  candidateCount,
  excludedCount = 0,
  selectedEntries,
  overview,
  sources,
}) {
  return {
    enabled,
    mode,
    fallback,
    ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
    ...(skippedReason ? { skipped_reason: skippedReason } : {}),
    candidate_count: candidateCount,
    excluded_count: excludedCount,
    selected_count: selectedEntries.length,
    filtered_out_count: Math.max(0, candidateCount - selectedEntries.length),
    sources,
    overview,
    items: selectedEntries.map(({ id, hit, selection }) => ({
      id,
      source: hit.source,
      session_id: hit.session_id,
      session_title: hit.session_title || "(untitled)",
      message_id: hit.match?.message_id ?? "",
      turn_index: Number(hit.match?.turn_index ?? 0),
      role: hit.match?.role ?? "unknown",
      created_at: hit.match?.created_at ?? "",
      score: selection.score,
      reason: selection.reason,
      summary: selection.summary,
    })),
  };
}

function buildSkippedEmptyResult({ enabled, mode, reason, overview }) {
  return {
    memories: [],
    count: 0,
    total_candidates: 0,
    summary: overview,
    selector: buildSelectorPayload({
      enabled: enabled && mode !== "off",
      mode: !enabled || mode === "off" ? "off" : mode,
      skippedReason: reason,
      candidateCount: 0,
      excludedCount: 0,
      selectedEntries: [],
      overview,
      sources: {},
    }),
    hits: [],
  };
}

/**
 * Deterministic zero-network relevance scoring, deduplication, and lightweight summarization.
 */
export function selectColdHitsHeuristic(
  hits,
  {
    query = "",
    contextHint = "",
    maxSelected = DEFAULT_COLD_SELECTOR_CONFIG.maxSelected,
    minScore = DEFAULT_COLD_SELECTOR_CONFIG.minScore,
    snippetChars = DEFAULT_COLD_SELECTOR_CONFIG.snippetChars,
    excludeMessageIds = [],
    summaryOnly = false,
    overlapWindow = 2,
    supersededSources = null,
    now = new Date(),
  } = {},
) {
  const safeMaxSelected = Math.max(1, Math.min(50, Number(maxSelected) || 5));
  const safeMinScore = Math.max(0, Math.min(1, Number(minScore ?? DEFAULT_COLD_SELECTOR_CONFIG.minScore)));
  const cleanQuery = String(query ?? "").trim();
  const cleanHint = String(contextHint ?? "").trim();

  if (cleanQuery && isLowInformationQuery(cleanQuery) && (!cleanHint || isLowInformationQuery(cleanHint))) {
    return buildSkippedEmptyResult({
      enabled: true,
      mode: "heuristic",
      reason: "low_information_query",
      overview: "低信息量或闲聊短句，跳过记忆检索。",
    });
  }

  const { phrases, terms, concepts } = extractQueryTerms(cleanQuery, cleanHint);
  const hasQuerySignal = concepts.length > 0 || phrases.length > 0;
  const combinedQuery = [cleanQuery, cleanHint].filter(Boolean).join(" ");

  const { manifest, hitById, excludedCount } = buildCandidateManifest(hits, {
    query,
    contextHint,
    snippetChars,
    excludeMessageIds,
  });

  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const scored = manifest.map((item, idx) => {
    const rawHit = hitById.get(item.id);
    const conflict = lookupHitConflict(rawHit, supersededSources);
    const hit = conflict ? { ...rawHit, conflict } : rawHit;
    const contentText = String(hit.match?.content || "");
    const titleText = String(hit.session_title || "");
    const contentLower = contentText.toLowerCase();
    const titleLower = titleText.toLowerCase();
    const contextLower = (hit.context ?? [])
      .filter((c) => !c.is_match)
      .map((c) => String(c.content || "").toLowerCase())
      .join(" ");

    let score = 0;
    let matchedTerms = [];
    let titleHit = false;
    let phraseHit = false;
    let passesGate = true;

    if (hasQuerySignal) {
      const conceptEval = evaluateConceptMatch(contentText, titleText, combinedQuery, {
        relaxed: concepts.length >= 2,
      });
      titleHit = conceptEval.titleHit;
      matchedTerms = [...conceptEval.matchedTerms];

      for (const phrase of phrases) {
        if (contentLower.includes(phrase) || titleLower.includes(phrase)) {
          phraseHit = true;
          break;
        }
      }

      const hasDirectMatch = conceptEval.matchedConcepts > 0 || phraseHit;
      passesGate = conceptEval.passed || phraseHit;

      if (hasDirectMatch) {
        let contextOnlyMatches = 0;
        for (const concept of concepts) {
          if (conceptEval.matchedTerms.includes(concept.term)) continue;
          if (concept.variants.some((v) => contextLower.includes(v))) {
            contextOnlyMatches += 1;
          }
        }

        const denom = Math.max(1, Math.min(concepts.length || terms.length, 4));
        const directCoverage = Math.min(1, conceptEval.matchedConcepts / denom);
        const contextCoverage = Math.min(1, contextOnlyMatches / denom);

        // Weighted lexical + FTS rank + gentle recency score in [0, 1]
        score += directCoverage * 0.62;
        score += contextCoverage * 0.12;
        if (phraseHit) score += 0.16;
        if (titleHit) score += 0.08;

        if (typeof hit.match?.rank === "number" && Number.isFinite(hit.match.rank)) {
          // SQLite FTS5 bm25() returns negative scores (more negative = stronger match).
          const rankBonus = Math.min(0.08, Math.max(0.02, 0.08 / (1 + idx * 0.35)));
          score += rankBonus;
        }

        const tsMs = toTimestampMs(hit.match?.created_at);
        if (tsMs !== null && directCoverage > 0) {
          const ageDays = Math.max(0, (nowMs - tsMs) / 86_400_000);
          const recencyBonus = 0.04 / (1 + ageDays / 30);
          score += recencyBonus;
        }
      }

      // Guard against weak single-word scatter or zero-direct-match noise slipping through.
      if (!hasDirectMatch) {
        score = 0;
      } else if (!passesGate) {
        score = Math.min(score, Math.max(0, safeMinScore - 0.01));
      }
    } else {
      // Pure time-range browsing (no keyword): rank by recency cleanly.
      const tsMs = toTimestampMs(hit.match?.created_at) ?? 0;
      const ageDays = tsMs > 0 ? Math.max(0, (nowMs - tsMs) / 86_400_000) : 365;
      score = Math.max(0.3, 0.9 - Math.min(0.55, ageDays / 365));
    }

    if (conflict) {
      score = Math.max(0, score - 0.28);
    }

    const roundedScore = Math.round(Math.min(1, Math.max(0, score)) * 100) / 100;
    const uniqueMatched = [...new Set(matchedTerms)].slice(0, 4);

    let reason;
    if (!hasQuerySignal) {
      reason = `按时间范围召回（${item.source}，${shortDate(item.created_at) || "未知日期"}）`;
    } else if (uniqueMatched.length > 0 && passesGate) {
      const extras = [];
      if (phraseHit) extras.push("完整短语命中");
      if (titleHit) extras.push("会话标题相关");
      const extraText = extras.length > 0 ? `（${extras.join("、")}）` : "";
      reason = `命中关键词「${uniqueMatched.join("、")}」${extraText}，来源 ${item.source}`;
    } else {
      reason = `弱相关候选（来源 ${item.source}）`;
    }
    if (conflict) {
      reason += `（注意：关联旧结论已于 ${shortDate(conflict.valid_until) || "后续"} 失效/被 ${conflict.superseded_by || conflict.memory_key} 更替）`;
    }

    return {
      id: item.id,
      hit,
      item,
      score: roundedScore,
      passesGate,
      tsMs: toTimestampMs(item.created_at) ?? 0,
      selection: {
        score: roundedScore,
        reason,
        summary: item.snippet,
      },
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.tsMs - a.tsMs;
  });

  // Deduplicate overlapping turn windows within the same session and apply minScore + maxSelected.
  const selectedEntries = [];
  for (const cand of scored) {
    if (selectedEntries.length >= safeMaxSelected) {
      break;
    }
    if (hasQuerySignal && (!cand.passesGate || cand.score < safeMinScore)) {
      continue;
    }
    const overlapsExisting = selectedEntries.some(
      (prev) =>
        prev.hit.session_id === cand.hit.session_id &&
        Math.abs(Number(prev.hit.match?.turn_index ?? 0) - Number(cand.hit.match?.turn_index ?? 0)) <=
          overlapWindow,
    );
    if (overlapsExisting) {
      continue;
    }
    selectedEntries.push(cand);
  }

  const outHits = formatResultHits(selectedEntries, { summaryOnly });
  const memories = selectedEntries.map(({ hit, selection }) => formatColdHitAsMemory(hit, selection));
  const sources = countSourceDistribution(outHits);
  const overview = buildCompactOverviewText(selectedEntries, {
    candidateCount: manifest.length,
    query,
    sources,
  });

  return {
    memories,
    count: outHits.length,
    total_candidates: manifest.length,
    summary: overview,
    selector: buildSelectorPayload({
      enabled: true,
      mode: "heuristic",
      fallback: false,
      candidateCount: manifest.length,
      excludedCount,
      selectedEntries,
      overview,
      sources,
    }),
    hits: outHits,
  };
}

export function parseAndValidateSelectorResponse(rawText, validIds, maxSelected = 5) {
  if (typeof rawText !== "string") {
    throw new MemoryValidationError("selector model response must be a string");
  }
  let text = rawText.trim();
  if (text.startsWith("```")) {
    const match = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
    if (!match) {
      throw new MemoryValidationError("selector returned malformed fenced block instead of JSON");
    }
    text = match[1].trim();
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new MemoryValidationError(`selector returned invalid JSON: ${err.message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new MemoryValidationError("selector response must be a JSON object");
  }
  if (!Array.isArray(data.selected)) {
    throw new MemoryValidationError("selector response.selected must be an array");
  }

  const safeMax = Math.max(1, Math.min(50, Number(maxSelected) || 5));
  const seen = new Set();
  const selected = [];

  for (const entry of data.selected) {
    if (selected.length >= safeMax) break;
    if (typeof entry === "string") {
      if (!validIds.has(entry) || seen.has(entry)) continue;
      seen.add(entry);
      selected.push({ id: entry, relevance: 0.8, reason: "语义高度相关", summary: "" });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || !validIds.has(id) || seen.has(id)) continue;
    seen.add(id);

    const rawScore = Number(entry.relevance ?? entry.score ?? 0.8);
    const relevance = Number.isFinite(rawScore)
      ? Math.round(Math.min(1, Math.max(0, rawScore)) * 100) / 100
      : 0.8;
    const reason = sanitizeSingleLine(String(entry.reason || "语义高度相关"));
    const summary = sanitizeSingleLine(String(entry.summary || ""));
    selected.push({ id, relevance, reason, summary });
  }

  const overview =
    typeof data.overview === "string" && data.overview.trim()
      ? data.overview.trim()
      : null;

  return { selected, overview };
}

/**
 * Call an OpenAI-compatible fast LLM endpoint (e.g. Magpie `group/all-fast-pool`)
 * to run the Claude Code `memorySelector`-style side-query over the compact manifest.
 */
export async function callColdMemorySelectorApi(
  manifest,
  {
    query = "",
    contextHint = "",
    maxSelected = DEFAULT_COLD_SELECTOR_CONFIG.maxSelected,
    apiUrl = DEFAULT_API_URL,
    model = DEFAULT_MODEL,
    apiKey = null,
    timeout = DEFAULT_COLD_SELECTOR_CONFIG.timeout,
    fetchImpl = fetch,
  } = {},
) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const manifestLines = manifest.map((m, idx) => {
    const date = shortDate(m.created_at) || m.created_at || "unknown-date";
    const neighbor = m.neighbor_hint ? ` | 上下文提示: ${m.neighbor_hint}` : "";
    return `${idx + 1}. id="${m.id}" | source=${m.source} | date=${date} | title=${m.session_title} | role=${m.role}\n   snippet: ${m.snippet}${neighbor}`;
  });

  const userPrompt = [
    `检索查询：${query || "(无关键词，仅按时间范围浏览)"}`,
    ...(contextHint ? [`当前任务上下文：${contextHint}`] : []),
    `最多选择条数：${maxSelected}`,
    "",
    "候选冷层记忆清单（仅轻量摘要，按需筛选）：",
    ...manifestLines,
  ].join("\n");

  const body = {
    model,
    temperature: 0.1,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: COLD_MEMORY_SELECTOR_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
  };

  const post = async (payloadObj) => {
    let res;
    try {
      res = await fetchImpl(apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payloadObj),
        signal: AbortSignal.timeout(Math.max(1, Number(timeout) || 15) * 1000),
      });
    } catch (err) {
      throw new MemoryError(`selector API request failed: ${err.message}`, { cause: err });
    }
    const rawText = await res.text();
    if (!res.ok) {
      const err = new Error(rawText);
      err.status = res.status;
      err.body = rawText;
      throw err;
    }
    try {
      return JSON.parse(rawText);
    } catch (err) {
      throw new MemoryValidationError(`selector API returned non-JSON HTTP body: ${err.message}`);
    }
  };

  let respJson;
  try {
    respJson = await post(body);
  } catch (err) {
    if (err instanceof MemoryError) {
      throw err;
    }
    if (err?.status === 400 && String(err.body || "").includes("response_format")) {
      const fallbackBody = { ...body };
      delete fallbackBody.response_format;
      try {
        respJson = await post(fallbackBody);
      } catch (retryErr) {
        if (retryErr instanceof MemoryError) throw retryErr;
        throw new MemoryError(
          `selector API request failed: HTTP ${retryErr?.status ?? "err"} ${String(retryErr?.body || retryErr?.message || "").slice(0, 200)}`,
          { cause: retryErr },
        );
      }
    } else if (err?.status) {
      throw new MemoryError(`selector API HTTP ${err.status}: ${String(err.body || "").slice(0, 200)}`);
    } else {
      throw new MemoryError(`selector API request failed: ${err.message}`, { cause: err });
    }
  }

  const content = respJson?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new MemoryValidationError("selector chat completions message.content is missing");
  }

  const validIds = new Set(manifest.map((m) => m.id));
  return parseAndValidateSelectorResponse(content, validIds, maxSelected);
}

/**
 * Run relevance filtering & lightweight summary over raw cold hits.
 * Supports `mode`: `"off" | "heuristic" | "llm" | "auto"`.
 */
export async function selectRelevantColdHits(
  hits,
  {
    query = "",
    contextHint = "",
    enabled = true,
    mode = DEFAULT_COLD_SELECTOR_CONFIG.mode,
    maxCandidates = DEFAULT_COLD_SELECTOR_CONFIG.maxCandidates,
    maxSelected = DEFAULT_COLD_SELECTOR_CONFIG.maxSelected,
    minScore = DEFAULT_COLD_SELECTOR_CONFIG.minScore,
    snippetChars = DEFAULT_COLD_SELECTOR_CONFIG.snippetChars,
    excludeMessageIds = [],
    summaryOnly = false,
    apiUrl = DEFAULT_API_URL,
    model = DEFAULT_MODEL,
    apiKey = null,
    timeout = DEFAULT_COLD_SELECTOR_CONFIG.timeout,
    strictLlm = false,
    supersededSources = null,
    callSelectorApi = callColdMemorySelectorApi,
    fetchImpl = fetch,
    now = new Date(),
  } = {},
) {
  const effectiveMode = !enabled || mode === "off" ? "off" : mode;
  const safeMaxCandidates = Math.max(1, Math.min(100, Number(maxCandidates) || 20));
  const safeMaxSelected = Math.max(1, Math.min(50, Number(maxSelected) || 5));
  const cleanQuery = String(query ?? "").trim();
  const cleanHint = String(contextHint ?? "").trim();

  if (
    effectiveMode !== "off" &&
    cleanQuery &&
    isLowInformationQuery(cleanQuery) &&
    (!cleanHint || isLowInformationQuery(cleanHint))
  ) {
    return buildSkippedEmptyResult({
      enabled: true,
      mode: effectiveMode,
      reason: "low_information_query",
      overview: "低信息量或闲聊短句，跳过记忆检索。",
    });
  }

  if (effectiveMode === "off") {
    const { manifest, hitById, excludedCount } = buildCandidateManifest(hits, {
      query,
      contextHint,
      snippetChars,
      excludeMessageIds,
    });
    const kept = manifest.slice(0, safeMaxSelected).map((item) => {
      const rawHit = hitById.get(item.id);
      const conflict = lookupHitConflict(rawHit, supersededSources);
      return {
        id: item.id,
        hit: conflict ? { ...rawHit, conflict } : rawHit,
        selection: {
          score: null,
          reason: conflict
            ? `相关性筛选已关闭，按原始检索顺序返回（注意：关联旧结论已由 ${conflict.superseded_by || conflict.memory_key} 更替）`
            : "相关性筛选已关闭，按原始检索顺序返回",
          summary: item.snippet,
        },
      };
    });
    const outHits = formatResultHits(kept, { summaryOnly });
    const memories = kept.map(({ hit, selection }) => formatColdHitAsMemory(hit, selection));
    const sources = countSourceDistribution(outHits);
    const overview =
      outHits.length === 0
        ? "冷层未检索到匹配记录。"
        : `冷层返回 ${outHits.length} 条记录（未启用相关性筛选；来源：${Object.entries(sources)
            .map(([k, v]) => `${k}:${v}`)
            .join(", ")}）。`;
    return {
      memories,
      count: outHits.length,
      total_candidates: manifest.length,
      summary: overview,
      selector: buildSelectorPayload({
        enabled: false,
        mode: "off",
        candidateCount: manifest.length,
        excludedCount,
        selectedEntries: kept,
        overview,
        sources,
      }),
      hits: outHits,
    };
  }

  if (effectiveMode === "heuristic" || hits.length === 0) {
    return selectColdHitsHeuristic(hits, {
      query,
      contextHint,
      maxSelected: safeMaxSelected,
      minScore,
      snippetChars,
      excludeMessageIds,
      summaryOnly,
      supersededSources,
      now,
    });
  }

  // `auto` or `llm`: build compact manifest (capped at `maxCandidates`), call fast LLM selector,
  // and fall back cleanly to `heuristic` if LLM is unavailable (unless `strictLlm` is true).
  const { manifest: fullManifest, hitById, excludedCount } = buildCandidateManifest(hits, {
    query,
    contextHint,
    snippetChars,
    excludeMessageIds,
  });

  if (fullManifest.length === 0) {
    return selectColdHitsHeuristic([], {
      query,
      contextHint,
      maxSelected: safeMaxSelected,
      minScore,
      snippetChars,
      excludeMessageIds,
      summaryOnly,
      now,
    });
  }

  const trimmedManifest = fullManifest.slice(0, safeMaxCandidates);
  const manifestById = new Map(trimmedManifest.map((m) => [m.id, m]));

  try {
    const llmResult = await callSelectorApi(trimmedManifest, {
      query,
      contextHint,
      maxSelected: safeMaxSelected,
      apiUrl,
      model,
      apiKey,
      timeout,
      fetchImpl,
    });

    const selectedEntries = llmResult.selected.map((s) => {
      const m = manifestById.get(s.id);
      const rawHit = hitById.get(s.id);
      const conflict = lookupHitConflict(rawHit, supersededSources);
      return {
        id: s.id,
        hit: conflict ? { ...rawHit, conflict } : rawHit,
        selection: {
          score: s.relevance,
          reason: conflict
            ? `${s.reason || "语义相关"}（注意：关联旧结论已由 ${conflict.superseded_by || conflict.memory_key} 更替）`
            : s.reason || "语义相关",
          summary: s.summary || m?.snippet || "",
        },
      };
    });

    const outHits = formatResultHits(selectedEntries, { summaryOnly });
    const memories = selectedEntries.map(({ hit, selection }) => formatColdHitAsMemory(hit, selection));
    const sources = countSourceDistribution(outHits);
    const overview =
      llmResult.overview ||
      buildCompactOverviewText(selectedEntries, {
        candidateCount: trimmedManifest.length,
        query,
        sources,
      });

    return {
      memories,
      count: outHits.length,
      total_candidates: trimmedManifest.length,
      summary: overview,
      selector: buildSelectorPayload({
        enabled: true,
        mode: "llm",
        fallback: false,
        candidateCount: trimmedManifest.length,
        excludedCount,
        selectedEntries,
        overview,
        sources,
      }),
      hits: outHits,
    };
  } catch (err) {
    if (strictLlm) {
      throw err;
    }
    const fallbackResult = selectColdHitsHeuristic(hits, {
      query,
      contextHint,
      maxSelected: safeMaxSelected,
      minScore,
      snippetChars,
      excludeMessageIds,
      summaryOnly,
      supersededSources,
      now,
    });
    fallbackResult.selector.fallback = true;
    fallbackResult.selector.fallback_reason = err?.message || String(err);
    return fallbackResult;
  }
}

/**
 * High-level cold search combining local FTS5 archive + external Obelisk federation
 * with Claude Code `memorySelector`-inspired relevance filtering & summary.
 */
export async function searchColdWithSelector(obeliskApi, query, cfg, opts = {}) {
  const selCfg = cfg?.cold?.selector ?? DEFAULT_COLD_SELECTOR_CONFIG;
  const enabled = opts.select !== undefined ? Boolean(opts.select) : Boolean(selCfg.enabled);
  const mode = opts.selectorMode ?? selCfg.mode ?? DEFAULT_COLD_SELECTOR_CONFIG.mode;
  const maxSelected = opts.maxSelected ?? opts.limit ?? selCfg.maxSelected ?? 5;
  const effectiveMaxSelected = !enabled || mode === "off" ? (opts.limit ?? 10) : maxSelected;
  const maxCandidates = Math.max(
    maxSelected,
    opts.maxCandidates ?? selCfg.maxCandidates ?? DEFAULT_COLD_SELECTOR_CONFIG.maxCandidates,
  );
  const fetchLimit = !enabled || mode === "off" ? (opts.limit ?? 10) : maxCandidates;
  const trimmedQuery = String(query ?? "").trim();
  const hasExplicitFilter = Boolean(
    opts.since || opts.until || opts.asOf || opts.sessionId || opts.role || opts.source || opts.project || opts.file,
  );

  if (opts.requireQueryOrFilter && !trimmedQuery && !hasExplicitFilter) {
    return buildSkippedEmptyResult({
      enabled,
      mode,
      reason: "empty_query",
      overview: "未提供检索关键词或筛选条件。",
    });
  }

  // Entry-point chitchat / emoji / low-information query gate: short-circuit immediately
  // without querying SQLite or invoking the selector LLM ("宁缺毋滥").
  const trimmedContext = String(opts.contextHint ?? "").trim();
  if (
    trimmedQuery &&
    !opts.rawFts &&
    !opts.file &&
    !opts.project &&
    !opts.asOf &&
    isLowInformationQuery(trimmedQuery) &&
    (!trimmedContext || isLowInformationQuery(trimmedContext))
  ) {
    return buildSkippedEmptyResult({
      enabled,
      mode,
      reason: "low_information_query",
      overview: "低信息量或闲聊短句，跳过记忆检索。",
    });
  }

  const effectiveUntil = opts.until ?? opts.asOf ?? null;
  const rawHits = obeliskApi.search(query ?? "", {
    since: opts.since,
    until: effectiveUntil,
    sessionId: opts.sessionId,
    role: opts.role,
    source: opts.source,
    project: opts.project,
    file: opts.file,
    before: opts.before ?? cfg?.cold?.contextBefore ?? 2,
    after: opts.after ?? cfg?.cold?.contextAfter ?? 2,
    limit: fetchLimit,
    includeObelisk: opts.includeObelisk,
    rawFts: Boolean(opts.rawFts),
  });

  const supersededSources =
    !opts.includeSuperseded && !opts.asOf && typeof obeliskApi.supersededSources === "function"
      ? obeliskApi.supersededSources()
      : null;

  const effectiveTimeout = opts.selectorTimeout ?? selCfg.timeout ?? DEFAULT_COLD_SELECTOR_CONFIG.timeout;
  const result = await selectRelevantColdHits(rawHits, {
    query: query ?? "",
    contextHint: opts.contextHint ?? "",
    enabled,
    mode,
    maxCandidates,
    maxSelected: effectiveMaxSelected,
    minScore: opts.minScore ?? selCfg.minScore ?? DEFAULT_COLD_SELECTOR_CONFIG.minScore,
    snippetChars: opts.snippetChars ?? selCfg.snippetChars ?? DEFAULT_COLD_SELECTOR_CONFIG.snippetChars,
    excludeMessageIds: opts.excludeMessageIds ?? [],
    summaryOnly: Boolean(opts.summaryOnly),
    apiUrl: selCfg.apiUrl ?? cfg?.distill?.apiUrl ?? DEFAULT_API_URL,
    model: selCfg.model ?? cfg?.distill?.model ?? DEFAULT_MODEL,
    apiKey: selCfg.apiKey ?? cfg?.distill?.apiKey ?? null,
    timeout: effectiveTimeout,
    strictLlm: Boolean(opts.strictLlm),
    supersededSources,
    callSelectorApi: opts.callSelectorApi,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
  });

  const shouldIncludeStructured =
    Boolean(opts.includeMemories) &&
    (trimmedQuery.length > 0 || Boolean(opts.asOf)) &&
    !opts.sessionId &&
    !opts.role &&
    !opts.file &&
    typeof obeliskApi.memories === "function";

  if (shouldIncludeStructured) {
    const sourceStr = opts.source ? String(opts.source).trim() : "";
    const memTier = sourceStr.startsWith("obelisk") ? "obelisk" : null;
    const memIncludeObelisk = sourceStr === "alma" ? false : opts.includeObelisk;

    const rawStructured = obeliskApi.memories({
      tier: memTier,
      query: trimmedQuery,
      activeOnly: !opts.includeSuperseded && !opts.asOf,
      asOf: opts.asOf ?? null,
      since: opts.since ?? null,
      until: opts.until ?? null,
      now: opts.now ?? new Date(),
      limit: Math.max(10, effectiveMaxSelected * 2),
      includeObelisk: memIncludeObelisk,
    });
    const relevantStructured = selectRelevantStructuredMemories(rawStructured, {
      query: trimmedQuery,
      contextHint: opts.contextHint ?? "",
      minScore: opts.minScore ?? selCfg.minScore ?? DEFAULT_COLD_SELECTOR_CONFIG.minScore,
      maxItems: effectiveMaxSelected,
      allowEmptyQuery: Boolean(opts.asOf),
      includeSuperseded: Boolean(opts.includeSuperseded),
    });
    if (relevantStructured.length > 0) {
      const seenIds = new Set();
      const combined = [];
      for (const item of relevantStructured) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        combined.push({ item, rankScore: (item.score ?? 0.5) + 0.05 });
      }
      for (const item of result.memories ?? []) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        combined.push({ item, rankScore: item.score ?? 0.5 });
      }
      combined.sort((a, b) => b.rankScore - a.rankScore);
      result.memories = combined.slice(0, effectiveMaxSelected).map((entry) => entry.item);
      if (result.hits.length === 0) {
        result.summary = `命中 ${relevantStructured.length} 条结构化记忆：\n${relevantStructured
          .map((m, idx) => `${idx + 1}. ${m.content}`)
          .join("\n")}`;
      }
    }
  }

  return result;
}
