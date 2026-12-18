import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryValidationError } from "../src/errors.mjs";
import {
  applyHotPatch,
  buildMigrationPatchFromLegacyMemory,
  buildTemporalMemoryRecords,
  compileHotMemoryMarkdown,
  createEmptyHotState,
  formatHotEntryLine,
  loadHotState,
  parseArchiveBlockMarkdown,
  parseHotBlockMarkdown,
  projectHotBlocksAsOf,
  renderHotBlockBody,
  saveHotState,
} from "../src/hot-store.mjs";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alma-mem-hot-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("mandatory timestamp validation rejects missing or invalid ISO timestamps", () => {
  const base = createEmptyHotState();

  assert.throws(
    () =>
      applyHotPatch(base, {
        upserts: [{ block: "decisions", key: "k1", content: "无时间戳" }],
      }),
    MemoryValidationError,
  );

  assert.throws(
    () =>
      applyHotPatch(base, {
        upserts: [
          {
            block: "decisions",
            key: "k1",
            content: "非法日期",
            observed_at: "2026-02-30T10:00:00Z",
          },
        ],
      }),
    MemoryValidationError,
  );

  assert.throws(
    () =>
      applyHotPatch(base, {
        retire: [{ block: "decisions", key: "k1", reason: "过期" }],
      }),
    MemoryValidationError,
  );

  assert.throws(
    () => parseHotBlockMarkdown("decisions", "---\nblock: decisions\n---\n\n- 没有时间戳的普通条目\n"),
    MemoryValidationError,
  );
});

test("explicit override replaces old conclusion in-place and archives superseded version", () => {
  const base = createEmptyHotState();
  const r1 = applyHotPatch(
    base,
    {
      upserts: [
        {
          block: "decisions",
          key: "memory-backend",
          content: "使用 alma-memory-distill 维护单文件 7 天滚动 MEMORY.md。",
          observed_at: "2026-12-08T01:00:00Z",
          source: "t1/m1",
        },
      ],
    },
    { now: "2026-12-08T02:00:00Z" },
  );

  assert.equal(r1.state.hot.decisions.entries.length, 1);
  assert.equal(r1.state.archive.decisions.entries.length, 0);

  // Newer conclusion with the same key directly overrides the old one.
  const r2 = applyHotPatch(
    r1.state,
    {
      upserts: [
        {
          block: "decisions",
          key: "memory-backend",
          content: "改用 alma-memory 热冷分层架构：Git MemFS 热块 + Node 24 FTS5 冷归档。",
          observed_at: "2026-12-10T09:00:00Z",
          source: "t2/m5",
        },
      ],
    },
    { now: "2026-12-10T09:15:00Z" },
  );

  assert.equal(r2.changed, true);
  assert.equal(r2.summary.overridden.length, 1);
  assert.equal(r2.state.hot.decisions.entries.length, 1);
  assert.match(r2.state.hot.decisions.entries[0].content, /热冷分层架构/);
  assert.equal(r2.state.hot.decisions.entries[0].observed_at, "2026-12-10T09:00:00Z");

  // Old conclusion was moved cleanly to archive/decisions.md.
  assert.equal(r2.state.archive.decisions.entries.length, 1);
  assert.match(r2.state.archive.decisions.entries[0].content, /alma-memory-distill/);
  assert.match(r2.state.archive.decisions.entries[0].reason, /superseded by memory-backend/);

  // Older timestamp must NOT clobber newer active entry unless force=true.
  const r3 = applyHotPatch(
    r2.state,
    {
      upserts: [
        {
          block: "decisions",
          key: "memory-backend",
          content: "过时的旧回放结论",
          observed_at: "2026-12-07T00:00:00Z",
        },
      ],
    },
    { now: "2026-12-10T09:20:00Z" },
  );

  assert.equal(r3.changed, false);
  assert.equal(r3.summary.staleIgnored.length, 1);
  assert.match(r3.state.hot.decisions.entries[0].content, /热冷分层架构/);
});

test("explicit supersedes (same-block & cross-block) and retire move invalidated entries to archive", () => {
  const base = createEmptyHotState();
  const s1 = applyHotPatch(
    base,
    {
      upserts: [
        {
          block: "preferences",
          key: "old-editor",
          content: "偏好使用 VS Code 写 Nix。",
          observed_at: "2026-12-01T10:00:00Z",
        },
        {
          block: "decisions",
          key: "legacy-sync",
          content: "使用旧脚本同步记忆。",
          observed_at: "2026-12-02T10:00:00Z",
        },
        {
          block: "decisions",
          key: "temp-hack",
          content: "保留临时 workaround。",
          observed_at: "2026-12-03T10:00:00Z",
        },
      ],
    },
    { now: "2026-12-05T00:00:00Z" },
  );

  const s2 = applyHotPatch(
    s1.state,
    {
      upserts: [
        {
          block: "decisions",
          key: "neovim-switch",
          content: "主力编辑器与记忆同步统一迁到 Neovim + alma-memory。",
          observed_at: "2026-12-10T09:00:00Z",
          supersedes: ["legacy-sync", "preferences:old-editor"],
        },
      ],
      retire: [
        {
          block: "decisions",
          key: "temp-hack",
          reason: "上游已修复，不再需要",
          retired_at: "2026-12-10T09:00:00Z",
        },
      ],
    },
    { now: "2026-12-10T09:10:00Z" },
  );

  assert.deepEqual(
    s2.state.hot.decisions.entries.map((e) => e.key),
    ["neovim-switch"],
  );
  assert.equal(s2.state.hot.preferences.entries.length, 0);
  assert.equal(s2.state.archive.preferences.entries.length, 1);
  assert.equal(s2.state.archive.preferences.entries[0].key, "old-editor");
  assert.match(s2.state.archive.preferences.entries[0].reason, /superseded by decisions:neovim-switch/);

  const archivedDecisionKeys = s2.state.archive.decisions.entries.map((e) => e.key);
  assert.ok(archivedDecisionKeys.includes("legacy-sync"));
  assert.ok(archivedDecisionKeys.includes("temp-hack"));
});

test("expired, TTL-stale, and over-budget entries sink out of hot layer while pinned entries stay resident", () => {
  const hotConfig = {
    maxHotChars: 400,
    profileLimitChars: 300,
    preferencesLimitChars: 300,
    decisionsLimitChars: 240,
    maxEntriesPerBlock: 3,
    profileTtlDays: 365,
    preferencesTtlDays: 180,
    decisionsTtlDays: 30,
  };

  const base = createEmptyHotState(hotConfig);
  const res = applyHotPatch(
    base,
    {
      upserts: [
        {
          block: "decisions",
          key: "pinned-rule",
          content: "严禁引入 Python 或外部 npm 运行时依赖。",
          observed_at: "2026-08-01T00:00:00Z",
          pinned: true,
        },
        {
          block: "decisions",
          key: "expired-trial",
          content: "试用临时测试端点。",
          observed_at: "2026-12-01T00:00:00Z",
          expires_at: "2026-12-05T00:00:00Z",
        },
        {
          block: "decisions",
          key: "stale-old",
          content: "两个月前的旧决策，应该因超过 30 天 TTL 沉底。",
          observed_at: "2026-10-01T00:00:00Z",
        },
        {
          block: "decisions",
          key: "recent-1",
          content: "较早的近期决策 1。",
          observed_at: "2026-12-06T00:00:00Z",
        },
        {
          block: "decisions",
          key: "recent-2",
          content: "更新的近期决策 2。",
          observed_at: "2026-12-08T00:00:00Z",
        },
        {
          block: "decisions",
          key: "recent-3",
          content: "最新的生效决策 3。",
          observed_at: "2026-12-10T00:00:00Z",
        },
      ],
    },
    { now: "2026-12-10T09:00:00Z", hotConfig },
  );

  // maxEntriesPerBlock = 3 -> pinned-rule + recent-3 + recent-2 survive; recent-1, expired-trial, stale-old sink!
  const hotKeys = res.state.hot.decisions.entries.map((e) => e.key);
  assert.deepEqual(hotKeys, ["pinned-rule", "recent-3", "recent-2"]);

  const archivedByKey = new Map(res.state.archive.decisions.entries.map((e) => [e.key, e]));
  assert.match(archivedByKey.get("expired-trial").reason, /expired/);
  assert.match(archivedByKey.get("stale-old").reason, /stale/);
  assert.match(archivedByKey.get("recent-1").reason, /demoted/);

  // Compiled MEMORY.md includes natural-use instructions and excludes sunken entries.
  const compiled = compileHotMemoryMarkdown(res.state, {
    coldStats: { sessionCount: 12, messageCount: 340 },
    hotConfig,
  });
  assert.match(compiled, /仅在与当前对话主题直接相关时自然使用/);
  assert.match(compiled, /pinned-rule/);
  assert.match(compiled, /recent-3/);
  assert.doesNotMatch(compiled, /stale-old/);
  assert.doesNotMatch(compiled, /expired-trial/);
  assert.match(compiled, /archive\/decisions\.md \(3\)/);
  assert.match(compiled, /12 个会话 \/ 340 条原始消息/);
});

test("saveHotState and loadHotState round-trip MemFS markdown blocks losslessly", () => {
  withTempDir((dir) => {
    const base = createEmptyHotState();
    const { state } = applyHotPatch(
      base,
      {
        upserts: [
          {
            block: "profile",
            key: "os-stack",
            content: "主力系统为 NixOS + Fish + Jujutsu。",
            observed_at: "2026-12-10T01:00:00Z",
            pinned: true,
            source: "t1/m2",
          },
          {
            block: "decisions",
            key: "temp-dec",
            content: "旧方案",
            observed_at: "2026-12-08T01:00:00Z",
          },
          {
            block: "decisions",
            key: "temp-dec",
            content: "新方案",
            observed_at: "2026-12-10T02:00:00Z",
            expires_at: "2026-12-31T00:00:00Z",
          },
        ],
      },
      { now: "2026-12-10T09:00:00Z" },
    );

    saveHotState(dir, state);
    assert.equal(fs.existsSync(path.join(dir, "system", "profile.md")), true);
    assert.equal(fs.existsSync(path.join(dir, "archive", "decisions.md")), true);

    const reloaded = loadHotState(dir);
    assert.equal(reloaded.hot.profile.entries.length, 1);
    assert.equal(reloaded.hot.profile.entries[0].pinned, true);
    assert.equal(reloaded.hot.profile.entries[0].source, "t1/m2");
    assert.equal(reloaded.hot.decisions.entries[0].expires_at, "2026-12-31T00:00:00Z");
    assert.equal(reloaded.archive.decisions.entries.length, 1);
    assert.equal(reloaded.archive.decisions.entries[0].content, "旧方案");
  });
});

test("global maxHotChars budget sinks decisions before preferences before profile and enforces per-block limit_chars", () => {
  const hotConfig = {
    maxHotChars: 190,
    profileLimitChars: 200,
    preferencesLimitChars: 200,
    decisionsLimitChars: 200,
    maxEntriesPerBlock: 10,
    profileTtlDays: 365,
    preferencesTtlDays: 180,
    decisionsTtlDays: 30,
  };

  const base = createEmptyHotState(hotConfig);
  const res = applyHotPatch(
    base,
    {
      upserts: [
        {
          block: "profile",
          key: "p1",
          content: "核心长期画像：NixOS 开发者与系统折腾者。",
          observed_at: "2026-12-01T00:00:00Z",
        },
        {
          block: "preferences",
          key: "pref1",
          content: "偏好简洁直接且可审计的纯文本配置文件。",
          observed_at: "2026-12-05T00:00:00Z",
        },
        {
          block: "decisions",
          key: "d1",
          content: "较旧决策一：保留旧版兼容开关以便平滑迁移。",
          observed_at: "2026-12-08T00:00:00Z",
        },
        {
          block: "decisions",
          key: "d2",
          content: "较新决策二：全面启用热冷分层并开启 Git 自动提交。",
          observed_at: "2026-12-10T00:00:00Z",
        },
      ],
    },
    { now: "2026-12-10T09:00:00Z", hotConfig },
  );

  // Decisions sink first under global char pressure, while profile & preferences survive.
  assert.equal(res.state.hot.profile.entries.length, 1);
  assert.equal(res.state.hot.preferences.entries.length, 1);
  assert.ok(res.state.archive.decisions.entries.some((e) => e.key === "d1" && /global-budget/.test(e.reason)));
});

test("buildMigrationPatchFromLegacyMemory maps static sections and skips rolling 7-day summaries", () => {
  const legacy = `# 长期记忆与背景档案

## 1. 技术背景
- 使用 NixOS 和 Fish。

## 2. 表达偏好
- 回复简洁直接。

## 3. 架构决策
- alma.nix 保持零外部 npm 依赖。

## 近 7 天动态摘要

### 2026-12-07
- 不应该迁入热层常驻块的临时流水。
`;
  const patch = buildMigrationPatchFromLegacyMemory(legacy, { now: "2026-12-10T09:00:00Z" });
  assert.equal(patch.upserts.length, 3);
  assert.equal(patch.upserts[0].block, "profile");
  assert.equal(patch.upserts[1].block, "preferences");
  assert.equal(patch.upserts[2].block, "decisions");
  assert.equal(patch.upserts.every((u) => u.observed_at === "2026-12-10T09:00:00Z"), true);
});

test("working_state rolling overwrite replaces entries without archiving, round-trips MemFS, and compiles into MEMORY.md", () => {
  withTempDir((dir) => {
    const base = createEmptyHotState();
    const r1 = applyHotPatch(
      base,
      {
        upserts: [
          {
            block: "profile",
            key: "os",
            content: "主力系统为 NixOS。",
            observed_at: "2026-12-10T08:00:00Z",
          },
        ],
        working_state: [
          {
            key: "mainline-memory",
            content: "主线：给 alma-memory 增加 working_state 动态滚动块。",
            observed_at: "2026-12-10T08:30:00Z",
            source: "t1/m1",
          },
          {
            key: "blocker-cron",
            content: "卡点：待确认 alma cron update 参数格式。",
            observed_at: "2026-12-10T08:45:00Z",
          },
        ],
      },
      { now: "2026-12-10T09:00:00Z" },
    );

    assert.equal(r1.changed, true);
    assert.equal(r1.summary.workingStateUpdated, true);
    assert.equal(r1.state.hot.working_state.entries.length, 2);
    assert.equal(r1.state.archive.working_state, undefined);

    // Rolling overwrite replaces previous working_state wholesale; displaced entries do NOT enter archive/.
    const r2 = applyHotPatch(
      r1.state,
      {
        working_state: [
          {
            key: "mainline-memory",
            content: "主线：working_state 单元测试补齐中，准备验证 nix build。",
            observed_at: "2026-12-11T09:00:00Z",
            source: "t2/m4",
          },
          {
            key: "energy-tone",
            content: "状态：专注高效推进，节奏平稳。",
            observed_at: "2026-12-11T09:10:00Z",
          },
        ],
      },
      { now: "2026-12-11T10:00:00Z" },
    );

    assert.equal(r2.changed, true);
    assert.equal(r2.summary.workingStateUpdated, true);
    assert.deepEqual(
      r2.state.hot.working_state.entries.map((e) => e.key),
      ["energy-tone", "mainline-memory"],
    );
    assert.equal(r2.state.archive.working_state, undefined);
    assert.equal(r2.state.archive.profile.entries.length, 0);
    assert.equal(r2.state.archive.preferences.entries.length, 0);
    assert.equal(r2.state.archive.decisions.entries.length, 0);
    // Slow-variable block stays untouched.
    assert.equal(r2.state.hot.profile.entries.length, 1);

    // Idempotent rolling overwrite with identical snapshot marks changed=false.
    const rNoop = applyHotPatch(
      r2.state,
      {
        working_state: [
          {
            key: "mainline-memory",
            content: "主线：working_state 单元测试补齐中，准备验证 nix build。",
            observed_at: "2026-12-11T09:00:00Z",
            source: "t2/m4",
          },
          {
            key: "energy-tone",
            content: "状态：专注高效推进，节奏平稳。",
            observed_at: "2026-12-11T09:10:00Z",
          },
        ],
      },
      { now: "2026-12-11T11:00:00Z" },
    );
    assert.equal(rNoop.changed, false);
    assert.equal(rNoop.summary.workingStateUpdated, false);

    // Round-trip saveHotState / loadHotState writes system/working_state.md and NEVER archive/working_state.md.
    saveHotState(dir, r2.state);
    assert.equal(fs.existsSync(path.join(dir, "system", "working_state.md")), true);
    assert.equal(fs.existsSync(path.join(dir, "archive", "working_state.md")), false);

    const reloaded = loadHotState(dir);
    assert.equal(reloaded.hot.working_state.meta.rolling, true);
    assert.equal(reloaded.hot.working_state.meta.ttl_hours, 72);
    assert.equal(reloaded.hot.working_state.meta.limit_chars, 600);
    assert.equal(reloaded.hot.working_state.entries.length, 2);
    assert.equal(reloaded.hot.working_state.entries[1].source, "t2/m4");

    // Compiled MEMORY.md renders working_state block with rolling metadata and excludes it from archive index.
    const compiled = compileHotMemoryMarkdown(reloaded);
    assert.match(compiled, /<block name="working_state" title="近 72 小时动态状态" mode="rolling" ttl_hours="72"[^>]*chars="\d+\/600">/);
    assert.match(compiled, /working_state 单元测试补齐中/);
    assert.doesNotMatch(compiled, /archive\/working_state\.md/);
  });
});

test("working_state auto-evicts entries older than 72h, enforces 600-char cap, and never affects slow-variable blocks", () => {
  const hotConfig = {
    maxHotChars: 170,
    profileLimitChars: 200,
    preferencesLimitChars: 200,
    decisionsLimitChars: 200,
    workingStateLimitChars: 600,
    workingStateTtlHours: 72,
    workingStateMaxEntries: 8,
    maxEntriesPerBlock: 10,
    profileTtlDays: 365,
    preferencesTtlDays: 180,
    decisionsTtlDays: 30,
  };

  const base = createEmptyHotState(hotConfig);
  const r1 = applyHotPatch(
    base,
    {
      upserts: [
        {
          block: "profile",
          key: "p1",
          content: "NixOS 开发者。",
          observed_at: "2026-12-01T00:00:00Z",
        },
        {
          block: "preferences",
          key: "pref1",
          content: "偏好简洁直给。",
          observed_at: "2026-12-05T00:00:00Z",
        },
        {
          block: "decisions",
          key: "d1",
          content: "零外部依赖。",
          observed_at: "2026-12-10T00:00:00Z",
        },
      ],
      working_state: [
        {
          key: "expired-73h",
          content: "这条超过 72 小时应当在写入时就被淘汰且不入归档。",
          observed_at: "2026-12-07T08:00:00Z",
        },
        {
          key: "ws-old",
          content: `较早主线：${"推进架构改造与测试验证。".repeat(18)}`,
          observed_at: "2026-12-09T12:00:00Z",
        },
        {
          key: "ws-mid",
          content: `中期状态：${"排查构建脚本与配置文件。".repeat(18)}`,
          observed_at: "2026-12-10T04:00:00Z",
        },
        {
          key: "ws-new",
          content: `最新主线：${"完成动态状态滚动块上线前验证。".repeat(18)}`,
          observed_at: "2026-12-10T08:30:00Z",
        },
      ],
    },
    { now: "2026-12-10T09:00:00Z", hotConfig },
  );

  // working_state obeys <= 600 chars, drops >72h and oldest over-budget entries, and NEVER archives them.
  assert.ok(renderHotBlockBody(r1.state.hot.working_state).length <= 600);
  const wsKeys = r1.state.hot.working_state.entries.map((e) => e.key);
  assert.ok(wsKeys.includes("ws-new"));
  assert.equal(wsKeys.includes("expired-73h"), false);
  assert.equal(wsKeys.includes("ws-old"), false);
  assert.ok(
    r1.summary.demoted.some((d) => d.block === "working_state" && d.key === "expired-73h" && d.archived === false),
  );
  assert.ok(
    r1.summary.demoted.some((d) => d.block === "working_state" && d.key === "ws-old" && d.archived === false),
  );

  // Slow-variable blocks are completely unaffected by working_state's chars even under tight maxHotChars=170.
  assert.equal(r1.state.hot.profile.entries.length, 1);
  assert.equal(r1.state.hot.preferences.entries.length, 1);
  assert.equal(r1.state.hot.decisions.entries.length, 1);
  assert.equal(r1.state.archive.decisions.entries.length, 0);

  // Single oversized entry is truncated cleanly to <= 600 chars instead of overflowing or vanishing.
  const rSingle = applyHotPatch(
    r1.state,
    {
      working_state: [
        {
          key: "huge-entry",
          content: "超长动态状态记录".repeat(120),
          observed_at: "2026-12-10T08:50:00Z",
        },
      ],
    },
    { now: "2026-12-10T09:00:00Z", hotConfig },
  );
  assert.equal(rSingle.state.hot.working_state.entries.length, 1);
  assert.ok(renderHotBlockBody(rSingle.state.hot.working_state).length <= 600);
  assert.match(rSingle.state.hot.working_state.entries[0].content, /…$/);

  // Advancing > 72 hours later with an empty sweep auto-evicts working_state completely without archiving.
  const rExpired = applyHotPatch(
    rSingle.state,
    { upserts: [], retire: [] },
    { now: "2026-12-13T10:00:00Z", hotConfig },
  );
  assert.equal(rExpired.changed, true);
  assert.equal(rExpired.summary.workingStateUpdated, true);
  assert.equal(rExpired.state.hot.working_state.entries.length, 0);
  assert.equal(rExpired.state.archive.working_state, undefined);
  assert.equal(rExpired.state.hot.decisions.entries.length, 1);
});

test("working_state validation rejects malformed payloads, missing timestamps, archiving, and superseding slow blocks", () => {
  const base = createEmptyHotState();

  assert.throws(
    () => applyHotPatch(base, { working_state: "not-an-array" }),
    MemoryValidationError,
  );
  assert.throws(
    () => applyHotPatch(base, { working_state: [{ key: "k1", content: "无时间戳" }] }),
    MemoryValidationError,
  );
  assert.throws(
    () =>
      applyHotPatch(base, {
        upserts: [
          {
            block: "working_state",
            key: "ws1",
            content: "尝试跨块覆盖慢变量决策",
            observed_at: "2026-12-10T09:00:00Z",
            supersedes: ["decisions:d1"],
          },
        ],
      }),
    MemoryValidationError,
  );
  assert.throws(
    () => parseArchiveBlockMarkdown("working_state", "---\nblock: working_state\n---\n"),
    MemoryValidationError,
  );
});

test("buildTemporalMemoryRecords derives [valid_from, valid_until) intervals, isolates superseded/retired from demoted, and round-trips custom valid_from", () => {
  withTempDir((dir) => {
    const hotConfig = {
      maxHotChars: 4800,
      profileLimitChars: 1600,
      preferencesLimitChars: 1400,
      decisionsLimitChars: 1800,
      maxEntriesPerBlock: 2,
      profileTtlDays: 365,
      preferencesTtlDays: 180,
      decisionsTtlDays: 365,
    };

    const base = createEmptyHotState(hotConfig);
    // 1. Seed initial decision (custom valid_from earlier than observed_at) + budget-demoted decision + retired decision.
    const r1 = applyHotPatch(
      base,
      {
        upserts: [
          {
            block: "decisions",
            key: "mem-arch",
            content: "第一版：使用单文件 MEMORY.md。",
            observed_at: "2026-12-02T10:00:00Z",
            valid_from: "2026-12-01T00:00:00Z",
            source: "t1/m1",
          },
          {
            block: "decisions",
            key: "budget-sunk",
            content: "未被推翻但因预算沉底的历史决定。",
            observed_at: "2026-12-03T10:00:00Z",
          },
          {
            block: "decisions",
            key: "temp-flag",
            content: "开启临时调试开关。",
            observed_at: "2026-12-04T10:00:00Z",
          },
        ],
      },
      { now: "2026-12-05T00:00:00Z", hotConfig },
    );

    // maxEntriesPerBlock=2 sinks oldest `mem-arch` by budget first; now override `mem-arch` and retire `temp-flag`.
    const r2 = applyHotPatch(
      r1.state,
      {
        upserts: [
          {
            block: "decisions",
            key: "mem-arch",
            content: "第二版：切换到热冷分层架构。",
            observed_at: "2026-12-10T09:00:00Z",
            source: "t2/m1",
          },
        ],
        retire: [
          {
            block: "decisions",
            key: "temp-flag",
            reason: "调试结束",
            retired_at: "2026-12-08T12:00:00Z",
          },
        ],
      },
      { now: "2026-12-10T10:00:00Z", hotConfig },
    );

    // Custom valid_from > expires_at is rejected.
    assert.throws(
      () =>
        applyHotPatch(r2.state, {
          upserts: [
            {
              block: "decisions",
              key: "bad-window",
              content: "非法区间",
              observed_at: "2026-12-10T00:00:00Z",
              valid_from: "2026-12-15T00:00:00Z",
              expires_at: "2026-12-12T00:00:00Z",
            },
          ],
        }),
      MemoryValidationError,
    );

    // Save & reload preserves custom `[from:...]` on archive and emits NO `[from:...]` when valid_from === observed_at.
    saveHotState(dir, r2.state);
    const hotLine = formatHotEntryLine(r2.state.hot.decisions.entries[0]);
    assert.doesNotMatch(hotLine, /\[from:/);
    const reloaded = loadHotState(dir, hotConfig);

    const records = buildTemporalMemoryRecords(reloaded, { now: "2026-12-11T00:00:00Z" });
    const hotArch = records.find((r) => r.tier === "hot" && r.key === "mem-arch");
    const oldArch = records.find((r) => r.tier === "archive" && r.key === "mem-arch");
    const retiredFlag = records.find((r) => r.tier === "archive" && r.key === "temp-flag");
    const demotedSunk = records.find((r) => r.key === "budget-sunk");

    assert.equal(hotArch.validity_status, "active");
    assert.equal(hotArch.valid_from, "2026-12-10T09:00:00Z");
    assert.equal(hotArch.valid_until, null);

    // `mem-arch` v1 was budget-demoted earlier, then succeeded by a newer `mem-arch` on Dec 10 -> transitions to `superseded`!
    assert.equal(oldArch.validity_status, "superseded");
    assert.equal(oldArch.superseded_by, "decisions:mem-arch");
    assert.equal(oldArch.valid_from, "2026-12-01T00:00:00Z");
    assert.equal(oldArch.valid_until, "2026-12-10T09:00:00Z");

    assert.equal(retiredFlag.validity_status, "retired");
    assert.equal(retiredFlag.valid_until, "2026-12-08T12:00:00Z");

    // Uncontradicted budget-sunk / still-active entry remains valid.
    assert.equal(demotedSunk.valid_until, null);

    // Point-in-time `projectHotBlocksAsOf`:
    // On Dec 6: mem-arch v1, budget-sunk, and temp-flag were active (v2 did not exist yet).
    const dec6 = projectHotBlocksAsOf(reloaded, "2026-12-06", { hotConfig });
    const dec6ByKey = new Map(dec6.blocks.decisions.entries.map((e) => [e.key, e]));
    assert.match(dec6ByKey.get("mem-arch").content, /第一版/);
    assert.ok(dec6ByKey.has("temp-flag"));
    assert.ok(dec6ByKey.has("budget-sunk"));

    // On Dec 11: mem-arch v2 is active, temp-flag is gone, v1 is isolated out!
    const dec11 = projectHotBlocksAsOf(reloaded, "2026-12-11", { hotConfig });
    const dec11ByKey = new Map(dec11.blocks.decisions.entries.map((e) => [e.key, e]));
    assert.match(dec11ByKey.get("mem-arch").content, /第二版/);
    assert.equal(dec11ByKey.has("temp-flag"), false);
  });
});
