/**
 * @fileoverview HumanMind 生物遗忘曲线与记忆提取强化引擎。
 *
 * 职责：
 * 1. 基于艾宾浩斯指数衰减、杏仁核情绪唤醒强化、提取次数拉长与重要度兜底的当前记忆强度计算（computeMemoryStrength）
 * 2. 记忆自然召回后的提取强化（reinforceMemory）
 * 3. 待后台模糊化压缩旧记忆的筛选（findMemoriesNeedingFuzz）
 *
 * 硬性红线：零 DOM / 零宿主全局依赖，纯原生 ES6 Module，零占位符，绝不修改入参。
 */

import { clamp, normalizeEpisodicMemory } from './schema.js';

/**
 * 生物记忆强度合法裁剪区间 [0.02, 1.0]。
 * @readonly
 */
export const STRENGTH_BOUNDS = Object.freeze({
  min: 0.02,
  max: 1.0,
});

/**
 * 默认进入模糊化候选的记忆强度阈值。
 * @type {number}
 */
export const DEFAULT_FUZZ_THRESHOLD = 0.35;

/**
 * 基础记忆衰减特征半衰期（天）。
 * @type {number}
 */
export const BASE_HALF_LIFE_DAYS = 5.0;

const MS_PER_DAY = 86400000;

/**
 * @typedef {import('./schema.js').EpisodicMemory} EpisodicMemory
 */

/**
 * 保留 6 位有效小数精度，消除微小浮点误差。
 * @param {number} value
 * @returns {number}
 */
function cleanFloat(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 判断输入是否为普通键值对象。
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 安全解析当前时间戳（ms），支持毫秒数、Date 与 ISO 字符串。
 * @param {unknown} now
 * @param {number} fallbackMs
 * @returns {number}
 */
function resolveNowMs(now, fallbackMs) {
  if (now instanceof Date && Number.isFinite(now.getTime()) && now.getTime() >= 0) {
    return Math.floor(now.getTime());
  }
  if (typeof now === 'number' && Number.isFinite(now) && now >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(now));
  }
  if (typeof now === 'string' && now.trim().length > 0) {
    const parsed = Date.parse(now.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return fallbackMs;
}

/**
 * 计算单条记忆的有效衰减半衰期（天）。
 * - 杏仁核情绪唤醒（`emotionTag.arousal`）按指数显著拉长半衰期
 * - 情绪极性显著度（`|emotionTag.valence|`）提供温和记忆巩固加成
 * - 历史唤醒次数（`recallCount`）按对数非线性拉长半衰期（间隔重复效应）
 * - 重要度（`importance`）连续调节记忆保持时长
 *
 * @param {unknown} memory - 情景记忆对象
 * @returns {number} 有效半衰期（天，严格 > 0）
 */
export function computeEffectiveHalfLifeDays(memory) {
  const safeMem = normalizeEpisodicMemory(memory);
  const arousal = safeMem.emotionTag.arousal;
  const absValence = Math.abs(safeMem.emotionTag.valence);
  const recallCount = safeMem.recallCount;
  const importance = safeMem.importance;

  const arousalMultiplier = Math.exp(2.05 * arousal);
  const valenceSalience = 1 + 0.35 * absValence;
  const recallMultiplier = 1 + 0.85 * Math.log1p(recallCount);
  const importanceMultiplier = 0.7 + 0.75 * importance;

  const halfLifeDays =
    BASE_HALF_LIFE_DAYS *
    arousalMultiplier *
    valenceSalience *
    recallMultiplier *
    importanceMultiplier;

  return cleanFloat(Math.max(0.5, halfLifeDays));
}

/**
 * 计算情景记忆在给定时刻 `now` 的当前生物记忆强度，严格裁剪于 [0.02, 1.0]。
 * 采用艾宾浩斯指数衰减模型 `strength = base * exp(-t / halfLifeDays)`，
 * 结合重要度柔性地基防止极端关键事件彻底归零。
 *
 * @param {unknown} memory - 情景记忆对象
 * @param {Date | number | string} [now] - 评估时刻（默认当前时间）
 * @returns {number} 当前记忆强度 [0.02, 1.0]
 */
export function computeMemoryStrength(memory, now) {
  const fallbackNow = Date.now();
  const nowMs = resolveNowMs(now, fallbackNow);
  const safeMem = normalizeEpisodicMemory(memory, { now: nowMs });

  const referenceMs =
    safeMem.lastRecalledAt >= safeMem.createdAt
      ? safeMem.lastRecalledAt
      : safeMem.createdAt;
  const elapsedDays = Math.max(0, (nowMs - referenceMs) / MS_PER_DAY);

  const halfLifeDays = computeEffectiveHalfLifeDays(safeMem);
  const baseStrength = clamp(
    safeMem.strength,
    STRENGTH_BOUNDS.min,
    STRENGTH_BOUNDS.max,
    1.0,
  );
  const decayed = baseStrength * Math.exp(-elapsedDays / halfLifeDays);

  // 重要度兜底地基（上限 0.16，严格低于 0.35 模糊阈值，既不令低唤醒记忆免于模糊化，又保留重要事件痕迹）
  const importanceFloor =
    STRENGTH_BOUNDS.min + 0.14 * safeMem.importance * safeMem.importance;
  const combined = Math.max(importanceFloor, decayed);

  return cleanFloat(
    clamp(combined, STRENGTH_BOUNDS.min, STRENGTH_BOUNDS.max, STRENGTH_BOUNDS.min),
  );
}

/**
 * 记忆被高置信度自然召回时执行提取强化（纯函数，不修改原记忆对象）。
 * 递增 `recallCount`、更新 `lastRecalledAt` 并基于当前衰减后强度平滑回拉 `strength`。
 *
 * @param {unknown} memory - 被召回的情景记忆
 * @param {Date | number | string} [now] - 召回时刻（默认当前时间）
 * @returns {EpisodicMemory} 强化后的新情景记忆对象
 */
export function reinforceMemory(memory, now) {
  const fallbackNow = Date.now();
  const nowMs = resolveNowMs(now, fallbackNow);
  const safeMem = normalizeEpisodicMemory(memory, { now: nowMs });

  const currentStrength = computeMemoryStrength(safeMem, nowMs);
  const boostedStrength = clamp(
    currentStrength + (1 - currentStrength) * 0.55 + 0.12,
    STRENGTH_BOUNDS.min,
    STRENGTH_BOUNDS.max,
    1.0,
  );

  return {
    ...safeMem,
    recallCount: safeMem.recallCount + 1,
    lastRecalledAt: Math.max(safeMem.createdAt, nowMs),
    strength: cleanFloat(boostedStrength),
  };
}

/**
 * 筛选需要进入后台模糊压缩的旧情景记忆（`currentStrength < fuzzThreshold` 且 `!isFuzzed`）。
 * 返回按当前强度升序排列的记忆副本（最模糊/最先需要压缩的排在最前），绝不修改原数组与元素。
 *
 * @param {unknown} memories - 情景记忆数组
 * @param {Date | number | string} [now] - 评估时刻（默认当前时间）
 * @param {number} [fuzzThreshold=0.35] - 模糊化触发阈值（裁剪至 [0.02, 1.0]）
 * @returns {EpisodicMemory[]}
 */
export function findMemoriesNeedingFuzz(
  memories,
  now,
  fuzzThreshold = DEFAULT_FUZZ_THRESHOLD,
) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return [];
  }

  const fallbackNow = Date.now();
  const nowMs = resolveNowMs(now, fallbackNow);
  const threshold = clamp(
    fuzzThreshold,
    STRENGTH_BOUNDS.min,
    STRENGTH_BOUNDS.max,
    DEFAULT_FUZZ_THRESHOLD,
  );

  /** @type {EpisodicMemory[]} */
  const candidates = [];
  for (const item of memories) {
    if (!isRecord(item)) {
      continue;
    }
    const safeMem = normalizeEpisodicMemory(item, { now: nowMs });
    if (safeMem.isFuzzed) {
      continue;
    }
    const currentStrength = computeMemoryStrength(safeMem, nowMs);
    if (currentStrength < threshold) {
      candidates.push({
        ...safeMem,
        strength: currentStrength,
      });
    }
  }

  candidates.sort((a, b) => a.strength - b.strength || a.createdAt - b.createdAt);
  return candidates;
}
