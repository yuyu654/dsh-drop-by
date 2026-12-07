import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonObject, writeJsonAtomic } from './json-file.js';
import { DEFAULTS } from './config-defaults.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * 路径允许被环境变量顶掉。
 * 为什么要这个：插件里加了一个「设置页直接写 config.json」的 HTTP 口，测试必须能把它
 * 指到临时目录——否则跑一次 `npm test` 就把主人的真实配置改了。顺带也支持「同一台机器
 * 跑两份不同配置」（PG_CONFIG_PATH=... node src/run.js --once）。
 */
function pathFromEnv(key, fallback) {
  const v = String(process.env[key] || '').trim();
  return v ? path.resolve(v) : fallback;
}

export const CONFIG_PATH = pathFromEnv('PG_CONFIG_PATH', path.join(ROOT, 'config.json'));
export const STATE_PATH = pathFromEnv('PG_STATE_PATH', path.join(ROOT, 'state.json'));
export const LOG_DIR = pathFromEnv('PG_LOG_DIR', path.join(ROOT, 'logs'));

const EXPLORATION_BIASES = new Set(['leisure', 'balanced', 'research']);

export function usesLegacyExplorationCadence(exploration) {
  return exploration?.leisureEvery != null && !EXPLORATION_BIASES.has(exploration.bias);
}

export function explorationBiasForUi(exploration) {
  if (EXPLORATION_BIASES.has(exploration?.bias)) return exploration.bias;
  if (!usesLegacyExplorationCadence(exploration)) return DEFAULTS.exploration.bias;
  const cadence = Number(exploration.leisureEvery);
  return cadence === 1 ? 'leisure' : cadence === 2 || cadence === 3 ? 'balanced' : 'research';
}

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function merge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over)) {
    out[k] = isObj(base[k]) && isObj(over[k]) ? merge(base[k], over[k]) : over[k];
  }
  return out;
}

function validateSections(value, defaults = DEFAULTS, section = '') {
  if (!isObj(value)) {
    throw new Error(`${path.basename(CONFIG_PATH)} 的${section || '根节点'}必须是 JSON 对象。`);
  }
  for (const [key, child] of Object.entries(defaults)) {
    if (isObj(child) && Object.hasOwn(value, key)) {
      validateSections(value[key], child, section ? section + '.' + key : key);
    }
  }
}

function readConfigFile() {
  const raw = readJsonObject(CONFIG_PATH);
  validateSections(raw);
  return raw;
}

export function loadConfig() {
  try {
    return loadSettingsConfig();
  } catch {
    return { ...normalizeConfig({}), enabled: false };
  }
}

export function loadSettingsConfig() {
  return normalizeConfig(readConfigFile());
}

function normalizeConfig(raw) {
  const hasFile = Object.keys(raw).length > 0;
  const cfg = merge(structuredClone(DEFAULTS), raw);
  const rawPrimary = raw?.channels?.primary;
  if (rawPrimary === 'internal' || rawPrimary === 'qq' || rawPrimary === 'douyin') {
    cfg.channels.primary = rawPrimary;
  } else if (hasFile) {
    // 升级旧配置时未写 channels.primary 的文件保持原 QQ 主通道行为，避免静默切换。
    cfg.channels.primary = 'qq';
  } else {
    cfg.channels.primary = 'internal';
  }
  if (usesLegacyExplorationCadence(raw?.exploration)) delete cfg.exploration.bias;
  else if (!EXPLORATION_BIASES.has(cfg.exploration?.bias)) {
    cfg.exploration = { ...DEFAULTS.exploration, ...cfg.exploration, bias: DEFAULTS.exploration.bias };
  }
  if (Object.hasOwn(raw?.content?.topics || {}, 'shareGapH') && !Object.hasOwn(raw?.content?.topics || {}, 'shareGapMin')) {
    const legacyH = Number(raw.content.topics.shareGapH);
    if (Number.isFinite(legacyH) && legacyH >= 0) {
      cfg.content = { ...cfg.content, topics: { ...cfg.content.topics, shareGapMin: Math.round(legacyH * 60) } };
    }
  }
  // 老版本会钳制这两个门槛。第一次加载显示过去实际生效的数值。
  if (cfg.timingVersion !== 1) {
    cfg.content = { ...cfg.content, topics: { ...cfg.content.topics } };
    const topics = cfg.content.topics;
    topics.screenHeavyMin = Math.max(720, Number(topics.screenHeavyMin) || 0);
    topics.longSitHours = Math.max(5, Number(topics.longSitHours) || 0);
    if (!Object.hasOwn(raw?.content?.topics || {}, 'screenMaxAgeH')) topics.screenMaxAgeH = topics.sleepMaxAgeH;
    const legacyFirst = Number(raw?.send?.split?.firstDelayMs);
    if (legacyFirst > 0) cfg.send = { ...cfg.send, split: { ...cfg.send.split, minFirstMs: legacyFirst } };
    cfg.timingVersion = 1;
  }
  // 升级旧配置里的默认 11 项腾讯系反作弊名单：未自定义过的用户自动补充外服/Steam 反作弊进程。
  const rawAcProcs = raw?.perception?.anticheat?.procs;
  const LEGACY_AC_11 = ['wegame', 'tencentdl', 'tcls', 'crossproxy', 'leagueclient', 'lolex', 'dnf', 'cf', 'valorant', 'vgtray', 'gamecoach'];
  if (Array.isArray(rawAcProcs) && rawAcProcs.length === LEGACY_AC_11.length &&
      LEGACY_AC_11.every((name, idx) => String(rawAcProcs[idx] || '').toLowerCase() === name)) {
    cfg.perception = {
      ...cfg.perception,
      anticheat: { ...cfg.perception.anticheat, procs: [...DEFAULTS.perception.anticheat.procs] },
    };
  }
  return cfg;
}

export function saveConfig(cfg) {
  readConfigFile();
  validateSections(cfg);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  writeJsonAtomic(CONFIG_PATH, cfg);
}

/** 支持 "idle.awaySec" 这种路径读。 */
export function getPath(obj, dotted, fallback) {
  const parts = String(dotted).split('.');
  let cur = obj;
  for (const p of parts) {
    if (!isObj(cur) || !(p in cur)) return fallback;
    cur = cur[p];
  }
  return cur;
}

/** 支持 "idle.awaySec=900" 这种路径写，值按 JSON 解析，失败当字符串。 */
export function setPath(obj, dotted, rawValue) {
  const parts = String(dotted).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isObj(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  let v = rawValue;
  try {
    v = JSON.parse(rawValue);
  } catch {
    v = rawValue;
  }
  cur[parts[parts.length - 1]] = v;
  return obj;
}
