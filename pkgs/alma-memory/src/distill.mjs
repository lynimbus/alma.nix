/**
 * Incremental hot-layer distillation via OpenAI-compatible chat completions API.
 * Uses native Node 24 fetch with zero external runtime dependencies.
 */

import { DEFAULT_API_URL, DEFAULT_HOT_CONFIG, DEFAULT_MODEL } from "./config.mjs";
import { MemoryError, MemoryValidationError } from "./errors.mjs";
import { formatHotStateForPrompt, validateHotPatch } from "./hot-store.mjs";
import { formatUtcIsoSeconds, parseStrictTimestamp, truncateText } from "./utils.mjs";

export const HOT_DISTILL_SYSTEM_PROMPT = `你是一个严谨的长期记忆维护器（热冷分层架构的热层维护器）。
原始对话已经无损归档到冷层 FTS5 数据库，可随时按关键词与时间范围调取原话。
因此你的职责不是记流水账，而是维护两类热层块：
- 三个慢变量常驻块（profile / preferences / decisions）：严格执行「新结论直接覆盖旧账，失效条目显式退场」；
- 一个低预算动态状态滚动块（working_state，上限 600 字符，72 小时滚动窗口）：专门记录近 72 小时的高频推进主线、当下卡点、近期精力与情绪基调；每次提炼按近 72 小时对话整体滚动覆写，过期自动淘汰，不进入长期归档。

你必须返回一个严格合法的 RFC 8259 JSON 对象（不要输出 JSON 之外的任何说明文字），格式如下：
{
  "upserts": [
    {
      "block": "profile | preferences | decisions",
      "key": "稳定语义键（小写字母/数字/连字符，例如 nix-env、editor-choice、memory-arch）",
      "content": "一句高密度简洁中文事实或当前生效决策（禁止换行）",
      "observed_at": "从对话中直接复制的 ISO-8601 时间戳，例如 2026-12-10T09:15:00Z",
      "supersedes": ["可选：被本条直接推翻或替代的旧 key，跨块可用 block:key"],
      "expires_at": null,
      "pinned": false,
      "source": "可选：对话来源 thread_id/message_id"
    }
  ],
  "retire": [
    {
      "block": "profile | preferences | decisions",
      "key": "明确失效或被放弃的旧条目 key",
      "reason": "简短失效原因",
      "retired_at": "ISO-8601 时间戳"
    }
  ],
  "working_state": [
    {
      "key": "简短状态键（如 mainline-alma-memory、blocker-vps、energy-mood）",
      "content": "一句极简中文近 72 小时动态状态（禁止换行）",
      "observed_at": "从近 72 小时对话中直接复制的 ISO-8601 时间戳",
      "source": "可选：对话来源 thread_id/message_id"
    }
  ]
}

铁律：
1. 严格基于对话明确出现的事实，严禁脑补或编造。无值得写入/更新的热层变更时，返回 {"upserts": [], "retire": [], "working_state": null}。
2. 慢变量三块职责清晰（只放 upserts/retire，不要把临时近况混进来）：
   - profile：长期稳定的用户画像、背景、核心项目与主力技术栈；
   - preferences：协作风格、表达/工具链/生活稳定偏好；
   - decisions：当前仍在生效的架构/技术/工作流决策（临时调试步骤与一次性问答不要写进热层）。
3. 动态滚动块 working_state 规则（低预算、快变量、不归档）：
   - 仅记录近 72 小时窗口内的三类状态：高频推进的主线、当下卡点、近期精力与情绪基调（情绪/精力仅在对话有明确信号时客观概括，无信号则不写）。
   - 整体滚动覆写：结合「当前已有 working_state」与本次「近 72 小时内新增对话」，直接输出最新完整快照；已解决的卡点、已完结的临时事项或超过 72 小时的旧条目直接从数组中删去。
   - 预算严格控制在 600 字符以内（建议 1~4 条，每条一句话）。若本批对话全部早于 72 小时且无近期状态变化，将 working_state 设为 null（保持现有未过期条目不变）；若近 72 小时已无任何活跃主线或卡点，可返回 []。
   - 不要与 profile / preferences / decisions 重复，也不要把 working_state 写进 upserts。
4. 显式覆盖与去重：先对照当前已有热层条目。若新结论改变了已有主题，优先复用相同 key（或在 supersedes 中列出旧 key）直接顶掉旧账；若已有条目内容已覆盖且无实质更新，不要重复输出。
5. 强制时间戳：每条 upsert 与 working_state 必须带 observed_at，每条 retire 必须带 retired_at，必须取自对应消息的真实 ISO-8601 时间戳。
6. 输出必须是严格合法 JSON，字符串内部引用请使用中文「」，严禁未转义的英文双引号或控制字符。`;

export function chunkMessagesForDistill(messages, { maxInputChars = 24000, maxMsgChars = 1600 } = {}) {
  if (!messages.length) {
    return [];
  }

  const bySession = new Map();
  for (const msg of messages) {
    let list = bySession.get(msg.session_id);
    if (!list) {
      list = [];
      bySession.set(msg.session_id, list);
    }
    list.push(msg);
  }

  const blocks = [];
  for (const sessionMsgs of bySession.values()) {
    const title = sessionMsgs[0].thread_title || "(untitled)";
    const sid = sessionMsgs[0].session_id;
    const header = `### Session: ${title} (${sid})`;
    let currentLines = [header];
    let currentLen = header.length;

    for (const m of sessionMsgs) {
      const ts = m.timestamp || m.created_at;
      const body = truncateText(m.content, maxMsgChars);
      const entry = `[${ts} | ${m.session_id}/${m.id}] ${m.role}: ${body}`;
      if (currentLines.length > 1 && currentLen + 1 + entry.length > maxInputChars) {
        blocks.push(currentLines.join("\n"));
        const contHeader = `${header} (cont.)`;
        currentLines = [contHeader, entry];
        currentLen = contHeader.length + 1 + entry.length;
      } else {
        currentLines.push(entry);
        currentLen += 1 + entry.length;
      }
    }
    blocks.push(currentLines.join("\n"));
  }

  const chunks = [];
  let current = [];
  let currentLen = 0;
  for (const block of blocks) {
    const blockLen = block.length + 2;
    if (current.length > 0 && currentLen + blockLen > maxInputChars) {
      chunks.push(current.join("\n\n"));
      current = [block];
      currentLen = block.length;
    } else {
      current.push(block);
      currentLen += blockLen;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join("\n\n"));
  }
  return chunks;
}

export function parseAndValidateDistillResponse(rawText) {
  if (typeof rawText !== "string") {
    throw new MemoryValidationError("model response must be a string");
  }
  let text = rawText.trim();
  if (text.startsWith("```")) {
    const match = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
    if (!match) {
      throw new MemoryValidationError("model returned malformed fenced block instead of strict JSON");
    }
    text = match[1].trim();
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new MemoryValidationError(`model returned invalid JSON: ${err.message}`);
  }

  return validateHotPatch(data);
}

export function mergeHotPatches(patches) {
  const upserts = [];
  const retire = [];
  let working_state = null;
  for (const p of patches) {
    if (p.upserts?.length) {
      upserts.push(...p.upserts);
    }
    if (p.retire?.length) {
      retire.push(...p.retire);
    }
    if (p.working_state !== undefined && p.working_state !== null) {
      working_state = p.working_state;
    }
  }
  return { upserts, retire, working_state };
}

export async function callHotDistillApi(
  transcript,
  hotState,
  {
    apiUrl = DEFAULT_API_URL,
    model = DEFAULT_MODEL,
    apiKey = null,
    timeout = 120,
    retries = 1,
    now = new Date(),
    workingStateTtlHours = DEFAULT_HOT_CONFIG.workingStateTtlHours,
    workingStateLimitChars = DEFAULT_HOT_CONFIG.workingStateLimitChars,
    fetchImpl = fetch,
  } = {},
) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const nowDt = now instanceof Date ? now : parseStrictTimestamp(String(now), "now");
  const nowIso = formatUtcIsoSeconds(nowDt);
  const windowCutoffIso = formatUtcIsoSeconds(
    new Date(nowDt.getTime() - Math.max(1, Number(workingStateTtlHours) || 72) * 3_600_000),
  );
  const currentBlocksText = hotState ? formatHotStateForPrompt(hotState) : "(empty)";
  const userPrompt =
    `当前参考时间（UTC）：${nowIso}；working_state 滚动窗口：仅保留 ${windowCutoffIso} 之后（近 ${workingStateTtlHours} 小时）的动态状态，总字数严格不超过 ${workingStateLimitChars} 字符。\n\n` +
    `以下是当前热层记忆块（含慢变量三块与当前 working_state，供复用 key、覆盖旧结论、退场失效项或滚动覆写 working_state）：\n\n${currentBlocksText}\n\n` +
    `以下是新增原始对话记录（含真实 ISO-8601 时间戳与 session/message 引用）：\n\n${transcript}`;

  const body = {
    model,
    temperature: 0.1,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: HOT_DISTILL_SYSTEM_PROMPT },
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
        signal: AbortSignal.timeout(timeout * 1000),
      });
    } catch (err) {
      throw new MemoryError(`API request failed: ${err.message}`, { cause: err });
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
      throw new MemoryValidationError(`API returned non-JSON HTTP body: ${err.message}`);
    }
  };

  let lastValidationErr = null;
  const attempts = Math.max(1, 1 + retries);
  for (let i = 0; i < attempts; i += 1) {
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
          if (retryErr instanceof MemoryError) {
            throw retryErr;
          }
          const detail = retryErr?.body
            ? `HTTP ${retryErr.status}: ${String(retryErr.body).slice(0, 300)}`
            : retryErr.message;
          throw new MemoryError(`API request failed: ${detail}`, { cause: retryErr });
        }
      } else if (err?.status) {
        throw new MemoryError(`API HTTP ${err.status}: ${String(err.body || "").slice(0, 300)}`);
      } else {
        throw new MemoryError(`API request failed: ${err.message}`, { cause: err });
      }
    }

    const content = respJson?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new MemoryValidationError("chat completions message.content is missing or not a string");
    }

    try {
      return parseAndValidateDistillResponse(content);
    } catch (err) {
      if (err instanceof MemoryValidationError) {
        lastValidationErr = err;
      } else {
        throw err;
      }
    }
  }

  throw lastValidationErr;
}
