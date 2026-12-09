/**
 * @fileoverview HumanMind v0.3.0 通用连续人际力学引擎。
 *
 * 设计原则（严格反硬编码）：
 * - 全程运行于连续正交空间（warmth / reactivity / dominance / guard / empathy / expressiveness）
 *   与连续亲近意图（approachIntent）。
 * - 严禁针对特定性格标签编写专属 if/else 分支；所有典型人际现象均由连续耦合公式与统一正交投影自然涌现。
 * - 新增：多轮 EMA 信号追踪（updateSignalStats）、高冷阻力调制亲密度增速（modulateIntimacyDelta）、
 *   情绪供给度（emotionalSupply）与口是心非/直率表达度（directness）连续映射。
 * - 零 DOM / 零宿主全局依赖，纯原生 ESM，绝不修改入参。
 */

import {
  DEFAULT_SIGNALS,
  clamp,
  normalizePersonaModel,
  normalizeSignalStats,
  normalizeSignals,
  normalizeState,
} from './schema.js';
import { calculateInhibitionThreshold } from './emotionEngine.js';

/**
 * 正交人格施压轴统一投影配置表（驱动通用自我归因，零单轴硬编码分支）。
 * @readonly
 */
export const TRAIT_AXIS_PROFILES = Object.freeze([
  Object.freeze({
    axis: 'warmth',
    pressureDirection: -1,
    label: '疏离冷淡',
    effectPhrase: '平时态度偏冷淡疏离、回应缺乏温度',
    adjustmentPhrase: '主动流露一点善意与愿意聊下去的态度',
  }),
  Object.freeze({
    axis: 'reactivity',
    pressureDirection: 1,
    label: '敏感易怒',
    effectPhrase: '情绪反应偏敏感、容易急躁发火或突然冷脸',
    adjustmentPhrase: '先稳住情绪、把语气放缓一点再回应',
  }),
  Object.freeze({
    axis: 'dominance',
    pressureDirection: 1,
    label: '强势压迫',
    effectPhrase: '表达偏强势、主导欲较强容易带来压迫感',
    adjustmentPhrase: '收一收锋芒，多留出平等商量和倾听的空间',
  }),
  Object.freeze({
    axis: 'guard',
    pressureDirection: 1,
    label: '高防备心',
    effectPhrase: '边界感与戒备心偏重、习惯把真实想法藏起来',
    adjustmentPhrase: '适当卸下一点防备，表达得更坦诚自然些',
  }),
]);

/**
 * 立场向量各维度向口语化引导句转化的统一权重配置表。
 * @readonly
 */
const STANCE_GUIDANCE_SPECS = Object.freeze([
  Object.freeze({
    key: 'approachCompensation',
    threshold: 0.55,
    scoreOf: (v) => 0.55 * v.approachEffort + 0.45 * v.shortReplyTolerance,
    text: '对方回复可能偏简短克制，不必因此误解或冷场，可以多给一点耐心与热情，温和地顺着聊下去。',
  }),
  Object.freeze({
    key: 'socialCaution',
    threshold: 0.58,
    scoreOf: (v) => v.cautionLevel,
    text: '对方当下对语气和分寸比较敏感，表达尽量柔和体贴，注意避开容易引发摩擦或触碰雷区的话题。',
  }),
  Object.freeze({
    key: 'deadlockRisk',
    threshold: 0.55,
    scoreOf: (v) => v.deadlockRisk,
    text: '双方目前都偏慢热克制、容易陷入冷场僵局，不妨主动抛出一个轻松具体的小话题来破冰。',
  }),
  Object.freeze({
    key: 'powerTension',
    threshold: 0.55,
    scoreOf: (v) => v.powerTension,
    text: '双方都很有主见、主导张力偏高，交流时不必急着分出对错，用平等商量的口吻更容易拉近距离。',
  }),
  Object.freeze({
    key: 'tsundereRestraint',
    threshold: 0.68,
    scoreOf: (v) => (1 - v.directness) * (0.45 + 0.55 * v.expressionOpenness),
    text: '内心虽有触动，但表达上仍偏克制或带点口是心非的嘴硬，不会把心意说得过于直白肉麻。',
  }),
]);

const MAX_GUIDANCE_LINES = 4;

/**
 * @typedef {import('./schema.js').DialogueSignals} DialogueSignals
 * @typedef {import('./schema.js').SignalStats} SignalStats
 * @typedef {import('./schema.js').SelfPersonaModel} SelfPersonaModel
 * @typedef {import('./schema.js').HumanMindState} HumanMindState
 * @typedef {import('./schema.js').TraitAxis} TraitAxis
 * @typedef {import('./emotionEngine.js').SuppressedEvaluationResult} SuppressedEvaluationResult
 * @typedef {import('./emotionEngine.js').InhibitionReport} InhibitionReport
 *
 * @typedef {Object} SelfAttributionResult
 * @property {boolean} triggered
 * @property {TraitAxis | null} dominantAxis
 * @property {number | null} axisValue
 * @property {number} deviation
 * @property {number} intensity
 * @property {number} distressIntensity
 * @property {string} label
 * @property {string} description
 * @property {Record<'warmth' | 'reactivity' | 'dominance' | 'guard', number>} axisScores
 *
 * @typedef {Object} StanceVector
 * @property {number} approachEffort
 * @property {number} shortReplyTolerance
 * @property {number} cautionLevel
 * @property {number} deadlockRisk
 * @property {number} powerTension
 * @property {number} expressionOpenness
 * @property {number} directness - 表达直率外露度（耦合 expressiveness 与开放度）[0, 1]
 * @property {number} irritabilityPressure - 怒气与摩擦叠压 [0, 1]
 *
 * @typedef {Object} InteractionStanceReport
 * @property {StanceVector} stanceVector
 * @property {DialogueSignals} signals
 * @property {SelfAttributionResult} selfAttribution
 * @property {string[]} guidanceLines
 */

function cleanFloat(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function countTriggerHits(normalizedLowerText, triggerList) {
  if (normalizedLowerText.length === 0 || !Array.isArray(triggerList) || triggerList.length === 0) {
    return 0;
  }
  let hits = 0;
  for (const rawTerm of triggerList) {
    if (typeof rawTerm !== 'string') continue;
    const term = rawTerm.trim().toLowerCase();
    if (term.length > 0 && normalizedLowerText.includes(term)) {
      hits += 1;
    }
  }
  return hits;
}

function measureLatinCaseRatio(text) {
  let latinCount = 0;
  let upperCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      latinCount += 1;
      upperCount += 1;
    } else if (code >= 97 && code <= 122) {
      latinCount += 1;
    }
  }
  return {
    latinCount,
    upperRatio: latinCount > 0 ? upperCount / latinCount : 0,
  };
}

/**
 * 无后台 LLM 信号抽取时的轻量本地降级估算（依赖长度结构、通用标点韵律与角色 triggers）。
 * 输出 `{ userWarmth, userCaution, friction, encouragement, emotionalSupply }`。
 *
 * @param {unknown} userMessage
 * @param {unknown} [userModel]
 * @returns {DialogueSignals}
 */
export function estimateFallbackSignals(userMessage, userModel) {
  const text = typeof userMessage === 'string' ? userMessage.trim() : '';
  if (text.length === 0) {
    return { ...DEFAULT_SIGNALS };
  }

  const safeUser = normalizePersonaModel(userModel, { isSelf: false });
  const lowerText = text.toLowerCase();

  const landmineHits = countTriggerHits(lowerText, safeUser.triggers.landmines);
  const sootherHits = countTriggerHits(lowerText, safeUser.triggers.soothers);
  const landminePenalty = clamp(landmineHits * 0.36, 0, 0.65, 0);
  const sootherBoost = clamp(sootherHits * 0.28, 0, 0.5, 0);

  const effectiveLen = text.replace(/\s+/g, '').length;
  const brevityFactor = clamp((10 - effectiveLen) / 10, 0, 1, 0);
  const engagementFactor = clamp((effectiveLen - 6) / 64, 0, 1, 0);

  const hasConsecutiveHarshPunct = /[?!？！]{2,}/.test(text);
  const hasSingleExclamation = /[!！]/.test(text);
  const hasSoftenerTilde = /[~～]/.test(text);
  const hasEllipsis = /(?:\.{2,}|…+)/.test(text);
  const hasTersePeriod = effectiveLen <= 8 && /[。.]$/.test(text);
  const hasWarmEmoticon =
    /(?::\)|:-\)|\^\^|<3|[\u{1F600}-\u{1F60F}\u{1F617}-\u{1F61A}\u{1F642}\u{2764}\u{1F495}-\u{1F49F}\u{1F917}\u{1F970}])/u.test(
      text,
    );

  const { latinCount, upperRatio } = measureLatinCaseRatio(text);
  const shoutPenalty = latinCount >= 6 && upperRatio >= 0.7 ? 0.24 : 0;

  const harshProsody = (hasConsecutiveHarshPunct ? 0.22 : 0) + shoutPenalty;
  const hesitationProsody =
    (hasEllipsis ? 0.16 : 0) + (hasTersePeriod ? 0.14 : 0) + (effectiveLen <= 3 ? 0.12 : 0);
  const warmProsody =
    (hasSoftenerTilde ? 0.12 : 0) +
    (hasWarmEmoticon ? 0.16 : 0) +
    (hasSingleExclamation && !hasConsecutiveHarshPunct && landmineHits === 0 ? 0.08 : 0);

  const userWarmth = cleanFloat(
    clamp(
      0.42 +
        0.24 * engagementFactor -
        0.24 * brevityFactor +
        sootherBoost +
        warmProsody -
        landminePenalty -
        0.55 * harshProsody -
        0.35 * hesitationProsody,
      0,
      1,
      DEFAULT_SIGNALS.userWarmth,
    ),
  );

  const userCaution = cleanFloat(
    clamp(
      0.22 +
        0.26 * brevityFactor +
        hesitationProsody +
        0.32 * landminePenalty -
        0.45 * sootherBoost -
        0.16 * engagementFactor -
        0.3 * warmProsody,
      0,
      1,
      DEFAULT_SIGNALS.userCaution,
    ),
  );

  const friction = cleanFloat(
    clamp(
      0.08 +
        landminePenalty +
        harshProsody +
        (hasTersePeriod && effectiveLen <= 4 ? 0.12 : 0) -
        0.35 * sootherBoost -
        0.25 * warmProsody,
      0,
      1,
      DEFAULT_SIGNALS.friction,
    ),
  );

  const encouragement = cleanFloat(
    clamp(
      0.16 +
        sootherBoost * 1.1 +
        0.22 * engagementFactor +
        warmProsody -
        landminePenalty -
        0.5 * harshProsody -
        0.2 * brevityFactor,
      0,
      1,
      DEFAULT_SIGNALS.encouragement,
    ),
  );

  // 情绪供给净值 [-1, 1]：正值=给予温暖与情绪价值，负值=冲突消耗或单向情绪索取
  const emotionalSupply = cleanFloat(
    clamp(
      (encouragement - 0.25) * 1.15 +
        (userWarmth - 0.45) * 0.65 -
        friction * 1.1 -
        hesitationProsody * 0.25,
      -1,
      1,
      0,
    ),
  );

  return {
    userWarmth,
    userCaution,
    friction,
    encouragement,
    emotionalSupply,
  };
}

/**
 * 以指数移动平均（EMA）平滑追踪多轮对方互动姿态趋势（纯函数）。
 * @param {unknown} prevStats
 * @param {unknown} currentSignals
 * @param {number} [alpha=0.3]
 * @returns {SignalStats}
 */
export function updateSignalStats(prevStats, currentSignals, alpha = 0.3) {
  const safePrev = normalizeSignalStats(prevStats);
  const sig = normalizeSignals(currentSignals);
  const a = clamp(alpha, 0.05, 0.9, 0.3);

  return {
    sampleCount: safePrev.sampleCount + 1,
    emaWarmth: cleanFloat(clamp(safePrev.emaWarmth * (1 - a) + sig.userWarmth * a, 0, 1, 0.5)),
    emaCaution: cleanFloat(clamp(safePrev.emaCaution * (1 - a) + sig.userCaution * a, 0, 1, 0.3)),
    emaFriction: cleanFloat(clamp(safePrev.emaFriction * (1 - a) + sig.friction * a, 0, 1, 0.1)),
    emaEncouragement: cleanFloat(
      clamp(safePrev.emaEncouragement * (1 - a) + sig.encouragement * a, 0, 1, 0.2),
    ),
    emaSupply: cleanFloat(
      clamp(safePrev.emaSupply * (1 - a) + sig.emotionalSupply * a, -1, 1, 0),
    ),
  };
}

/**
 * 连续社交阻力调制亲密度变化量：
 * - 正向亲密增长受高冷度 `(1 - self.warmth)` 与防备心 `self.guard` 连续阻滞；
 *   对方持续高热情、高鼓励与正情绪供给可连续穿透该社交阻力。
 * - 负向信任损耗不被高冷减缓，高 `reactivity` 还会温和放大伤害。
 *
 * @param {unknown} rawDelta - 原始单轮亲密度偏移量
 * @param {unknown} selfModel - 角色自我模型
 * @param {unknown} signals - 当前或 EMA 互动信号
 * @returns {number} 调制后的亲密度偏移量
 */
export function modulateIntimacyDelta(rawDelta, selfModel, signals) {
  const delta = clamp(rawDelta, -1, 1, 0);
  if (delta === 0) {
    return 0;
  }

  const safeSelf = /** @type {SelfPersonaModel} */ (
    normalizePersonaModel(selfModel, { isSelf: true })
  );
  const sig = normalizeSignals(signals);
  const { warmth, guard, reactivity } = safeSelf.traits;

  if (delta > 0) {
    const socialResistance = 0.65 * (1 - warmth) + 0.35 * guard; // [0, 1]
    const supplyNorm = (sig.emotionalSupply + 1) / 2; // [0, 1]
    const userBreakthrough = clamp(
      0.45 * sig.userWarmth + 0.35 * sig.encouragement + 0.2 * supplyNorm,
      0,
      1,
      0.4,
    );
    // 高冷+冷淡寒暄时阻滞显著（约 0.30~0.45x）；高冷+持续高热情可穿透回升（约 0.78~0.95x）；热情坦诚角色畅通无阻
    const multiplier = clamp(
      1.15 - 0.82 * socialResistance * (1 - 0.72 * userBreakthrough),
      0.22,
      1.15,
      1,
    );
    return cleanFloat(delta * multiplier);
  }

  // 负向损耗（踩雷/疏远）：高敏感易怒者信任跌幅略大
  const hurtMultiplier = clamp(0.85 + 0.35 * reactivity, 0.85, 1.2, 1);
  return cleanFloat(delta * hurtMultiplier);
}

/**
 * 通用正交自我归因引擎（零单轴特判分支）。
 * @param {unknown} selfModel
 * @param {unknown} currentSignals
 * @returns {SelfAttributionResult}
 */
export function computeSelfAttribution(selfModel, currentSignals) {
  const safeSelf = /** @type {SelfPersonaModel} */ (
    normalizePersonaModel(selfModel, { isSelf: true })
  );
  const signals = normalizeSignals(currentSignals);

  const cautionExcess = clamp((signals.userCaution - 0.3) / 0.7, 0, 1, 0);
  const coldnessExcess = clamp((0.5 - signals.userWarmth) / 0.5, 0, 1, 0);
  const distressIntensity = cleanFloat(
    clamp(
      Math.max(cautionExcess, coldnessExcess) * 0.7 +
        (0.5 * cautionExcess + 0.5 * coldnessExcess) * 0.3,
      0,
      1,
      0,
    ),
  );

  /** @type {Record<'warmth' | 'reactivity' | 'dominance' | 'guard', number>} */
  const axisScores = {
    warmth: 0,
    reactivity: 0,
    dominance: 0,
    guard: 0,
  };

  /** @type {(typeof TRAIT_AXIS_PROFILES)[number] | null} */
  let bestProfile = null;
  let bestMagnitude = 0;

  for (const profile of TRAIT_AXIS_PROFILES) {
    const axisVal = safeSelf.traits[profile.axis];
    const signedPressure = (axisVal - 0.5) * profile.pressureDirection;
    const pressureMagnitude = clamp(signedPressure * 2, 0, 1, 0);
    const projectedScore = cleanFloat(
      clamp(Math.sqrt(distressIntensity * pressureMagnitude), 0, 1, 0),
    );
    axisScores[profile.axis] = projectedScore;

    if (pressureMagnitude > bestMagnitude) {
      bestMagnitude = pressureMagnitude;
      bestProfile = profile;
    }
  }

  const triggered =
    bestProfile !== null && distressIntensity >= 0.35 && bestMagnitude >= 0.35;

  if (!triggered || bestProfile === null) {
    return {
      triggered: false,
      dominantAxis: null,
      axisValue: null,
      deviation: 0,
      intensity: 0,
      distressIntensity,
      label: '',
      description: '',
      axisScores,
    };
  }

  const axisValue = safeSelf.traits[bestProfile.axis];
  const deviation = cleanFloat(axisValue - 0.5);
  const intensity = axisScores[bestProfile.axis];

  let observedCue = '察觉到对方有些拘谨戒备';
  if (cautionExcess >= 0.4 && coldnessExcess >= 0.4) {
    observedCue = '察觉到对方变得明显疏离且带着拘谨戒备';
  } else if (coldnessExcess > cautionExcess) {
    observedCue = '察觉到对方态度明显转冷、拉开了距离';
  }

  const awarenessPrefix =
    safeSelf.selfAwareness.length > 0 ? `结合自我认知（${safeSelf.selfAwareness}），` : '';

  const description = `${observedCue}，${awarenessPrefix}隐约意识到可能是自己「${bestProfile.label}」的一面（${bestProfile.effectPhrase}）给了对方压力；可以试着${bestProfile.adjustmentPhrase}。`;

  return {
    triggered: true,
    dominantAxis: bestProfile.axis,
    axisValue,
    deviation,
    intensity,
    distressIntensity,
    label: bestProfile.label,
    description,
    axisScores,
  };
}

/**
 * 基于连续耦合公式计算当前互动立场向量，并按权重合成精简中文口语化互动引导（至多 4 条）。
 *
 * @param {unknown} state
 * @param {unknown} [currentSignals]
 * @param {Partial<SuppressedEvaluationResult & InhibitionReport> | null} [emotionReport=null]
 * @returns {InteractionStanceReport}
 */
export function computeInteractionStance(state, currentSignals, emotionReport = null) {
  const safeState = normalizeState(state);
  const self = safeState.self_model;
  const user = safeState.user_model;
  const { intimacy } = safeState.relationship;

  const rawSignals = normalizeSignals(
    currentSignals !== undefined && currentSignals !== null
      ? currentSignals
      : safeState.lastSignals,
  );

  // 若已有多轮历史 EMA 统计（>=3 轮），柔和吸收长期趋势同时保留当前轮主导权
  const hasEma = safeState.signalStats.sampleCount >= 3;
  const signals = hasEma
    ? {
        userWarmth: cleanFloat(0.75 * rawSignals.userWarmth + 0.25 * safeState.signalStats.emaWarmth),
        userCaution: cleanFloat(
          0.75 * rawSignals.userCaution + 0.25 * safeState.signalStats.emaCaution,
        ),
        friction: cleanFloat(Math.max(rawSignals.friction, 0.75 * rawSignals.friction + 0.25 * safeState.signalStats.emaFriction)),
        encouragement: cleanFloat(
          0.75 * rawSignals.encouragement + 0.25 * safeState.signalStats.emaEncouragement,
        ),
        emotionalSupply: cleanFloat(
          0.75 * rawSignals.emotionalSupply + 0.25 * safeState.signalStats.emaSupply,
        ),
      }
    : rawSignals;

  const safeEmotionReport = isRecord(emotionReport) ? emotionReport : null;
  const inhibitionThreshold =
    safeEmotionReport !== null && typeof safeEmotionReport.inhibitionThreshold === 'number'
      ? clamp(
          safeEmotionReport.inhibitionThreshold,
          0.05,
          0.98,
          safeState.mood.lastInhibitionThreshold,
        )
      : calculateInhibitionThreshold(safeState).inhibitionThreshold;

  const positiveIntent = clamp(self.approachIntent, 0, 1, 0);
  const approachDrive = clamp((self.approachIntent + 1) / 2, 0, 1, 0.5);
  const userColdness = 1 - user.traits.warmth;
  const selfColdness = 1 - self.traits.warmth;

  const approachEffort = cleanFloat(
    clamp(
      approachDrive *
        (0.22 +
          0.28 * self.traits.warmth +
          0.32 * positiveIntent +
          0.42 * positiveIntent * userColdness) -
        0.1 * signals.friction,
      0,
      1,
      0.3,
    ),
  );

  const shortReplyTolerance = cleanFloat(
    clamp(
      0.18 +
        0.36 * userColdness * approachDrive +
        0.28 * positiveIntent +
        0.16 * self.traits.warmth +
        0.1 * intimacy -
        0.14 * self.traits.reactivity * (1 - positiveIntent) -
        0.12 * signals.friction,
      0,
      1,
      0.3,
    ),
  );

  const unfamiliarity = 1 - intimacy;
  const landmineDensity = clamp(user.triggers.landmines.length / 5, 0, 1, 0);
  const landmineRisk = clamp(0.45 * landmineDensity + 0.55 * signals.friction, 0, 1, 0);

  const cautionLevel = cleanFloat(
    clamp(
      0.1 +
        0.48 * user.traits.reactivity +
        0.22 * signals.friction +
        0.14 * landmineRisk +
        0.18 * unfamiliarity +
        0.1 * self.traits.guard +
        0.08 * signals.userCaution -
        0.1 * signals.encouragement * intimacy,
      0,
      1,
      0.4,
    ),
  );

  const mutualColdness = selfColdness * userColdness;
  const mutualGuard = 0.5 * self.traits.guard + 0.5 * user.traits.guard;
  const deadlockRisk = cleanFloat(
    clamp(
      0.85 * mutualColdness +
        0.14 * mutualGuard * (1 - approachEffort) +
        0.1 * (1 - signals.userWarmth) * selfColdness -
        0.18 * positiveIntent,
      0,
      1,
      0.2,
    ),
  );

  const rawPowerCollision =
    self.traits.dominance * user.traits.dominance * (0.5 + signals.friction);
  const powerTension = cleanFloat(
    clamp(0.78 * rawPowerCollision + 0.12 * self.traits.dominance * signals.friction, 0, 1, 0.1),
  );

  const expressionOpenness = cleanFloat(clamp(1 - inhibitionThreshold, 0, 1, 0.3));
  const directness = cleanFloat(
    clamp(0.72 * self.traits.expressiveness + 0.28 * expressionOpenness, 0, 1, 0.5),
  );
  const irritabilityPressure = cleanFloat(
    clamp(0.65 * safeState.mood.anger + 0.35 * self.traits.reactivity * signals.friction, 0, 1, 0),
  );

  /** @type {StanceVector} */
  const stanceVector = {
    approachEffort,
    shortReplyTolerance,
    cautionLevel,
    deadlockRisk,
    powerTension,
    expressionOpenness,
    directness,
    irritabilityPressure,
  };

  const selfAttribution = computeSelfAttribution(self, signals);

  /** @type {Array<{ key: string, score: number, text: string }>} */
  const candidates = [];

  if (selfAttribution.triggered && selfAttribution.description.length > 0) {
    candidates.push({
      key: 'selfAttribution',
      score: clamp(selfAttribution.intensity + 0.15, 0, 1.15, 0.7),
      text: selfAttribution.description,
    });
  }

  for (const spec of STANCE_GUIDANCE_SPECS) {
    const score = spec.scoreOf(stanceVector);
    if (score >= spec.threshold) {
      candidates.push({
        key: spec.key,
        score,
        text: spec.text,
      });
    }
  }

  if (safeEmotionReport !== null && Array.isArray(safeEmotionReport.aftermathHints)) {
    const topAftermath = safeEmotionReport.aftermathHints.find(
      (hint) => typeof hint === 'string' && hint.trim().length > 0,
    );
    if (typeof topAftermath === 'string') {
      candidates.push({
        key: 'aftermath',
        score: 0.72,
        text: topAftermath.trim(),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  /** @type {string[]} */
  const guidanceLines = [];
  /** @type {Set<string>} */
  const usedKeys = new Set();
  for (const candidate of candidates) {
    if (guidanceLines.length >= MAX_GUIDANCE_LINES) break;
    if (usedKeys.has(candidate.key)) continue;
    usedKeys.add(candidate.key);
    guidanceLines.push(candidate.text);
  }

  return {
    stanceVector,
    signals,
    selfAttribution,
    guidanceLines,
  };
}
