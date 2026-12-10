import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveConfig } from "../src/config.mjs";
import { getMemoryHistory } from "../src/git-store.mjs";
import { loadHotState } from "../src/hot-store.mjs";
import { retireHotEntry, rollbackHotMemory, upsertHotEntry } from "../src/service.mjs";

function withTempEnv(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alma-mem-git-test-"));
  try {
    const almaDir = path.join(root, "alma");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(almaDir, { recursive: true });
    const cfg = resolveConfig({
      ignoreConfigFile: true,
      almaDir,
      stateDir,
    });
    return fn({ root, cfg });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Git store auto-commits every update, skips no-op commits, and rolls back safely without rewriting history", () => {
  withTempEnv(({ cfg }) => {
    // Place an unrelated legacy daily log file in memoryDir to ensure rollback never touches it.
    fs.mkdirSync(cfg.memoryDir, { recursive: true });
    const legacyLog = path.join(cfg.memoryDir, "2026-12-01.md");
    fs.writeFileSync(legacyLog, "# 2026-12-01\n\n- 旧日志\n", "utf8");

    // Commit 1: initial decision
    const c1 = upsertHotEntry(
      cfg,
      {
        block: "decisions",
        key: "runtime-choice",
        content: "第一版：使用 Node 24 原生 ESM。",
        timestamp: "2026-12-09T08:00:00Z",
      },
      { now: "2026-12-09T08:00:00Z" },
    );
    assert.equal(c1.git.committed, true);
    assert.ok(c1.git.commit);
    assert.equal(fs.existsSync(path.join(cfg.memoryDir, ".git")), true);

    // Exact no-op upsert should NOT create an extra commit.
    const noop = upsertHotEntry(
      cfg,
      {
        block: "decisions",
        key: "runtime-choice",
        content: "第一版：使用 Node 24 原生 ESM。",
        timestamp: "2026-12-09T08:00:00Z",
      },
      { now: "2026-12-09T08:00:00Z" },
    );
    assert.equal(noop.changed, false);
    assert.equal(noop.git.committed, false);
    assert.equal(noop.git.commit, c1.git.commit);

    // Commit 2: override decision
    const c2 = upsertHotEntry(
      cfg,
      {
        block: "decisions",
        key: "runtime-choice",
        content: "第二版：升级热冷分层并接入 MCP。",
        timestamp: "2026-12-10T09:00:00Z",
      },
      { now: "2026-12-10T09:00:00Z" },
    );
    assert.equal(c2.git.committed, true);
    assert.notEqual(c2.git.commit, c1.git.commit);

    // Commit 3: retire decision
    const c3 = retireHotEntry(
      cfg,
      {
        block: "decisions",
        key: "runtime-choice",
        reason: "误操作退休测试",
        timestamp: "2026-12-10T10:00:00Z",
      },
      { now: "2026-12-10T10:00:00Z" },
    );
    assert.equal(c3.git.committed, true);
    assert.equal(loadHotState(cfg.memoryDir).hot.decisions.entries.length, 0);

    const historyBeforeRollback = getMemoryHistory(cfg.memoryDir);
    assert.equal(historyBeforeRollback.length, 3);

    // Roll back to Commit 1 (append-only restore commit!)
    const rb = rollbackHotMemory(cfg, c1.git.commit);
    assert.equal(rb.committed, true);
    assert.equal(rb.targetCommit, c1.git.commit);

    // Active hot block and compiled MEMORY.md are restored to Commit 1!
    const restored = loadHotState(cfg.memoryDir);
    assert.equal(restored.hot.decisions.entries.length, 1);
    assert.match(restored.hot.decisions.entries[0].content, /第一版：使用 Node 24 原生 ESM/);
    assert.equal(restored.archive.decisions.entries.length, 0);
    assert.match(fs.readFileSync(cfg.compiledMemoryPath, "utf8"), /第一版：使用 Node 24 原生 ESM/);

    // Audit history now has 4 commits (rollback is non-destructive!).
    const historyAfterRollback = getMemoryHistory(cfg.memoryDir);
    assert.equal(historyAfterRollback.length, 4);
    assert.match(historyAfterRollback[0].subject, /^memory\(rollback\): restore blocks to /);

    // Unrelated legacy file untouched.
    assert.equal(fs.existsSync(legacyLog), true);
  });
});
