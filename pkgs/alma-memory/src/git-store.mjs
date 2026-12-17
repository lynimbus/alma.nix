/**
 * Git-backed version control for the hot MemFS directory.
 *
 * Every mutation auto-commits with a structured message for auditability,
 * and rollback creates a non-destructive restore commit so audit history is never lost.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_HOT_CONFIG } from "./config.mjs";
import { GitStoreError } from "./errors.mjs";
import { atomicWriteText } from "./utils.mjs";

const TRACKED_SUBDIRS = ["system", "archive"];

function runGit(repoDir, args, { allowFail = false } = {}) {
  try {
    return execFileSync(
      "git",
      ["-c", "core.autocrlf=false", "-c", "core.quotepath=false", ...args],
      {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (err) {
    if (allowFail) {
      return null;
    }
    const stderr = err?.stderr ? String(err.stderr).trim() : err?.message || String(err);
    throw new GitStoreError(`git ${args.join(" ")} failed: ${stderr}`, { cause: err });
  }
}

export function ensureGitRepo(memoryDir, hotConfig = DEFAULT_HOT_CONFIG) {
  fs.mkdirSync(memoryDir, { recursive: true });
  const gitDir = path.join(memoryDir, ".git");
  const isNew = !fs.existsSync(gitDir);

  if (isNew) {
    // Try initializing with `main` branch; fall back gracefully on older git versions.
    const initMain = runGit(memoryDir, ["init", "-b", "main"], { allowFail: true });
    if (initMain === null) {
      runGit(memoryDir, ["init"]);
    }
  }

  const authorName = hotConfig.gitAuthorName || DEFAULT_HOT_CONFIG.gitAuthorName;
  const authorEmail = hotConfig.gitAuthorEmail || DEFAULT_HOT_CONFIG.gitAuthorEmail;

  // Always configure local author & disable gpgsign so headless systemd / sandbox commits never hang.
  runGit(memoryDir, ["config", "user.name", authorName]);
  runGit(memoryDir, ["config", "user.email", authorEmail]);
  runGit(memoryDir, ["config", "commit.gpgsign", "false"]);

  const gitignorePath = path.join(memoryDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    atomicWriteText(gitignorePath, "*.tmp\n.DS_Store\n");
  }

  return { initialized: isNew };
}

export function hasCommits(memoryDir) {
  if (!fs.existsSync(path.join(memoryDir, ".git"))) {
    return false;
  }
  return runGit(memoryDir, ["rev-parse", "--verify", "HEAD"], { allowFail: true }) !== null;
}

export function getHeadCommit(memoryDir) {
  if (!hasCommits(memoryDir)) {
    return null;
  }
  return runGit(memoryDir, ["rev-parse", "HEAD"]).trim();
}

export function buildCommitMessage(action, summary = null) {
  if (!summary) {
    return `memory(${action}): update memory blocks`;
  }
  const tokens = [];
  if (summary.added?.length) tokens.push(`+${summary.added.length} added`);
  if (summary.overridden?.length) tokens.push(`~${summary.overridden.length} overridden`);
  if (summary.superseded?.length) tokens.push(`^${summary.superseded.length} superseded`);
  if (summary.retired?.length) tokens.push(`x${summary.retired.length} retired`);
  if (summary.demoted?.length) tokens.push(`v${summary.demoted.length} demoted`);
  if (summary.workingStateUpdated) tokens.push("~working_state");
  const headline =
    tokens.length > 0
      ? `memory(${action}): ${tokens.join(", ")}`
      : `memory(${action}): sync memory blocks`;

  const details = [];
  for (const a of summary.added ?? []) details.push(`- add ${a.block}:${a.key}`);
  for (const o of summary.overridden ?? []) details.push(`- override ${o.block}:${o.key}`);
  for (const s of summary.superseded ?? []) details.push(`- supersede ${s.block}:${s.key} -> ${s.by}`);
  for (const r of summary.retired ?? []) details.push(`- retire ${r.block}:${r.key} (${r.reason})`);
  for (const d of summary.demoted ?? []) details.push(`- demote ${d.block}:${d.key} (${d.reason})`);
  if (summary.workingStateUpdated) details.push("- update working_state (72h rolling)");

  if (details.length === 0) {
    return headline;
  }
  return `${headline}\n\n${details.join("\n")}`;
}

/**
 * Stage `.gitignore`, `system/`, and `archive/` and create a commit if anything changed.
 * Returns `{ committed, commit, message }`.
 */
export function commitMemoryChanges(
  memoryDir,
  message,
  { hotConfig = DEFAULT_HOT_CONFIG } = {},
) {
  ensureGitRepo(memoryDir, hotConfig);

  const stagePaths = [".gitignore"];
  for (const sub of TRACKED_SUBDIRS) {
    if (fs.existsSync(path.join(memoryDir, sub))) {
      stagePaths.push(sub);
    }
  }
  runGit(memoryDir, ["add", "-A", "--", ...stagePaths]);

  const stagedStatus = runGit(memoryDir, ["diff", "--cached", "--name-only"]).trim();
  if (!stagedStatus) {
    return {
      committed: false,
      commit: getHeadCommit(memoryDir),
      message: null,
    };
  }

  runGit(memoryDir, ["commit", "--no-gpg-sign", "-m", message]);
  const commit = getHeadCommit(memoryDir);
  return { committed: true, commit, message };
}

/**
 * Return recent Git commits for the memory repository.
 */
export function getMemoryHistory(memoryDir, { limit = 20 } = {}) {
  if (!hasCommits(memoryDir)) {
    return [];
  }
  const n = Math.max(1, Number(limit) || 20);
  const raw = runGit(memoryDir, [
    "log",
    `-n`,
    String(n),
    "--date=iso-strict",
    "--format=%H%x1f%h%x1f%ad%x1f%s",
  ]).trim();
  if (!raw) {
    return [];
  }
  return raw.split("\n").map((line) => {
    const [hash, shortHash, date, subject] = line.split("\x1f");
    return { hash, shortHash, date, subject };
  });
}

function listFilesRecursive(baseDir, relPrefix) {
  const full = path.join(baseDir, relPrefix);
  if (!fs.existsSync(full)) {
    return [];
  }
  const results = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(baseDir, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

/**
 * Safely restore `system/` and `archive/` to the exact state at `targetRef`
 * and record a new rollback commit so audit history remains append-only.
 */
export function rollbackMemoryToCommit(
  memoryDir,
  targetRef,
  { hotConfig = DEFAULT_HOT_CONFIG } = {},
) {
  if (!targetRef || typeof targetRef !== "string") {
    throw new GitStoreError("rollback target commit ref is required");
  }
  if (!hasCommits(memoryDir)) {
    throw new GitStoreError("memory repository has no commits to roll back to");
  }

  const resolvedHash = runGit(memoryDir, ["rev-parse", "--verify", `${targetRef}^{commit}`]).trim();
  const shortHash = resolvedHash.slice(0, 7);

  // Determine files under system/ and archive/ in the target commit.
  const targetFilesRaw = runGit(memoryDir, [
    "ls-tree",
    "-r",
    "--name-only",
    resolvedHash,
    "--",
    ...TRACKED_SUBDIRS,
  ]).trim();
  const targetFiles = new Set(targetFilesRaw ? targetFilesRaw.split("\n") : []);

  // Remove any current files under system/ or archive/ that did not exist in targetRef.
  for (const sub of TRACKED_SUBDIRS) {
    for (const currentRel of listFilesRecursive(memoryDir, sub)) {
      if (!targetFiles.has(currentRel)) {
        fs.rmSync(path.join(memoryDir, currentRel), { force: true });
      }
    }
  }

  // Restore files from targetRef.
  if (targetFiles.size > 0) {
    runGit(memoryDir, ["checkout", resolvedHash, "--", ...targetFiles]);
  }

  const result = commitMemoryChanges(
    memoryDir,
    `memory(rollback): restore blocks to ${shortHash}`,
    { hotConfig },
  );

  return {
    targetCommit: resolvedHash,
    shortTarget: shortHash,
    ...result,
  };
}
