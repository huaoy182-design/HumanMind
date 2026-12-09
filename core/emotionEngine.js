/**
 * @fileoverview HumanMind v0.3.0 动态情绪状态机与情境抑制门控引擎。
 *
 * 完整认知动力学：
 * 1. 多维情绪状态：valence (-1~1)、arousal (0~1)、vulnerability (0~1)、anger (0~1)、energy (0~1)
 * 2. 时间指数稳态衰减（applyTimeDecay）：含受 reactivity（反刍拉长）与 empathy（心软加速）调制的怒气消退半衰期
 * 3. 情绪阻尼更新（updateMood）：连续联动 reactivity 与 empathy，杜绝情绪秒变跳变
 * 4. 情境抑制阈值（calculateInhibitionThreshold）：融合基础防线、角色自定义作息昼夜折扣、
 *    脆弱度、高唤醒、高怒气突破前额叶控制以及低精力疲惫修正
 * 5. 生成前即时情绪映射（derivePreGenMoodDelta）：使踩雷、示弱道歉与深夜安慰在当轮即时生效
 * 6. 隐性压抑记忆双门控与次日反差余波（evaluateSuppressedMemories）
 *
 * 硬性红线：零 DOM / 零宿主全局依赖，纯原生 ESM，绝不修改入参。
 */

import {
  DEFAULT_ENERGY_BASELINE,
  DEFAULT_SLEEP_SCHEDULE,
  DEFAULT_VULNERABILITY_BASELINE,
  FIELD_BOUNDS,
  SUPPRESSED_STATUSES,
  clamp,
  normalizeMood,
  normalizePersonaModel,
  normalizeSignals,
  normalizeState,
} from './schema.js';

export const VULNERABILITY_BASELINE = DEFAULT_VULNERABILITY_BASELINE;
export const ENERGY_BASELINE = DEFAULT_ENERGY_BASELINE;

/**
 * 表达抑制阈值合法范围 [0.05, 0.98]（越高越克制）。
 * @readonly
 */
export const INHIBITION_BOUNDS = Object.freeze({
  min: 0.05,
  max: 0.98,
});

/**
 * 默认情绪阻尼系数 alpha（严格位于 [0.35, 0.5] 平滑区间）。
 * @type {number}
 */
export const DEFAULT_DAMPING_ALPHA = 0.42;

/**
 * 基础指数回归特征时间常数（小时）。
 * @readonly
 */
export const DECAY_TAU_HOURS = Object.freeze({
  valence: 6,
  arousal: 3,
  vulnerability: 5,
  anger: 4,
  energy: 4,
});

const MS_PER_HOUR = 3600000;
const AFTERMATH_MIN_HOURS = 4;
const AFTERMATH_MAX_HOURS = 36;
const AFTERMATH_MIN_INHIBITION = 0.6;

/**
 * @typedef {import('./schema.js').MoodState} MoodState
 * @typedef {import('./schema.js').HumanMindState} HumanMindState
 * @typedef {import('./schema.js').SuppressedMemory} SuppressedMemory
 * @typedef {import('./schema.js').SleepSchedule} SleepSchedule
 *
 * @typedef {Object} MoodDeltaInput
 * @property {number} [valenceDelta=0]
 * @property {number} [arousalDelta=0]
 * @property {number} [vulnerabilityDelta=0]
 * @property {number} [angerDelta=0]
 * @property {number} [energyDelta=0]
 * @property {boolean} [isEncouragedInLowMood=false]
 * @property {boolean} [isOffended=false]
 * @property {boolean} [isApologyOrWeakness=false]
 *
 * @typedef {Object} TimeDecayOptions
 * @property {number} [reactivity=0.5] - 易怒度越高，怒气反刍越强、消气越慢
 * @property {number} [empathy=0.5] - 共情/心软度越高，消气越快
 *
 * @typedef {Object} UpdateMoodOptions
 * @property {number} [alpha=0.42]
 * @property {Date | number | string} [currentDate]
 * @property {number} [now]
 * @property {number} [elapsedHours]
 * @property {boolean} [applyTimeDecay=false]
 *
 * @typedef {Object} InhibitionBreakdown
 * @property {number} baseDefense
 * @property {number} circadianDiscount
 * @property {number} vulnerabilityDiscount
 * @property {number} arousalDiscount
 * @property {number} angerDiscount
 * @property {number} energyDiscount
 * @property {number} hour
 * @property {boolean} isLateNight
 * @property {string} sleepWindow
 * @property {number} rawTotal
 *
 * @typedef {Object} InhibitionReport
 * @property {number} inhibitionThreshold
 * @property {InhibitionBreakdown} breakdown
 *
 * @typedef {Object} SuppressedEvaluationResult
 * @property {SuppressedMemory[]} unlocked
 * @property {SuppressedMemory[]} stillLocked
 * @property {string[]} aftermathHints
 * @property {number} inhibitionThreshold
 * @property {InhibitionBreakdown} breakdown
 */

function cleanFloat(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveDate(input, fallbackMs) {
  const safeFallbackMs =
    typeof fallbackMs === 'number' && Number.isFinite(fallbackMs) && fallbackMs >= 0
      ? Math.floor(fallbackMs)
      : Date.now();

  if (input instanceof Date) {
    return Number.isFinite(input.getTime()) ? new Date(input.getTime()) : new Date(safeFallbackMs);
  }
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
    return new Date(Math.floor(input));
  }
  if (typeof input === 'string' && input.trim().length > 0) {
    const parsed = new Date(input.trim());
    if (Number.isFinite(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date(safeFallbackMs);
}

function summarizeSnippet(text, maxLen = 24) {
  const cleaned = typeof text === 'string' ? text.trim() : '';
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLen)}…`;
}

/**
 * 判断给定小时数是否处于角色自定义作息表的深夜低防线窗口（左闭右开 `[start, end)`，自动处理跨午夜）。
 * @param {number} hour - 0..23
 * @param {Partial<SleepSchedule> | null | undefined} [sleepSchedule]
 * @returns {{ isLateNight: boolean, isTwilight: boolean, startHour: number, endHour: number }}
 */
export function isHourInLateNightWindow(hour, sleepSchedule) {
  const safeHour = ((Math.floor(clamp(hour, 0, 23, 12)) % 24) + 24) % 24;
  const sched = isRecord(sleepSchedule) ? sleepSchedule : DEFAULT_SLEEP_SCHEDULE;
  const startHour = Math.round(
    clamp(sched.lateNightStartHour, 0, 23, DEFAULT_SLEEP_SCHEDULE.lateNightStartHour),
  );
  const endHour = Math.round(
    clamp(sched.lateNightEndHour, 0, 23, DEFAULT_SLEEP_SCHEDULE.lateNightEndHour),
  );

  if (startHour === endHour) {
    return { isLateNight: false, isTwilight: false, startHour, endHour };
  }

  const isLateNight =
    startHour > endHour
      ? safeHour >= startHour || safeHour < endHour
      : safeHour >= startHour && safeHour < endHour;

  const pre1 = (startHour + 23) % 24;
  const pre2 = (startHour + 22) % 24;
  const post1 = endHour;
  const isTwilight =
    !isLateNight && (safeHour === pre1 || safeHour === pre2 || safeHour === post1);

  return { isLateNight, isTwilight, startHour, endHour };
}

/**
 * 按经过小时数对多维情绪执行指数稳态衰减（纯函数，绝不修改入参）。
 * 怒气消退半衰期受自我特质调制：高 `reactivity`（反刍）减缓消气，高 `empathy`（心软）加速消气。
 *
 * @param {unknown} mood
 * @param {unknown} elapsedHours
 * @param {TimeDecayOptions} [options={}]
 * @returns {MoodState}
 */
export function applyTimeDecay(mood, elapsedHours, options = {}) {
  const safeMood = normalizeMood(mood);
  const safeOptions = isRecord(options) ? options : {};
  const reactivity = clamp(safeOptions.reactivity, 0, 1, 0.5);
  const empathy = clamp(safeOptions.empathy, 0, 1, 0.5);

  if (elapsedHours === Infinity) {
    return {
      ...safeMood,
      valence: cleanFloat(clamp(safeMood.baselineValence, -1, 1, 0)),
      arousal: cleanFloat(clamp(safeMood.baselineArousal, 0, 1, 0.3)),
      vulnerability: VULNERABILITY_BASELINE,
      anger: cleanFloat(clamp(safeMood.baselineAnger, 0, 1, 0)),
      energy: ENERGY_BASELINE,
    };
  }

  const hours = clamp(elapsedHours, 0, Number.MAX_SAFE_INTEGER, 0);
  if (hours <= 0) {
    return { ...safeMood };
  }

  // 易怒/反刍拉长怒气消退时间，共情/心软缩短消气时间
  const angerTauHours =
    DECAY_TAU_HOURS.anger * (0.65 + 1.15 * reactivity) * (1.25 - 0.5 * empathy);

  const nextValence =
    safeMood.baselineValence +
    (safeMood.valence - safeMood.baselineValence) *
      Math.exp(-hours / DECAY_TAU_HOURS.valence);
  const nextArousal =
    safeMood.baselineArousal +
    (safeMood.arousal - safeMood.baselineArousal) *
      Math.exp(-hours / DECAY_TAU_HOURS.arousal);
  const nextVulnerability =
    VULNERABILITY_BASELINE +
    (safeMood.vulnerability - VULNERABILITY_BASELINE) *
      Math.exp(-hours / DECAY_TAU_HOURS.vulnerability);
  const nextAnger =
    safeMood.baselineAnger +
    (safeMood.anger - safeMood.baselineAnger) * Math.exp(-hours / angerTauHours);
  const nextEnergy =
    ENERGY_BASELINE +
    (safeMood.energy - ENERGY_BASELINE) * Math.exp(-hours / DECAY_TAU_HOURS.energy);

  const nextUpdatedAt = Math.min(
    Number.MAX_SAFE_INTEGER,
    safeMood.lastUpdatedAt + Math.round(hours * MS_PER_HOUR),
  );

  return {
    ...safeMood,
    valence: cleanFloat(clamp(nextValence, FIELD_BOUNDS.valence.min, FIELD_BOUNDS.valence.max, 0)),
    arousal: cleanFloat(clamp(nextArousal, FIELD_BOUNDS.arousal.min, FIELD_BOUNDS.arousal.max, 0.3)),
    vulnerability: cleanFloat(
      clamp(
        nextVulnerability,
        FIELD_BOUNDS.vulnerability.min,
        FIELD_BOUNDS.vulnerability.max,
        VULNERABILITY_BASELINE,
      ),
    ),
    anger: cleanFloat(clamp(nextAnger, FIELD_BOUNDS.anger.min, FIELD_BOUNDS.anger.max, 0)),
    energy: cleanFloat(
      clamp(nextEnergy, FIELD_BOUNDS.energy.min, FIELD_BOUNDS.energy.max, ENERGY_BASELINE),
    ),
    lastUpdatedAt: nextUpdatedAt,
  };
}

/**
 * 计算当前表达抑制阈值（[0.05, 0.98]，越高越克制）并返回完整分项构成。
 * 连续融合：
 * 1. 性格基础防线（`guard` 与 `1 - warmth`）
 * 2. 角色自定义作息昼夜折扣（默认 23:00–05:00，支持夜猫子/早睡自定义）
 * 3. 脆弱度削弱 + 高唤醒情绪上头削弱
 * 4. 怒气突破前额叶控制削弱（`anger > 0.45`）+ 低精力疲惫削弱（`energy < 0.45`）
 *
 * @param {unknown} state
 * @param {Date | number | string} [currentDate]
 * @returns {InhibitionReport}
 */
export function calculateInhibitionThreshold(state, currentDate) {
  const safeState = normalizeState(state);
  const { traits, profile } = safeState.self_model;
  const { mood } = safeState;
  const dateObj = resolveDate(currentDate, mood.lastUpdatedAt);
  const hour = dateObj.getHours();

  // 1. 性格基础防线
  const baseDefense = 0.45 + 0.3 * traits.guard + 0.2 * (1 - traits.warmth);

  // 2. 角色自定义作息昼夜折扣
  const circadian = isHourInLateNightWindow(hour, profile.sleepSchedule);
  const circadianDiscount = circadian.isLateNight ? 0.22 : circadian.isTwilight ? 0.06 : 0;

  // 3. 脆弱度与高唤醒削弱
  const vulnerabilityDiscount = 0.36 * mood.vulnerability;
  const arousalExcess = Math.max(0, mood.arousal - 0.35);
  const arousalDiscount = 0.22 * (arousalExcess / 0.65);

  // 4. 怒气突破临界点与低精力疲惫削弱
  const angerExcess = Math.max(0, mood.anger - 0.45);
  const angerDiscount = 0.28 * (angerExcess / 0.55);
  const energyDeficit = Math.max(0, 0.45 - mood.energy);
  const energyDiscount = 0.08 * (energyDeficit / 0.45);

  const rawTotal =
    baseDefense -
    circadianDiscount -
    vulnerabilityDiscount -
    arousalDiscount -
    angerDiscount -
    energyDiscount;
  const inhibitionThreshold = cleanFloat(
    clamp(rawTotal, INHIBITION_BOUNDS.min, INHIBITION_BOUNDS.max, 0.7),
  );

  const startStr = String(circadian.startHour).padStart(2, '0');
  const endStr = String(circadian.endHour).padStart(2, '0');

  return {
    inhibitionThreshold,
    breakdown: {
      baseDefense: cleanFloat(baseDefense),
      circadianDiscount: cleanFloat(circadianDiscount),
      vulnerabilityDiscount: cleanFloat(vulnerabilityDiscount),
      arousalDiscount: cleanFloat(arousalDiscount),
      angerDiscount: cleanFloat(angerDiscount),
      energyDiscount: cleanFloat(energyDiscount),
      hour,
      isLateNight: circadian.isLateNight,
      sleepWindow: `${startStr}:00-${endStr}:00`,
      rawTotal: cleanFloat(rawTotal),
    },
  };
}

/**
 * 结合自我特质连续联动（reactivity / empathy）与平滑阻尼更新多维情绪状态（纯函数）。
 *
 * @param {unknown} state
 * @param {MoodDeltaInput | null | undefined} [delta={}]
 * @param {UpdateMoodOptions | null | undefined} [options={}]
 * @returns {MoodState}
 */
export function updateMood(state, delta = {}, options = {}) {
  const safeState = normalizeState(state);
  const safeDelta = isRecord(delta) ? delta : {};
  const safeOptions = isRecord(options) ? options : {};

  const resolvedDate = resolveDate(
    safeOptions.currentDate !== undefined ? safeOptions.currentDate : safeOptions.now,
    safeState.mood.lastUpdatedAt,
  );
  const targetNowMs = resolvedDate.getTime();
  const { reactivity, empathy } = safeState.self_model.traits;

  let baseMood = { ...safeState.mood };
  const explicitElapsed = clamp(safeOptions.elapsedHours, 0, Number.MAX_SAFE_INTEGER, 0);
  if (explicitElapsed > 0) {
    baseMood = applyTimeDecay(baseMood, explicitElapsed, { reactivity, empathy });
  } else if (safeOptions.applyTimeDecay === true && targetNowMs > baseMood.lastUpdatedAt) {
    const autoElapsedHours = (targetNowMs - baseMood.lastUpdatedAt) / MS_PER_HOUR;
    baseMood = applyTimeDecay(baseMood, autoElapsedHours, { reactivity, empathy });
  }

  const reactivityGain = 0.6 + reactivity; // [0.6, 1.6]
  const empathySoftening = 0.78 + 0.44 * empathy; // empathy=0.5 时精确为 1.00
  const empathyAngerBuffer = 1 - 0.25 * empathy; // 高共情对轻微责怪具有缓冲作用

  let rawValence = clamp(safeDelta.valenceDelta, -2, 2, 0);
  let rawArousal = clamp(safeDelta.arousalDelta, -1, 1, 0);
  let rawVulnerability = clamp(safeDelta.vulnerabilityDelta, -1, 1, 0);
  let rawAnger = clamp(safeDelta.angerDelta, -1, 1, 0);
  let rawEnergy = clamp(safeDelta.energyDelta, -1, 1, 0);

  const isOffended = safeDelta.isOffended === true;
  const isEncouragedInLowMood = safeDelta.isEncouragedInLowMood === true;
  const isApologyOrWeakness = safeDelta.isApologyOrWeakness === true;

  if (isOffended) {
    rawValence -= 0.35;
    rawArousal += 0.25;
    rawVulnerability += 0.1 * reactivity;
    rawAnger += 0.36 * reactivityGain * empathyAngerBuffer;
    rawEnergy -= 0.05;
  }

  // 负向情绪或冒犯冲击按 reactivity 连续放大
  if (isOffended || rawValence < 0 || rawAnger > 0) {
    if (rawValence < 0) {
      rawValence *= reactivityGain;
    }
    if (rawAnger > 0 && !isOffended) {
      rawAnger *= reactivityGain * empathyAngerBuffer;
    }
    const negativeShockArousal =
      rawValence < 0 ? Math.abs(rawValence) * 0.25 * reactivity : 0;
    if (rawArousal >= 0) {
      rawArousal = rawArousal * reactivityGain + negativeShockArousal;
    } else {
      rawArousal += negativeShockArousal;
    }
  }

  // 低落期被鼓舞：情绪回暖、护甲软化（按 empathy 连续放大心软幅度）并显著消气
  if (isEncouragedInLowMood) {
    const lowMoodDepth = clamp(-baseMood.valence, 0, 1, 0);
    rawValence += 0.32;
    rawArousal += 0.32;
    rawVulnerability += (0.48 + 0.3 * lowMoodDepth) * empathySoftening;
    rawAnger -= 0.25 + 0.35 * empathy;
  }

  // 对方示弱/真诚道歉：高共情角色消气更快且更容易心软
  if (isApologyOrWeakness) {
    rawValence += 0.14 + 0.18 * empathy;
    rawVulnerability += 0.18 * empathySoftening;
    rawAnger -= 0.24 + 0.42 * empathy;
  }

  const alpha = clamp(safeOptions.alpha, 0.05, 0.95, DEFAULT_DAMPING_ALPHA);

  const targetValence = clamp(baseMood.valence + rawValence, -1, 1, baseMood.valence);
  const targetArousal = clamp(baseMood.arousal + rawArousal, 0, 1, baseMood.arousal);
  const targetVulnerability = clamp(
    baseMood.vulnerability + rawVulnerability,
    0,
    1,
    baseMood.vulnerability,
  );
  const targetAnger = clamp(baseMood.anger + rawAnger, 0, 1, baseMood.anger);
  const targetEnergy = clamp(baseMood.energy + rawEnergy, 0, 1, baseMood.energy);

  const nextValence = cleanFloat(
    clamp(baseMood.valence * (1 - alpha) + targetValence * alpha, -1, 1, baseMood.valence),
  );
  const nextArousal = cleanFloat(
    clamp(baseMood.arousal * (1 - alpha) + targetArousal * alpha, 0, 1, baseMood.arousal),
  );
  const nextVulnerability = cleanFloat(
    clamp(
      baseMood.vulnerability * (1 - alpha) + targetVulnerability * alpha,
      0,
      1,
      baseMood.vulnerability,
    ),
  );
  const nextAnger = cleanFloat(
    clamp(baseMood.anger * (1 - alpha) + targetAnger * alpha, 0, 1, baseMood.anger),
  );
  const nextEnergy = cleanFloat(
    clamp(baseMood.energy * (1 - alpha) + targetEnergy * alpha, 0, 1, baseMood.energy),
  );

  const nextLastUpdatedAt =
    safeOptions.currentDate !== undefined || safeOptions.now !== undefined
      ? targetNowMs
      : baseMood.lastUpdatedAt;

  /** @type {MoodState} */
  const nextMood = {
    ...baseMood,
    valence: nextValence,
    arousal: nextArousal,
    vulnerability: nextVulnerability,
    anger: nextAnger,
    energy: nextEnergy,
    lastUpdatedAt: nextLastUpdatedAt,
  };

  const { inhibitionThreshold } = calculateInhibitionThreshold(
    { ...safeState, mood: nextMood },
    resolvedDate,
  );
  nextMood.lastInhibitionThreshold = inhibitionThreshold;

  return nextMood;
}

/**
 * 生成前即时轻量情绪偏移推导：结合当轮感知信号与角色自身触发器（landmines / soothers），
 * 使踩雷发火、低落期暖心安慰或道歉消气在当轮立即生效，避免情绪反馈滞后一轮。
 * 中性日常闲聊返回 `null`（不制造无意义情绪抖动）。
 *
 * @param {unknown} rawSignals - 本轮感知信号
 * @param {unknown} userMessage - 用户本轮发言
 * @param {unknown} selfModel - 角色自我模型（含 triggers）
 * @param {unknown} currentMood - 当前情绪状态
 * @returns {MoodDeltaInput | null}
 */
export function derivePreGenMoodDelta(rawSignals, userMessage, selfModel, currentMood) {
  const signals = normalizeSignals(rawSignals);
  const safeSelf = normalizePersonaModel(selfModel, { isSelf: true });
  const safeMood = normalizeMood(currentMood);
  const lowerText = typeof userMessage === 'string' ? userMessage.trim().toLowerCase() : '';

  let landmineHits = 0;
  let sootherHits = 0;
  if (lowerText.length > 0) {
    for (const term of safeSelf.triggers.landmines) {
      if (term.length > 0 && lowerText.includes(term.toLowerCase())) {
        landmineHits += 1;
      }
    }
    for (const term of safeSelf.triggers.soothers) {
      if (term.length > 0 && lowerText.includes(term.toLowerCase())) {
        sootherHits += 1;
      }
    }
  }

  const isOffended = landmineHits > 0 || signals.friction >= 0.55;
  const strongComfort = sootherHits > 0 || signals.encouragement >= 0.58 || signals.emotionalSupply >= 0.5;
  const isEncouragedInLowMood = !isOffended && strongComfort && safeMood.valence <= -0.2;
  const isApologyOrWeakness =
    !isOffended &&
    safeMood.anger >= 0.25 &&
    (sootherHits > 0 || signals.encouragement >= 0.45 || signals.userCaution >= 0.65);

  if (!isOffended && !isEncouragedInLowMood && !isApologyOrWeakness && !strongComfort) {
    return null;
  }

  let valenceDelta = 0;
  let arousalDelta = 0;
  let vulnerabilityDelta = 0;
  let angerDelta = 0;

  if (isOffended) {
    valenceDelta = -clamp(0.18 + 0.35 * signals.friction + 0.15 * landmineHits, 0, 0.85, 0.25);
    arousalDelta = clamp(0.15 + 0.25 * signals.friction, 0, 0.6, 0.2);
    angerDelta = clamp(0.15 + 0.3 * signals.friction + 0.15 * landmineHits, 0, 0.75, 0.2);
  } else if (strongComfort) {
    valenceDelta = clamp(0.14 + 0.22 * signals.encouragement + 0.12 * sootherHits, 0, 0.5, 0.18);
    arousalDelta = clamp(0.08 + 0.12 * signals.encouragement, 0, 0.3, 0.1);
    vulnerabilityDelta = clamp(0.08 + 0.15 * signals.encouragement, 0, 0.35, 0.1);
    angerDelta = -clamp(0.12 + 0.2 * signals.encouragement, 0, 0.4, 0.15);
  }

  return {
    valenceDelta: cleanFloat(valenceDelta),
    arousalDelta: cleanFloat(arousalDelta),
    vulnerabilityDelta: cleanFloat(vulnerabilityDelta),
    angerDelta: cleanFloat(angerDelta),
    isOffended,
    isEncouragedInLowMood,
    isApologyOrWeakness,
  };
}

/**
 * 评估隐性/压抑记忆的解锁状态与次日反差余波（纯函数，不修改入参 state）。
 *
 * @param {unknown} state
 * @param {Date | number | string} [currentDate]
 * @returns {SuppressedEvaluationResult}
 */
export function evaluateSuppressedMemories(state, currentDate) {
  const safeState = normalizeState(state);
  const dateObj = resolveDate(currentDate, safeState.mood.lastUpdatedAt);
  const currentMs = dateObj.getTime();

  const { inhibitionThreshold, breakdown } = calculateInhibitionThreshold(safeState, dateObj);
  const intimacy = safeState.relationship.intimacy;

  /** @type {SuppressedMemory[]} */
  const unlocked = [];
  /** @type {SuppressedMemory[]} */
  const stillLocked = [];
  /** @type {string[]} */
  const aftermathHints = [];

  for (const item of safeState.suppressed_memories) {
    if (item.status === SUPPRESSED_STATUSES.SUPPRESSED) {
      const meetsIntimacy = intimacy >= item.minIntimacy;
      const meetsLowInhibition = inhibitionThreshold <= item.requiredLowInhibition;
      if (meetsIntimacy && meetsLowInhibition) {
        unlocked.push({ ...item });
      } else {
        stillLocked.push({ ...item });
      }
      continue;
    }

    if (
      item.status === SUPPRESSED_STATUSES.EXPRESSED &&
      item.expressedAt !== null &&
      inhibitionThreshold >= AFTERMATH_MIN_INHIBITION
    ) {
      const hoursSinceExpressed = (currentMs - item.expressedAt) / MS_PER_HOUR;
      if (
        hoursSinceExpressed >= AFTERMATH_MIN_HOURS &&
        hoursSinceExpressed <= AFTERMATH_MAX_HOURS
      ) {
        const snippet = summarizeSnippet(item.content);
        const contentRef = snippet.length > 0 ? `（“${snippet}”）` : '';
        aftermathHints.push(
          `先前情绪上头、防线松动时吐露过心底话${contentRef}，如今冷静下来恢复克制，心里带着轻微不好意思与别扭余波，倾向于保持表面的镇定。`,
        );
      }
    }
  }

  return {
    unlocked,
    stillLocked,
    aftermathHints,
    inhibitionThreshold,
    breakdown,
  };
}
