/**
 * @fileoverview HumanMind v0.3.0 核心数据结构、枚举常量、数值裁剪工具与状态校验/迁移器。
 *
 * v3 完整契约（向下 100% 兼容 v1 / v2 状态迁移）：
 * - 6 维连续正交人格空间（warmth / reactivity / dominance / guard / empathy / expressiveness）
 * - 自我模型静态人设锚点（coreValues / speechStyle / sleepSchedule）与二阶镜像自我认知（mirrorCognition）
 * - 多维情绪状态机（valence / arousal / vulnerability / anger / energy）
 * - 对话信号（含 emotionalSupply）与多轮滑动平均统计（signalStats）
 * - 全局默认后台 API（defaultTextBackend）+ 5 大功能路由槽位（含 quickEvaluator）
 *
 * 硬性红线：零 DOM / 零宿主全局依赖，纯原生 ES6 Module，零占位符，绝不修改入参。
 */

/**
 * 当前状态与配置 Schema 版本号（v3：v0.3.0 理想完全体）。
 * @type {number}
 */
export const SCHEMA_VERSION = 3;

/**
 * 脆弱度稳态基准值。
 * @type {number}
 */
export const DEFAULT_VULNERABILITY_BASELINE = 0.15;

/**
 * 精力值稳态基准值。
 * @type {number}
 */
export const DEFAULT_ENERGY_BASELINE = 0.75;

/**
 * 默认深夜低防线作息窗口（23:00 至次日 05:00）。
 * @readonly
 */
export const DEFAULT_SLEEP_SCHEDULE = Object.freeze({
  lateNightStartHour: 23,
  lateNightEndHour: 5,
});

/**
 * 事实条目状态枚举。
 * @readonly
 * @enum {'active' | 'outdated'}
 */
export const FACT_STATUSES = Object.freeze({
  ACTIVE: 'active',
  OUTDATED: 'outdated',
});

/**
 * 时序图谱边状态枚举。
 * @readonly
 * @enum {'active' | 'outdated'}
 */
export const EDGE_STATUSES = Object.freeze({
  ACTIVE: 'active',
  OUTDATED: 'outdated',
});

/**
 * 关系发展阶段枚举。
 * @readonly
 * @enum {'stranger' | 'acquaintance' | 'ambiguous' | 'intimate'}
 */
export const RELATIONSHIP_STAGES = Object.freeze({
  STRANGER: 'stranger',
  ACQUAINTANCE: 'acquaintance',
  AMBIGUOUS: 'ambiguous',
  INTIMATE: 'intimate',
});

/**
 * 隐性/压抑记忆状态枚举。
 * @readonly
 * @enum {'suppressed' | 'expressed' | 'cooldown'}
 */
export const SUPPRESSED_STATUSES = Object.freeze({
  SUPPRESSED: 'suppressed',
  EXPRESSED: 'expressed',
  COOLDOWN: 'cooldown',
});

/**
 * 多渠道 API 路由 5 大功能槽位枚举。
 * @readonly
 * @enum {'quickEvaluator' | 'embedding' | 'reranker' | 'fastExtractor' | 'deepConsolidator'}
 */
export const ROUTING_SLOTS = Object.freeze({
  QUICK_EVALUATOR: 'quickEvaluator',
  EMBEDDING: 'embedding',
  RERANKER: 'reranker',
  FAST_EXTRACTOR: 'fastExtractor',
  DEEP_CONSOLIDATOR: 'deepConsolidator',
});

/**
 * 双向人格模型 6 维连续正交空间坐标轴列表。
 * - warmth: 0=极度高冷疏离 ~ 1=热情外露
 * - reactivity: 0=钝感平稳 ~ 1=易怒/敏感/易破防
 * - dominance: 0=顺从退让 ~ 1=强势主导
 * - guard: 0=直球低设防 ~ 1=高防备/边界感强
 * - empathy: 0=冷硬克制 ~ 1=心软共情（调制安慰脆弱增幅与消气速度）
 * - expressiveness: 0=口是心非/嘴硬 ~ 1=直率坦诚外露
 * @readonly
 * @type {readonly ['warmth', 'reactivity', 'dominance', 'guard', 'empathy', 'expressiveness']}
 */
export const TRAIT_AXES = Object.freeze([
  'warmth',
  'reactivity',
  'dominance',
  'guard',
  'empathy',
  'expressiveness',
]);

/**
 * 全系统数值字段合法边界表。
 * @readonly
 */
export const FIELD_BOUNDS = Object.freeze({
  unit: Object.freeze({ min: 0, max: 1 }),
  valence: Object.freeze({ min: -1, max: 1 }),
  arousal: Object.freeze({ min: 0, max: 1 }),
  vulnerability: Object.freeze({ min: 0, max: 1 }),
  anger: Object.freeze({ min: 0, max: 1 }),
  energy: Object.freeze({ min: 0, max: 1 }),
  inhibition: Object.freeze({ min: 0, max: 1 }),
  trait: Object.freeze({ min: 0, max: 1 }),
  approachIntent: Object.freeze({ min: -1, max: 1 }),
  signal: Object.freeze({ min: 0, max: 1 }),
  emotionalSupply: Object.freeze({ min: -1, max: 1 }),
  hour: Object.freeze({ min: 0, max: 23 }),
  confidence: Object.freeze({ min: 0, max: 1 }),
  importance: Object.freeze({ min: 0, max: 1 }),
  strength: Object.freeze({ min: 0, max: 1 }),
  weight: Object.freeze({ min: 0, max: 1 }),
  intimacy: Object.freeze({ min: 0, max: 1 }),
  timeoutMs: Object.freeze({ min: 1000, max: 300000 }),
  maxPromptChars: Object.freeze({ min: 200, max: 32000 }),
  idleConsolidationMinutes: Object.freeze({ min: 1, max: 10080 }),
  maxRetrievedMemories: Object.freeze({ min: 1, max: 50 }),
});

/**
 * 默认对话感知信号基线。
 * @readonly
 */
export const DEFAULT_SIGNALS = Object.freeze({
  userWarmth: 0.5,
  userCaution: 0.3,
  friction: 0.1,
  encouragement: 0.2,
  emotionalSupply: 0,
});

/**
 * 旧版离散 goalTowardUser 到连续 approachIntent 的兼容迁移映射。
 * @readonly
 * @type {Readonly<Record<string, number>>}
 */
const LEGACY_GOAL_TO_INTENT = Object.freeze({
  neutral: 0,
  approaching_warm: 0.7,
  maintaining_distance: -0.7,
  appeasing: 0.35,
});

/** @type {ReadonlySet<string>} */
const VALID_FACT_STATUSES = new Set(Object.values(FACT_STATUSES));
/** @type {ReadonlySet<string>} */
const VALID_EDGE_STATUSES = new Set(Object.values(EDGE_STATUSES));
/** @type {ReadonlySet<string>} */
const VALID_RELATIONSHIP_STAGES = new Set(Object.values(RELATIONSHIP_STAGES));
/** @type {ReadonlySet<string>} */
const VALID_SUPPRESSED_STATUSES = new Set(Object.values(SUPPRESSED_STATUSES));
/** @type {ReadonlySet<string>} */
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 5 大路由槽位默认超时毫秒数映射。
 * @readonly
 */
const DEFAULT_SLOT_TIMEOUTS = Object.freeze({
  [ROUTING_SLOTS.QUICK_EVALUATOR]: 2500,
  [ROUTING_SLOTS.EMBEDDING]: 15000,
  [ROUTING_SLOTS.RERANKER]: 15000,
  [ROUTING_SLOTS.FAST_EXTRACTOR]: 20000,
  [ROUTING_SLOTS.DEEP_CONSOLIDATOR]: 45000,
});

/** @type {number} */
let idSequenceCounter = 0;

/**
 * @typedef {'active' | 'outdated'} FactStatus
 * @typedef {'active' | 'outdated'} EdgeStatus
 * @typedef {'stranger' | 'acquaintance' | 'ambiguous' | 'intimate'} RelationshipStage
 * @typedef {'suppressed' | 'expressed' | 'cooldown'} SuppressedMemoryStatus
 * @typedef {'quickEvaluator' | 'embedding' | 'reranker' | 'fastExtractor' | 'deepConsolidator'} RoutingSlotName
 * @typedef {'warmth' | 'reactivity' | 'dominance' | 'guard' | 'empathy' | 'expressiveness'} TraitAxis
 *
 * @typedef {Object} Fact
 * @property {string} id
 * @property {string} key
 * @property {string} value
 * @property {FactStatus} status
 * @property {number} confidence
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string | null} replacedBy
 *
 * @typedef {Object} PersonaTraits
 * @property {number} warmth - 温暖外露度 [0, 1]（1 - 高冷度）
 * @property {number} reactivity - 易怒/敏感反应度 [0, 1]
 * @property {number} dominance - 主导强势度 [0, 1]
 * @property {number} guard - 防备边界度 [0, 1]
 * @property {number} empathy - 共情/心软度 [0, 1]
 * @property {number} expressiveness - 直率外露度 [0, 1]（0=口是心非/嘴硬 ~ 1=直率坦白）
 *
 * @typedef {Object} PersonaTriggers
 * @property {string[]} landmines
 * @property {string[]} soothers
 *
 * @typedef {Object} SleepSchedule
 * @property {number} lateNightStartHour - 深夜低防线开始小时 [0, 23]
 * @property {number} lateNightEndHour - 深夜低防线结束小时 [0, 23]
 *
 * @typedef {Object} SelfProfileAnchors
 * @property {string[]} coreValues - 静态核心价值观
 * @property {string} speechStyle - 语言风格底色
 * @property {SleepSchedule} sleepSchedule - 角色自定义作息表
 *
 * @typedef {Object} MirrorCognition
 * @property {string} perceivedSelfByUser - 二阶认知：我认为对方眼中的我是什么样
 * @property {string[]} observedUserAdaptations - 我察觉到对方因我性格做出的适应
 *
 * @typedef {Object} PersonaModel
 * @property {Fact[]} facts
 * @property {PersonaTraits} traits
 * @property {string[]} customTraits
 * @property {PersonaTriggers} triggers
 *
 * @typedef {PersonaModel & {
 *   selfAwareness: string,
 *   approachIntent: number,
 *   profile: SelfProfileAnchors,
 *   mirrorCognition: MirrorCognition,
 * }} SelfPersonaModel
 *
 * @typedef {Object} DialogueSignals
 * @property {number} userWarmth - 主动/热情度 [0, 1]
 * @property {number} userCaution - 谨慎/小心翼翼程度 [0, 1]
 * @property {number} friction - 冲突/摩擦度 [0, 1]
 * @property {number} encouragement - 安慰/鼓舞强度 [0, 1]
 * @property {number} emotionalSupply - 情绪供给净值 [-1, 1]（负=索取，正=给予情绪价值）
 *
 * @typedef {Object} SignalStats
 * @property {number} sampleCount - 已追踪轮数
 * @property {number} emaWarmth - 多轮 EMA 热情度 [0, 1]
 * @property {number} emaCaution - 多轮 EMA 谨慎度 [0, 1]
 * @property {number} emaFriction - 多轮 EMA 摩擦度 [0, 1]
 * @property {number} emaEncouragement - 多轮 EMA 鼓励度 [0, 1]
 * @property {number} emaSupply - 多轮 EMA 情绪供给度 [-1, 1]
 *
 * @typedef {Object} EmotionTag
 * @property {number} valence
 * @property {number} arousal
 *
 * @typedef {Object} EpisodicMemory
 * @property {string} id
 * @property {string} summary
 * @property {string} fuzzySummary
 * @property {string[]} keywords
 * @property {number[] | null} embedding
 * @property {EmotionTag} emotionTag
 * @property {number} importance
 * @property {number} strength
 * @property {number} recallCount
 * @property {number} createdAt
 * @property {number} lastRecalledAt
 * @property {boolean} isFuzzed
 *
 * @typedef {Object} GraphEdge
 * @property {string} id
 * @property {string} source
 * @property {string} relation
 * @property {string} target
 * @property {EdgeStatus} status
 * @property {number} weight
 * @property {string | null} memoryId
 * @property {number} createdAt
 * @property {number} updatedAt
 *
 * @typedef {Object} RelationshipState
 * @property {RelationshipStage} stage
 * @property {number} intimacy
 * @property {string[]} interactionRules
 *
 * @typedef {Object} MoodState
 * @property {number} valence - 愉悦效价 [-1, 1]
 * @property {number} arousal - 唤醒激动度 [0, 1]
 * @property {number} vulnerability - 脆弱易感度 [0, 1]
 * @property {number} anger - 烦躁/怒气值 [0, 1]
 * @property {number} energy - 精力值 [0, 1]
 * @property {number} baselineValence
 * @property {number} baselineArousal
 * @property {number} baselineAnger
 * @property {number} lastUpdatedAt
 * @property {number} lastInhibitionThreshold
 *
 * @typedef {Object} SuppressedMemory
 * @property {string} id
 * @property {string} content
 * @property {number} minIntimacy
 * @property {number} requiredLowInhibition
 * @property {SuppressedMemoryStatus} status
 * @property {number} createdAt
 * @property {number | null} expressedAt
 *
 * @typedef {Object} StateMeta
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number | null} lastConsolidatedAt
 * @property {number} turnCount
 *
 * @typedef {Object} HumanMindState
 * @property {number} schemaVersion
 * @property {string} characterId
 * @property {string} chatId
 * @property {SelfPersonaModel} self_model
 * @property {PersonaModel} user_model
 * @property {EpisodicMemory[]} episodic_memories
 * @property {GraphEdge[]} graph_edges
 * @property {RelationshipState} relationship
 * @property {MoodState} mood
 * @property {SuppressedMemory[]} suppressed_memories
 * @property {DialogueSignals} lastSignals
 * @property {SignalStats} signalStats
 * @property {StateMeta} meta
 *
 * @typedef {Object} ApiProvider
 * @property {string} id
 * @property {string} name
 * @property {string} baseUrl
 * @property {string} apiKey
 * @property {Record<string, string>} extraHeaders
 *
 * @typedef {Object} DefaultTextBackendConfig
 * @property {string} providerId - 全局默认后台文本渠道 ID
 * @property {string} model - 全局默认后台文本模型名
 *
 * @typedef {Object} RoutingSlotConfig
 * @property {boolean} enabled
 * @property {string} providerId
 * @property {string} model
 * @property {number} timeoutMs
 *
 * @typedef {RoutingSlotConfig & { reuseFastExtractor: boolean }} DeepConsolidatorSlotConfig
 *
 * @typedef {Object} ApiRoutingConfig
 * @property {RoutingSlotConfig} quickEvaluator - 生成前极速情绪与姿态评估槽位
 * @property {RoutingSlotConfig} embedding - 向量嵌入槽位
 * @property {RoutingSlotConfig} reranker - 检索重排槽位
 * @property {RoutingSlotConfig} fastExtractor - 每轮快速提取槽位
 * @property {DeepConsolidatorSlotConfig} deepConsolidator - 冷场深度巩固槽位
 *
 * @typedef {Object} BehaviorConfig
 * @property {boolean} enabled
 * @property {number} maxPromptChars
 * @property {number} idleConsolidationMinutes
 * @property {boolean} enableTimeOverride
 * @property {number | null} simulatedTimeMs
 * @property {boolean} autoExtractOnMessage
 * @property {boolean} autoConsolidateOnIdle
 * @property {number} maxRetrievedMemories
 * @property {boolean} debugLogging
 *
 * @typedef {Object} HumanMindSettings
 * @property {number} schemaVersion
 * @property {ApiProvider[]} providers
 * @property {DefaultTextBackendConfig} defaultTextBackend
 * @property {ApiRoutingConfig} routing
 * @property {BehaviorConfig} behavior
 *
 * @typedef {Object} NormalizeOptions
 * @property {number} [now]
 * @property {string} [characterId]
 * @property {string} [chatId]
 */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseNumeric(value) {
  if (typeof value === 'number') {
    return Number.isNaN(value) ? null : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function roundClean(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 数值边界裁剪工具，支持越界裁剪、无穷值封顶及非法输入回退。
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} [fallback]
 * @returns {number}
 */
export function clamp(value, min, max, fallback) {
  let lo = typeof min === 'number' && Number.isFinite(min) ? min : 0;
  let hi = typeof max === 'number' && Number.isFinite(max) ? max : 1;
  if (lo > hi) {
    const tmp = lo;
    lo = hi;
    hi = tmp;
  }

  const parsedFallback = parseNumeric(fallback);
  const safeFallback =
    parsedFallback !== null && Number.isFinite(parsedFallback)
      ? Math.min(hi, Math.max(lo, parsedFallback))
      : lo;

  const parsed = parseNumeric(value);
  if (parsed === null) {
    return safeFallback;
  }
  if (parsed === Infinity) {
    return hi;
  }
  if (parsed === -Infinity) {
    return lo;
  }
  if (parsed < lo) {
    return lo;
  }
  if (parsed > hi) {
    return hi;
  }
  return Object.is(parsed, -0) ? 0 : parsed;
}

function clampInt(value, min, max, fallback) {
  const clamped = clamp(value, min, max, fallback);
  const rounded = Math.round(clamped);
  return clamp(rounded, min, max, fallback);
}

function normalizeNonNegativeInt(value, fallback = 0) {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0
      ? Math.floor(fallback)
      : 0;
  const parsed = parseNumeric(value);
  if (parsed === null || !Number.isFinite(parsed)) {
    return safeFallback;
  }
  if (parsed <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed));
}

function normalizeTimestamp(value, fallbackNow) {
  const parsed = parseNumeric(value);
  if (parsed !== null && Number.isFinite(parsed) && parsed >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs) && dateMs >= 0) {
        return Math.floor(dateMs);
      }
    }
  }
  return fallbackNow;
}

function normalizeNullableTimestamp(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const parsed = parseNumeric(value);
  if (parsed !== null && Number.isFinite(parsed) && parsed >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs) && dateMs >= 0) {
        return Math.floor(dateMs);
      }
    }
  }
  return null;
}

function resolveNow(options) {
  if (isPlainObject(options) && options.now !== undefined) {
    const parsed = parseNumeric(options.now);
    if (parsed !== null && Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed));
    }
  }
  return Date.now();
}

/**
 * 生成不依赖浏览器宿主全局对象的唯一实体 ID。
 * @param {string} [prefix='hm']
 * @returns {string}
 */
export function createId(prefix = 'hm') {
  const safePrefix =
    typeof prefix === 'string' && prefix.trim().length > 0
      ? prefix.trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'hm'
      : 'hm';

  if (
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return `${safePrefix}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
  }

  idSequenceCounter = (idSequenceCounter + 1) % 1000000;
  const timePart = Date.now().toString(36);
  const seqPart = idSequenceCounter.toString(36).padStart(4, '0');
  const randPart = Math.floor(Math.random() * 0x100000000)
    .toString(36)
    .padStart(7, '0');
  return `${safePrefix}_${timePart}${seqPart}${randPart}`;
}

function ensureUniqueId(candidate, usedIds, prefix) {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  let id = trimmed.length > 0 ? trimmed : createId(prefix);
  while (usedIds.has(id)) {
    id = createId(prefix);
  }
  usedIds.add(id);
  return id;
}

function normalizeString(value, fallback = '') {
  if (typeof value === 'string') {
    return value.trim();
  }
  return fallback;
}

function normalizeFlexibleString(value, fallback = '') {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'boolean') {
    return String(value);
  }
  return fallback;
}

function normalizeNullableString(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function normalizeEnum(value, allowedSet, fallback) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (allowedSet.has(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}

/**
 * 将未知输入归一化为去重、去空白、非空的字符串数组（保持原顺序，绝不修改入参）。
 * @param {unknown} input
 * @returns {string[]}
 */
export function normalizeStringArray(input) {
  if (!Array.isArray(input)) {
    return [];
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const result = [];
  for (const item of input) {
    if (typeof item !== 'string') {
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeEmbedding(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return null;
  }
  const vector = new Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      return null;
    }
    vector[i] = Object.is(item, -0) ? 0 : item;
  }
  return vector;
}

function normalizeExtraHeaders(input) {
  if (!isPlainObject(input)) {
    return {};
  }
  /** @type {Record<string, string>} */
  const headers = {};
  for (const [rawKey, rawVal] of Object.entries(input)) {
    const key = rawKey.trim();
    if (key.length === 0 || FORBIDDEN_OBJECT_KEYS.has(key) || /[\r\n:]/.test(key)) {
      continue;
    }
    const strVal = normalizeFlexibleString(rawVal, '');
    if (strVal.length === 0) {
      continue;
    }
    headers[key] = strVal.replace(/[\r\n]+/g, ' ').trim();
  }
  return headers;
}

function normalizeBaseUrl(input) {
  const trimmed = normalizeString(input, '');
  if (trimmed.length === 0) {
    return '';
  }
  return trimmed.replace(/\/+$/, '');
}

/* ============================================================================
 * 1. 双向人格模型（Fact / 6D Traits / Triggers / Profile / MirrorCognition）
 * ============================================================================ */

/**
 * 归一化单条事实记录。
 * @param {unknown} raw
 * @param {NormalizeOptions} [options]
 * @returns {Fact}
 */
export function normalizeFact(raw, options) {
  const now = resolveNow(options);
  const src = isPlainObject(raw) ? raw : {};
  const createdAt = normalizeTimestamp(src.createdAt, now);
  const rawUpdatedAt = normalizeTimestamp(src.updatedAt, createdAt);
  const updatedAt = Math.max(createdAt, rawUpdatedAt);
  const replacedBy = normalizeNullableString(src.replacedBy);
  const fallbackStatus = replacedBy !== null ? FACT_STATUSES.OUTDATED : FACT_STATUSES.ACTIVE;

  return {
    id: normalizeString(src.id, '') || createId('fact'),
    key: normalizeString(src.key, ''),
    value: normalizeFlexibleString(src.value, ''),
    status: /** @type {FactStatus} */ (normalizeEnum(src.status, VALID_FACT_STATUSES, fallbackStatus)),
    confidence: clamp(src.confidence, FIELD_BOUNDS.confidence.min, FIELD_BOUNDS.confidence.max, 0.8),
    createdAt,
    updatedAt,
    replacedBy,
  };
}

/**
 * @param {Partial<Fact>} [overrides]
 * @param {NormalizeOptions} [options]
 * @returns {Fact}
 */
export function createFact(overrides = {}, options) {
  return normalizeFact(overrides, options);
}

/**
 * 归一化 6 维正交连续人格特质，兼容旧版字段（aloofness / irritability / caution / defensiveness）平滑迁移。
 * @param {unknown} raw
 * @returns {PersonaTraits}
 */
export function normalizeTraits(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const { min, max } = FIELD_BOUNDS.trait;

  const hasWarmth = parseNumeric(src.warmth) !== null;
  const hasLegacyAloofness = parseNumeric(src.aloofness) !== null;
  const warmth = hasWarmth
    ? clamp(src.warmth, min, max, 0.5)
    : hasLegacyAloofness
      ? clamp(roundClean(1 - clamp(src.aloofness, min, max, 0.5)), min, max, 0.5)
      : 0.5;

  const hasReactivity = parseNumeric(src.reactivity) !== null;
  const hasLegacyIrritability = parseNumeric(src.irritability) !== null;
  const reactivity = hasReactivity
    ? clamp(src.reactivity, min, max, 0.5)
    : hasLegacyIrritability
      ? clamp(src.irritability, min, max, 0.5)
      : 0.5;

  const dominance = clamp(src.dominance, min, max, 0.5);

  const hasGuard = parseNumeric(src.guard) !== null;
  const hasLegacyCaution = parseNumeric(src.caution) !== null;
  const hasLegacyDefense = parseNumeric(src.defensiveness) !== null;
  const guard = hasGuard
    ? clamp(src.guard, min, max, 0.5)
    : hasLegacyCaution
      ? clamp(src.caution, min, max, 0.5)
      : hasLegacyDefense
        ? clamp(src.defensiveness, min, max, 0.5)
        : 0.5;

  const empathy = clamp(src.empathy, min, max, 0.5);
  const expressiveness = clamp(src.expressiveness, min, max, 0.5);

  return {
    warmth,
    reactivity,
    dominance,
    guard,
    empathy,
    expressiveness,
  };
}

/**
 * @param {Partial<PersonaTraits>} [overrides]
 * @returns {PersonaTraits}
 */
export function createTraits(overrides = {}) {
  return normalizeTraits(overrides);
}

/**
 * @param {unknown} raw
 * @returns {PersonaTriggers}
 */
export function normalizeTriggers(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    landmines: normalizeStringArray(src.landmines),
    soothers: normalizeStringArray(src.soothers),
  };
}

/**
 * @param {Partial<PersonaTriggers>} [overrides]
 * @returns {PersonaTriggers}
 */
export function createTriggers(overrides = {}) {
  return normalizeTriggers(overrides);
}

/**
 * 归一化角色静态人设锚点（价值观、语言风格底色、作息时间表）。
 * @param {unknown} raw
 * @returns {SelfProfileAnchors}
 */
export function normalizeSelfProfile(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const rawSched = isPlainObject(src.sleepSchedule) ? src.sleepSchedule : {};
  return {
    coreValues: normalizeStringArray(src.coreValues),
    speechStyle: normalizeString(src.speechStyle, ''),
    sleepSchedule: {
      lateNightStartHour: clampInt(
        rawSched.lateNightStartHour,
        FIELD_BOUNDS.hour.min,
        FIELD_BOUNDS.hour.max,
        DEFAULT_SLEEP_SCHEDULE.lateNightStartHour,
      ),
      lateNightEndHour: clampInt(
        rawSched.lateNightEndHour,
        FIELD_BOUNDS.hour.min,
        FIELD_BOUNDS.hour.max,
        DEFAULT_SLEEP_SCHEDULE.lateNightEndHour,
      ),
    },
  };
}

/**
 * 归一化二阶心智镜像自我认知。
 * @param {unknown} raw
 * @returns {MirrorCognition}
 */
export function normalizeMirrorCognition(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    perceivedSelfByUser: normalizeString(src.perceivedSelfByUser, ''),
    observedUserAdaptations: normalizeStringArray(src.observedUserAdaptations),
  };
}

function normalizeApproachIntent(src) {
  const { min, max } = FIELD_BOUNDS.approachIntent;
  if (parseNumeric(src.approachIntent) !== null) {
    return clamp(src.approachIntent, min, max, 0);
  }
  if (typeof src.goalTowardUser === 'string') {
    const legacyKey = src.goalTowardUser.trim();
    if (Object.prototype.hasOwnProperty.call(LEGACY_GOAL_TO_INTENT, legacyKey)) {
      return clamp(LEGACY_GOAL_TO_INTENT[legacyKey], min, max, 0);
    }
  }
  return 0;
}

/**
 * 归一化人格模型（user_model 与扩展后的 self_model）。
 * @param {unknown} raw
 * @param {NormalizeOptions & { isSelf?: boolean }} [options]
 * @returns {PersonaModel | SelfPersonaModel}
 */
export function normalizePersonaModel(raw, options = {}) {
  const now = resolveNow(options);
  const isSelf = Boolean(isPlainObject(options) && options.isSelf);
  const src = isPlainObject(raw) ? raw : {};

  /** @type {Set<string>} */
  const usedFactIds = new Set();
  /** @type {Fact[]} */
  const facts = [];
  if (Array.isArray(src.facts)) {
    for (const item of src.facts) {
      if (!isPlainObject(item)) {
        continue;
      }
      const normalized = normalizeFact(item, { now });
      normalized.id = ensureUniqueId(normalized.id, usedFactIds, 'fact');
      facts.push(normalized);
    }
  }

  const traits = normalizeTraits(src.traits);
  const nestedCustomTraits =
    isPlainObject(src.traits) && Array.isArray(src.traits.customTraits)
      ? src.traits.customTraits
      : [];
  const topCustomTraits = Array.isArray(src.customTraits) ? src.customTraits : [];
  const customTraits = normalizeStringArray([...topCustomTraits, ...nestedCustomTraits]);
  const triggers = normalizeTriggers(src.triggers);

  if (isSelf) {
    return {
      facts,
      traits,
      customTraits,
      triggers,
      selfAwareness: normalizeString(src.selfAwareness, ''),
      approachIntent: normalizeApproachIntent(src),
      profile: normalizeSelfProfile(src.profile),
      mirrorCognition: normalizeMirrorCognition(src.mirrorCognition),
    };
  }

  return {
    facts,
    traits,
    customTraits,
    triggers,
  };
}

/**
 * @param {Partial<PersonaModel>} [overrides]
 * @param {NormalizeOptions} [options]
 * @returns {PersonaModel}
 */
export function createPersonaModel(overrides = {}, options) {
  return /** @type {PersonaModel} */ (
    normalizePersonaModel(overrides, { ...options, isSelf: false })
  );
}

/**
 * @param {Partial<SelfPersonaModel>} [overrides]
 * @param {NormalizeOptions} [options]
 * @returns {SelfPersonaModel}
 */
export function createSelfModel(overrides = {}, options) {
  return /** @type {SelfPersonaModel} */ (
    normalizePersonaModel(overrides, { ...options, isSelf: true })
  );
}

/* ============================================================================
 * 2. 对话感知信号与多轮 EMA 统计（DialogueSignals / SignalStats）
 * ============================================================================ */

/**
 * 归一化抽象对话感知信号。
 * @param {unknown} raw
 * @returns {DialogueSignals}
 */
export function normalizeSignals(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const { min, max } = FIELD_BOUNDS.signal;
  return {
    userWarmth: clamp(src.userWarmth, min, max, DEFAULT_SIGNALS.userWarmth),
    userCaution: clamp(src.userCaution, min, max, DEFAULT_SIGNALS.userCaution),
    friction: clamp(src.friction, min, max, DEFAULT_SIGNALS.friction),
    encouragement: clamp(src.encouragement, min, max, DEFAULT_SIGNALS.encouragement),
    emotionalSupply: clamp(
      src.emotionalSupply,
      FIELD_BOUNDS.emotionalSupply.min,
      FIELD_BOUNDS.emotionalSupply.max,
      DEFAULT_SIGNALS.emotionalSupply,
    ),
  };
}

/**
 * @param {Partial<DialogueSignals>} [overrides]
 * @returns {DialogueSignals}
 */
export function createSignals(overrides = {}) {
  return normalizeSignals(overrides);
}

/**
 * 归一化多轮滑动平均信号统计（EMA）。
 * @param {unknown} raw
 * @returns {SignalStats}
 */
export function normalizeSignalStats(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const { min, max } = FIELD_BOUNDS.signal;
  return {
    sampleCount: normalizeNonNegativeInt(src.sampleCount, 0),
    emaWarmth: clamp(src.emaWarmth, min, max, DEFAULT_SIGNALS.userWarmth),
    emaCaution: clamp(src.emaCaution, min, max, DEFAULT_SIGNALS.userCaution),
    emaFriction: clamp(src.emaFriction, min, max, DEFAULT_SIGNALS.friction),
    emaEncouragement: clamp(src.emaEncouragement, min, max, DEFAULT_SIGNALS.encouragement),
    emaSupply: clamp(
      src.emaSupply,
      FIELD_BOUNDS.emotionalSupply.min,
      FIELD_BOUNDS.emotionalSupply.max,
      DEFAULT_SIGNALS.emotionalSupply,
    ),
  };
}

/* ============================================================================
 * 3. 情景记忆 / 图谱边 / 关系 / 情绪 / 压抑记忆
 * ============================================================================ */

/**
 * @param {unknown} raw
 * @returns {EmotionTag}
 */
export function normalizeEmotionTag(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    valence: clamp(src.valence, FIELD_BOUNDS.valence.min, FIELD_BOUNDS.valence.max, 0),
    arousal: clamp(src.arousal, FIELD_BOUNDS.arousal.min, FIELD_BOUNDS.arousal.max, 0.3),
  };
}

/**
 * @param {Partial<EmotionTag>} [overrides]
 * @returns {EmotionTag}
 */
export function createEmotionTag(overrides = {}) {
  return normalizeEmotionTag(overrides);
}

/**
 * @param {unknown} raw
 * @param {NormalizeOptions} [options]
 * @returns {EpisodicMemory}
 */
export function normalizeEpisodicMemory(raw, options) {
  const now = resolveNow(options);
  const src = isPlainObject(raw) ? raw : {};
  const createdAt = normalizeTimestamp(src.createdAt, now);
  const rawLastRecalledAt = normalizeTimestamp(src.lastRecalledAt, createdAt);
  const lastRecalledAt = Math.max(createdAt, rawLastRecalledAt);

  return {
    id: normalizeString(src.id, '') || createId('mem'),
    summary: normalizeString(src.summary, ''),
    fuzzySummary: normalizeString(src.fuzzySummary, ''),
    keywords: normalizeStringArray(src.keywords),
    embedding: normalizeEmbedding(src.embedding),
    emotionTag: normalizeEmotionTag(src.emotionTag),
    importance: clamp(src.importance, FIELD_BOUNDS.importance.min, FIELD_BOUNDS.importance.max, 0.5),
    strength: clamp(src.strength, FIELD_BOUNDS.strength.min, FIELD_BOUNDS.strength.max, 1.0),
    recallCount: normalizeNonNegativeInt(src.recallCount, 0),
    createdAt,
    lastRecalledAt,
    isFuzzed: normalizeBoolean(src.isFuzzed, false),
  };
}

/**
 * @param {Partial<EpisodicMemory>} [overrides]
 * @param {NormalizeOptions} [options]
 * @returns {EpisodicMemory}
 */
export function createEpisodicMemory(overrides = {}, options) {
  return normalizeEpisodicMemory(overrides, options);
}

/**
 * @param {unknown} raw
 * @param {NormalizeOptions} [options]
 * @returns {GraphEdge}
 */
export function normalizeGraphEdge(raw, options) {
  const now = resolveNow(options);
  const src = isPlainObject(raw) ? raw : {};
  const createdAt = normalizeTimestamp(src.createdAt, now);
  const rawUpdatedAt = normalizeTimestamp(src.updatedAt, createdAt);
  const updatedAt = Math.max(createdAt, rawUpdatedAt);

  return {
    id: normalizeString(src.id, '') || createId('edge'),
    source: normalizeString(src.source, ''),
    relation: normalizeString(src.relation, ''),
    target: normalizeString(src.target, ''),
    status: /** @type {EdgeStatus} */ (normalizeEnum(src.status, VALID_EDGE_STATUSES, EDGE_STATUSES.ACTIVE)),
    weight: clamp(src.weight, FIELD_BOUNDS.weight.min, FIELD_BOUNDS.weight.max, 0.5),
    memoryId: normalizeNullableString(src.memoryId),
    createdAt,
    updatedAt,
  };
}

/**
 * @param {Partial<GraphEdge>} [overrides]
 * @param {NormalizeOptions} [options]
 * @returns {GraphEdge}
 */
export function createGraphEdge(overrides = {}, options) {
  return normalizeGraphEdge(overrides, options);
}

/**
 * @param {unknown} raw
 * @returns {RelationshipState}
 */
export function normalizeRelationship(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    stage: /** @type {RelationshipStage} */ (
      normalizeEnum(src.stage, VALID_RELATIONSHIP_STAGES, RELATIONSHIP_STAGES.STRANGER)
    ),
    intimacy: clamp(src.intimacy, FIELD_BOUNDS.intimacy.min, FIELD_BOUNDS.intimacy.max, 0),
    interactionRules: normalizeStringArray(src.interactionRules),
  };
}

/**
 * @param {Partial<RelationshipState>} [overrides]
 * @returns {RelationshipState}
 */
export function createRelationship(overrides = {}) {
  return normalizeRelationship(overrides);
}

/**
 * 归一化多维动态情绪状态（含独立 anger 怒气与 energy 精力通道）。
 * @param {unknown} raw
 * @param {NormalizeOptions} [options]
 * @returns {MoodState}
 */
export function normalizeMood(raw, options) {
  const now = resolveNow(options);
  const src = isPlainObject(raw) ? raw : {};

  return {
    valence: clamp(src.valence, FIELD_BOUNDS.valence.min, FIELD_BOUNDS.valence.max, 0),
    arousal: clamp(src.arousal, FIELD_BOUNDS.arousal.min, FIELD_BOUNDS.arousal.max, 0.3),
    vulnerability: clamp(
      src.vulnerability,
      FIELD_BOUNDS.vulnerability.min,
      FIELD_BOUNDS.vulnerability.max,
      DEFAULT_VULNERABILITY_BASELINE,
    ),
    anger: clamp(src.anger, FIELD_BOUNDS.anger.min, FIELD_BOUNDS.anger.max, 0),
    energy: clamp(
      src.energy,
      FIELD_BOUNDS.energy.min,
      FIELD_BOUNDS.energy.max,
      DEFAULT_ENERGY_BASELINE,
    ),
    baselineValence: clamp(
      src.baselineValence,
      FIELD_BOUNDS.valence.min,
      FIELD_BOUNDS.valence.max,
      0,
    ),
    baselineArousal: clamp(
      src.baselineArousal,
      FIELD_BOUNDS.arousal.min,
      FIELD_BOUNDS.arousal.max,
      0.3,
    ),
    baselineAnger: clamp(src.baselineAnger, FIELD_BOUNDS.anger.min, FIELD_BOUNDS.anger.max, 0),
    lastUpdatedAt: normalizeTimestamp(src.lastUpdatedAt, now),
    lastInhibitionThreshold: clamp(
      src.lastInhibitionThreshold,
      FIELD_BOUNDS.inhibition.min,
      FIELD_BOUNDS.inhibition.max,
      0.7,
    ),
  };
}

/**
 * @param {Partial<MoodState>} [overrides]
 * @param {NormalizeOptions} [options]
 * @returns {MoodState}
 */
export function createMood(overrides = {}, options) {
  return normalizeMood(overrides, options);
}

/**
 * @param {unknown} raw
 * @param {NormalizeOptions} [options]
 * @returns {SuppressedMemory}
 */
export function normalizeSuppressedMemory(raw, options) {
  const now = resolveNow(options);
  const src = isPlainObject(raw) ? raw : {};
  const createdAt = normalizeTimestamp(src.createdAt, now);
  const parsedExpressedAt = normalizeNullableTimestamp(src.expressedAt);
  const expressedAt = parsedExpressedAt !== null ? Math.max(createdAt, parsedExpressedAt) : null;

  return {
    id: normalizeString(src.id, '') || createId('sup'),
    content: normalizeString(src.content, ''),
    minIntimacy: clamp(src.minIntimacy, FIELD_BOUNDS.intimacy.min, FIELD_BOUNDS.intimacy.max, 0.6),
    requiredLowInhibition: clamp(
      src.requiredLowInhibition,
      FIELD_BOUNDS.inhibition.min,
      FIELD_BOUNDS.inhibition.max,
      0.4,
    ),
    status: /** @type {SuppressedMemoryStatus} */ (
      normalizeEnum(src.status, VALID_SUPPRESSED_STATUSES, SUPPRESSED_STATUSES.SUPPRESSED)
    ),
    createdAt,
    expressedAt,
  };
}

/**
 * @param {Partial<SuppressedMemory>} [overrides]
 * @param {NormalizeOptions} [options]
 * @returns {SuppressedMemory}
 */
export function createSuppressedMemory(overrides = {}, options) {
  return normalizeSuppressedMemory(overrides, options);
}

/* ============================================================================
 * 4. 顶层状态校验与迁移（createDefaultState / normalizeState）
 * ============================================================================ */

function normalizeMeta(raw, now) {
  const src = isPlainObject(raw) ? raw : {};
  const createdAt = normalizeTimestamp(src.createdAt, now);
  const rawUpdatedAt = normalizeTimestamp(src.updatedAt, createdAt);
  const updatedAt = Math.max(createdAt, rawUpdatedAt);
  const rawConsolidatedAt = normalizeNullableTimestamp(src.lastConsolidatedAt);
  const lastConsolidatedAt =
    rawConsolidatedAt !== null ? Math.max(createdAt, rawConsolidatedAt) : null;
  const rawBootstrappedAt = normalizeNullableTimestamp(src.bootstrappedAt);
  const bootstrappedAt =
    rawBootstrappedAt !== null ? Math.max(createdAt, rawBootstrappedAt) : null;
  const bootstrapSource = normalizeString(src.bootstrapSource, '');

  return {
    createdAt,
    updatedAt,
    lastConsolidatedAt,
    bootstrappedAt,
    bootstrapSource,
    turnCount: normalizeNonNegativeInt(src.turnCount, 0),
  };
}

/**
 * 校验、修复并迁移任意外部输入为合法完整的 v3 HumanMindState。
 * @param {unknown} raw
 * @param {NormalizeOptions} [options]
 * @returns {HumanMindState}
 */
export function normalizeState(raw, options = {}) {
  const now = resolveNow(options);
  const src = isPlainObject(raw) ? raw : {};
  const defaultCharacterId = isPlainObject(options) ? normalizeString(options.characterId, '') : '';
  const defaultChatId = isPlainObject(options) ? normalizeString(options.chatId, '') : '';

  const rawSelfModel = src.self_model !== undefined ? src.self_model : src.selfModel;
  const rawUserModel = src.user_model !== undefined ? src.user_model : src.userModel;
  const rawEpisodic =
    src.episodic_memories !== undefined ? src.episodic_memories : src.episodicMemories;
  const rawEdges = src.graph_edges !== undefined ? src.graph_edges : src.graphEdges;
  const rawSuppressed =
    src.suppressed_memories !== undefined ? src.suppressed_memories : src.suppressedMemories;
  const rawSignals = src.lastSignals !== undefined ? src.lastSignals : src.last_signals;
  const rawSignalStats = src.signalStats !== undefined ? src.signalStats : src.signal_stats;

  const selfModel = /** @type {SelfPersonaModel} */ (
    normalizePersonaModel(rawSelfModel, { now, isSelf: true })
  );
  const userModel = /** @type {PersonaModel} */ (
    normalizePersonaModel(rawUserModel, { now, isSelf: false })
  );

  /** @type {Set<string>} */
  const usedMemoryIds = new Set();
  /** @type {EpisodicMemory[]} */
  const episodicMemories = [];
  if (Array.isArray(rawEpisodic)) {
    for (const item of rawEpisodic) {
      if (!isPlainObject(item)) continue;
      const normalized = normalizeEpisodicMemory(item, { now });
      normalized.id = ensureUniqueId(normalized.id, usedMemoryIds, 'mem');
      episodicMemories.push(normalized);
    }
  }

  /** @type {Set<string>} */
  const usedEdgeIds = new Set();
  /** @type {GraphEdge[]} */
  const graphEdges = [];
  if (Array.isArray(rawEdges)) {
    for (const item of rawEdges) {
      if (!isPlainObject(item)) continue;
      const normalized = normalizeGraphEdge(item, { now });
      normalized.id = ensureUniqueId(normalized.id, usedEdgeIds, 'edge');
      graphEdges.push(normalized);
    }
  }

  /** @type {Set<string>} */
  const usedSuppressedIds = new Set();
  /** @type {SuppressedMemory[]} */
  const suppressedMemories = [];
  if (Array.isArray(rawSuppressed)) {
    for (const item of rawSuppressed) {
      if (!isPlainObject(item)) continue;
      const normalized = normalizeSuppressedMemory(item, { now });
      normalized.id = ensureUniqueId(normalized.id, usedSuppressedIds, 'sup');
      suppressedMemories.push(normalized);
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    characterId: normalizeString(src.characterId, defaultCharacterId),
    chatId: normalizeString(src.chatId, defaultChatId),
    self_model: selfModel,
    user_model: userModel,
    episodic_memories: episodicMemories,
    graph_edges: graphEdges,
    relationship: normalizeRelationship(src.relationship),
    mood: normalizeMood(src.mood, { now }),
    suppressed_memories: suppressedMemories,
    lastSignals: normalizeSignals(rawSignals),
    signalStats: normalizeSignalStats(rawSignalStats),
    meta: normalizeMeta(src.meta, now),
  };
}

/**
 * @param {NormalizeOptions} [options]
 * @returns {HumanMindState}
 */
export function createDefaultState(options = {}) {
  return normalizeState({}, options);
}

/* ============================================================================
 * 5. 多渠道 API 配置、全局默认后台与 5 槽位路由
 * ============================================================================ */

/**
 * @param {unknown} raw
 * @returns {ApiProvider}
 */
export function normalizeProvider(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    id: normalizeString(src.id, '') || createId('prov'),
    name: normalizeString(src.name, ''),
    baseUrl: normalizeBaseUrl(src.baseUrl),
    apiKey: normalizeString(src.apiKey, ''),
    extraHeaders: normalizeExtraHeaders(src.extraHeaders),
  };
}

/**
 * @param {Partial<ApiProvider>} [overrides]
 * @returns {ApiProvider}
 */
export function createProvider(overrides = {}) {
  return normalizeProvider(overrides);
}

/**
 * 归一化全局默认后台文本 API 配置。
 * @param {unknown} raw
 * @returns {DefaultTextBackendConfig}
 */
function normalizeDefaultTextBackend(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    providerId: normalizeString(src.providerId, ''),
    model: normalizeString(src.model, ''),
  };
}

/**
 * @param {RoutingSlotName} slotName
 * @param {unknown} raw
 * @returns {RoutingSlotConfig | DeepConsolidatorSlotConfig}
 */
export function normalizeRoutingSlot(slotName, raw) {
  const src = isPlainObject(raw) ? raw : {};
  const defaultTimeout =
    DEFAULT_SLOT_TIMEOUTS[slotName] !== undefined ? DEFAULT_SLOT_TIMEOUTS[slotName] : 20000;

  /** @type {RoutingSlotConfig} */
  const base = {
    enabled: normalizeBoolean(src.enabled, false),
    providerId: normalizeString(src.providerId, ''),
    model: normalizeString(src.model, ''),
    timeoutMs: clampInt(
      src.timeoutMs,
      FIELD_BOUNDS.timeoutMs.min,
      FIELD_BOUNDS.timeoutMs.max,
      defaultTimeout,
    ),
  };

  if (slotName === ROUTING_SLOTS.DEEP_CONSOLIDATOR) {
    return {
      ...base,
      reuseFastExtractor: normalizeBoolean(src.reuseFastExtractor, true),
    };
  }

  return base;
}

/**
 * @param {RoutingSlotName} slotName
 * @param {Partial<DeepConsolidatorSlotConfig>} [overrides]
 * @returns {RoutingSlotConfig | DeepConsolidatorSlotConfig}
 */
export function createRoutingSlot(slotName, overrides = {}) {
  return normalizeRoutingSlot(slotName, overrides);
}

function normalizeBehavior(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    enabled: normalizeBoolean(src.enabled, true),
    maxPromptChars: clampInt(
      src.maxPromptChars,
      FIELD_BOUNDS.maxPromptChars.min,
      FIELD_BOUNDS.maxPromptChars.max,
      2400,
    ),
    idleConsolidationMinutes: clampInt(
      src.idleConsolidationMinutes,
      FIELD_BOUNDS.idleConsolidationMinutes.min,
      FIELD_BOUNDS.idleConsolidationMinutes.max,
      30,
    ),
    enableTimeOverride: normalizeBoolean(src.enableTimeOverride, false),
    simulatedTimeMs: normalizeNullableTimestamp(src.simulatedTimeMs),
    autoExtractOnMessage: normalizeBoolean(src.autoExtractOnMessage, true),
    autoConsolidateOnIdle: normalizeBoolean(src.autoConsolidateOnIdle, true),
    autoBootstrapFromWorldInfo: normalizeBoolean(src.autoBootstrapFromWorldInfo, true),
    showFloatingButton: normalizeBoolean(src.showFloatingButton, true),
    maxRetrievedMemories: clampInt(
      src.maxRetrievedMemories,
      FIELD_BOUNDS.maxRetrievedMemories.min,
      FIELD_BOUNDS.maxRetrievedMemories.max,
      6,
    ),
    debugLogging: normalizeBoolean(src.debugLogging, false),
  };
}

/**
 * 校验、修复并迁移多渠道 API 与行为配置。
 * @param {unknown} raw
 * @returns {HumanMindSettings}
 */
export function normalizeSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};

  /** @type {Set<string>} */
  const usedProviderIds = new Set();
  /** @type {ApiProvider[]} */
  const providers = [];
  if (Array.isArray(src.providers)) {
    for (const item of src.providers) {
      if (!isPlainObject(item)) continue;
      const normalized = normalizeProvider(item);
      normalized.id = ensureUniqueId(normalized.id, usedProviderIds, 'prov');
      providers.push(normalized);
    }
  }

  const rawRouting = isPlainObject(src.routing) ? src.routing : {};
  /** @type {ApiRoutingConfig} */
  const routing = {
    quickEvaluator: /** @type {RoutingSlotConfig} */ (
      normalizeRoutingSlot(ROUTING_SLOTS.QUICK_EVALUATOR, rawRouting.quickEvaluator)
    ),
    embedding: /** @type {RoutingSlotConfig} */ (
      normalizeRoutingSlot(ROUTING_SLOTS.EMBEDDING, rawRouting.embedding)
    ),
    reranker: /** @type {RoutingSlotConfig} */ (
      normalizeRoutingSlot(ROUTING_SLOTS.RERANKER, rawRouting.reranker)
    ),
    fastExtractor: /** @type {RoutingSlotConfig} */ (
      normalizeRoutingSlot(ROUTING_SLOTS.FAST_EXTRACTOR, rawRouting.fastExtractor)
    ),
    deepConsolidator: /** @type {DeepConsolidatorSlotConfig} */ (
      normalizeRoutingSlot(ROUTING_SLOTS.DEEP_CONSOLIDATOR, rawRouting.deepConsolidator)
    ),
  };

  return {
    schemaVersion: SCHEMA_VERSION,
    providers,
    defaultTextBackend: normalizeDefaultTextBackend(src.defaultTextBackend),
    routing,
    behavior: normalizeBehavior(src.behavior),
  };
}

/**
 * @param {Partial<HumanMindSettings>} [overrides]
 * @returns {HumanMindSettings}
 */
export function createDefaultSettings(overrides = {}) {
  return normalizeSettings(overrides);
}
