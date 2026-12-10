import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryValidationError } from "../src/errors.mjs";
import {
  applyHotPatch,
  buildMigrationPatchFromLegacyMemory,
  compileHotMemoryMarkdown,
  createEmptyHotState,
  loadHotState,
  parseHotBlockMarkdown,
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
