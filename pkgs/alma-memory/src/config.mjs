/**
 * Configuration resolution for alma-memory.
 * Precedence: explicit CLI/programmatic overrides > env vars > config.json > defaults.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryError } from "./errors.mjs";
import { expandUserPath } from "./utils.mjs";

export const DEFAULT_API_URL = "http://127.0.0.1:3425/v1/chat/completions";
export const DEFAULT_MODEL = "group/all-fast-pool";

export const DEFAULT_HOT_CONFIG = {
  maxHotChars: 4800,
  profileLimitChars: 1600,
  preferencesLimitChars: 1400,
  decisionsLimitChars: 1800,
  workingStateLimitChars: 600,
  maxEntriesPerBlock: 20,
  workingStateMaxEntries: 8,
  profileTtlDays: 365,
  preferencesTtlDays: 180,
  decisionsTtlDays: 30,
  workingStateTtlHours: 72,
  gitAuthorName: "alma-memory",
  gitAuthorEmail: "alma-memory@local",
};

export const DEFAULT_COLD_SELECTOR_CONFIG = {
  enabled: true,
  mode: "heuristic",
  maxCandidates: 20,
  maxSelected: 5,
  snippetChars: 240,
  minScore: 0.35,
  apiUrl: null,
  model: null,
  apiKey: null,
  timeout: 15,
};

export const DEFAULT_COLD_CONFIG = {
  contextBefore: 2,
  contextAfter: 2,
  obeliskDbPath: null,
  selector: DEFAULT_COLD_SELECTOR_CONFIG,
};

export const DEFAULT_DISTILL_CONFIG = {
  apiUrl: DEFAULT_API_URL,
  model: DEFAULT_MODEL,
  apiKey: null,
  timeout: 120,
  retries: 1,
  initialLookbackDays: 7,
  maxMsgChars: 1600,
  maxInputChars: 24000,
};

export const DEFAULT_MCP_CONFIG = {
  serverName: "alma-memory",
  // Alma enforces an 8s hard timeout on MCP memory retrieval; keeping the LLM selector
  // side-query capped at 5s guarantees heuristic fallback completes before Alma times out.
  selectorTimeout: 5,
  includeMemories: true,
  almaApiUrl: "http://127.0.0.1:23001",
};

export function resolveXdgConfigHome() {
  return process.env.XDG_CONFIG_HOME
    ? path.resolve(expandUserPath(process.env.XDG_CONFIG_HOME))
    : path.join(os.homedir(), ".config");
}

export function resolveXdgStateHome() {
  return process.env.XDG_STATE_HOME
    ? path.resolve(expandUserPath(process.env.XDG_STATE_HOME))
    : path.join(os.homedir(), ".local", "state");
}

export function resolveAlmaDir(override = null) {
  if (override) {
    return path.resolve(expandUserPath(override));
  }
  if (process.env.ALMA_DIR) {
    return path.resolve(expandUserPath(process.env.ALMA_DIR));
  }
  const candidate = path.join(resolveXdgConfigHome(), "alma");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  if (process.platform === "darwin") {
    const macCandidate = path.join(os.homedir(), "Library", "Application Support", "alma");
    if (fs.existsSync(macCandidate)) {
      return macCandidate;
    }
  }
  return candidate;
}

export function resolveStateDir(override = null) {
  if (override) {
    return path.resolve(expandUserPath(override));
  }
  if (process.env.ALMA_MEMORY_STATE_DIR) {
    return path.resolve(expandUserPath(process.env.ALMA_MEMORY_STATE_DIR));
  }
  return path.join(resolveXdgStateHome(), "alma-memory");
}

export function resolveDefaultConfigPath(override = null) {
  if (override) {
    return path.resolve(expandUserPath(override));
  }
  if (process.env.ALMA_MEMORY_CONFIG) {
    return path.resolve(expandUserPath(process.env.ALMA_MEMORY_CONFIG));
  }
  return path.join(resolveXdgConfigHome(), "alma-memory", "config.json");
}

export function loadConfigFile(configPath) {
  if (!configPath || !fs.existsSync(configPath)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new MemoryError(`config file must contain a JSON object: ${configPath}`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof MemoryError) {
      throw err;
    }
    throw new MemoryError(`failed to read config file ${configPath}: ${err.message}`, {
      cause: err,
    });
  }
}

/**
 * Build a complete resolved runtime config object from config file, env vars, and overrides.
 */
export function resolveConfig(overrides = {}) {
  const configPath = resolveDefaultConfigPath(overrides.configPath ?? null);
  const fileCfg = overrides.ignoreConfigFile ? {} : loadConfigFile(configPath);

  const almaDir = resolveAlmaDir(overrides.almaDir ?? fileCfg.almaDir ?? null);
  const stateDir = resolveStateDir(overrides.stateDir ?? fileCfg.stateDir ?? null);
  const memoryDir = overrides.memoryDir
    ? path.resolve(expandUserPath(overrides.memoryDir))
    : process.env.ALMA_MEMORY_DIR
      ? path.resolve(expandUserPath(process.env.ALMA_MEMORY_DIR))
      : fileCfg.memoryDir
        ? path.resolve(expandUserPath(fileCfg.memoryDir))
        : path.join(almaDir, "memory");

  const dbPath = overrides.dbPath
    ? path.resolve(expandUserPath(overrides.dbPath))
    : fileCfg.dbPath
      ? path.resolve(expandUserPath(fileCfg.dbPath))
      : path.join(almaDir, "chat_threads.db");

  const compiledMemoryPath = overrides.compiledMemoryPath
    ? path.resolve(expandUserPath(overrides.compiledMemoryPath))
    : fileCfg.compiledMemoryPath
      ? path.resolve(expandUserPath(fileCfg.compiledMemoryPath))
      : path.join(almaDir, "MEMORY.md");

  const archiveDbPath = overrides.archiveDbPath
    ? path.resolve(expandUserPath(overrides.archiveDbPath))
    : fileCfg.archiveDbPath
      ? path.resolve(expandUserPath(fileCfg.archiveDbPath))
      : path.join(stateDir, "archive.sqlite");

  const statePath = path.join(stateDir, "state.json");
  const lockPath = path.join(stateDir, "lock");

  const hot = {
    ...DEFAULT_HOT_CONFIG,
    ...(fileCfg.hot ?? {}),
    ...(overrides.hot ?? {}),
  };

  const coldRawObelisk =
    overrides.cold?.obeliskDbPath ??
    process.env.ALMA_MEMORY_OBELISK_DB ??
    fileCfg.cold?.obeliskDbPath ??
    null;

  const fileSelector = fileCfg.cold?.selector ?? {};
  const overrideSelector = overrides.cold?.selector ?? {};
  const envSelectorMode = process.env.ALMA_MEMORY_SELECTOR_MODE;
  const selectorMode =
    overrideSelector.mode ??
    envSelectorMode ??
    fileSelector.mode ??
    DEFAULT_COLD_SELECTOR_CONFIG.mode;
  const selectorEnabled =
    overrideSelector.enabled ??
    (overrideSelector.enable !== undefined ? overrideSelector.enable : undefined) ??
    fileSelector.enabled ??
    (fileSelector.enable !== undefined ? fileSelector.enable : undefined) ??
    DEFAULT_COLD_SELECTOR_CONFIG.enabled;

  const selector = {
    ...DEFAULT_COLD_SELECTOR_CONFIG,
    ...fileSelector,
    ...overrideSelector,
    enabled: Boolean(selectorEnabled) && selectorMode !== "off",
    mode: selectorMode,
    apiUrl:
      overrideSelector.apiUrl ??
      process.env.ALMA_MEMORY_SELECTOR_API_URL ??
      fileSelector.apiUrl ??
      null,
    model:
      overrideSelector.model ??
      process.env.ALMA_MEMORY_SELECTOR_MODEL ??
      fileSelector.model ??
      null,
    apiKey:
      overrideSelector.apiKey ??
      process.env.ALMA_MEMORY_SELECTOR_API_KEY ??
      fileSelector.apiKey ??
      null,
  };
  delete selector.enable;

  const cold = {
    ...DEFAULT_COLD_CONFIG,
    ...(fileCfg.cold ?? {}),
    ...(overrides.cold ?? {}),
    obeliskDbPath: coldRawObelisk ? path.resolve(expandUserPath(coldRawObelisk)) : null,
    selector,
  };

  const distill = {
    ...DEFAULT_DISTILL_CONFIG,
    ...(fileCfg.distill ?? {}),
    apiUrl:
      overrides.distill?.apiUrl ??
      process.env.ALMA_MEMORY_API_URL ??
      process.env.MAGPIE_API_URL ??
      fileCfg.distill?.apiUrl ??
      DEFAULT_API_URL,
    model:
      overrides.distill?.model ??
      process.env.ALMA_MEMORY_MODEL ??
      fileCfg.distill?.model ??
      DEFAULT_MODEL,
    apiKey:
      overrides.distill?.apiKey ??
      process.env.ALMA_MEMORY_API_KEY ??
      process.env.OPENAI_API_KEY ??
      fileCfg.distill?.apiKey ??
      null,
    ...(overrides.distill?.timeout !== undefined ? { timeout: overrides.distill.timeout } : {}),
    ...(overrides.distill?.retries !== undefined ? { retries: overrides.distill.retries } : {}),
    ...(overrides.distill?.initialLookbackDays !== undefined
      ? { initialLookbackDays: overrides.distill.initialLookbackDays }
      : {}),
    ...(overrides.distill?.maxMsgChars !== undefined
      ? { maxMsgChars: overrides.distill.maxMsgChars }
      : {}),
    ...(overrides.distill?.maxInputChars !== undefined
      ? { maxInputChars: overrides.distill.maxInputChars }
      : {}),
  };

  const fileMcp = fileCfg.mcp ?? {};
  const overrideMcp = overrides.mcp ?? {};
  const mcp = {
    ...DEFAULT_MCP_CONFIG,
    ...fileMcp,
    ...overrideMcp,
    serverName:
      overrideMcp.serverName ??
      process.env.ALMA_MEMORY_MCP_SERVER_NAME ??
      fileMcp.serverName ??
      DEFAULT_MCP_CONFIG.serverName,
    selectorTimeout: Math.max(
      1,
      Number(
        overrideMcp.selectorTimeout ??
          process.env.ALMA_MEMORY_MCP_SELECTOR_TIMEOUT ??
          fileMcp.selectorTimeout ??
          DEFAULT_MCP_CONFIG.selectorTimeout,
      ) || DEFAULT_MCP_CONFIG.selectorTimeout,
    ),
    includeMemories: Boolean(
      overrideMcp.includeMemories ??
        fileMcp.includeMemories ??
        DEFAULT_MCP_CONFIG.includeMemories,
    ),
    almaApiUrl:
      overrideMcp.almaApiUrl ??
      process.env.ALMA_API_URL ??
      fileMcp.almaApiUrl ??
      DEFAULT_MCP_CONFIG.almaApiUrl,
  };

  return {
    configPath,
    almaDir,
    stateDir,
    memoryDir,
    dbPath,
    compiledMemoryPath,
    archiveDbPath,
    statePath,
    lockPath,
    hot,
    cold,
    distill,
    mcp,
  };
}
