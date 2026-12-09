/**
 * @fileoverview HumanMind v0.3.0 后台异步提取、生成前快速评估与睡眠期深度巩固纯逻辑引擎。
 *
 * 完整支持：
 * 1. `safeParseJson(rawText)`：强容错 JSON 解析器（思考标签、代码块、注释、尾逗号，绝不抛错）。
 * 2. `buildQuickEvalPrompt`：第 5 槽位生成前极速情绪与姿态语义评估 Prompt（标准 OpenAI messages 数组）。
 * 3. `buildFastExtractPrompt` / `applyFastExtraction`：双向事实信念修正、怒气/共情情绪更新、
 *    多轮 EMA 信号统计、高冷阻力调制亲密度增速、二阶镜像认知增量更新与图谱三元组写入。
 * 4. `buildSleepConsolidationPrompt` / `applySleepConsolidation`：批量模糊压缩、相处规则归纳、
 *    6 维双向特质限幅（±0.05）、镜像自我认知更新、亲密度/阶段复核与历史事实冲突消解。
 *
 * 硬性红线：零 DOM / 零网络请求 / 零宿主全局依赖，纯原生 ESM，绝不修改入参。
 */

import {
  FACT_STATUSES,
  FIELD_BOUNDS,
  RELATIONSHIP_STAGES,
  SUPPRESSED_STATUSES,
  TRAIT_AXES,
  clamp,
  createEpisodicMemory,
  createFact,
  createSuppressedMemory,
  normalizeSignals,
  normalizeState,
  normalizeStringArray,
} from './schema.js';
import { updateMood } from './emotionEngine.js';
import { modulateIntimacyDelta, updateSignalStats } from './dynamicsEngine.js';
import { upsertEdge } from './graphStore.js';

export const MAX_FAST_INTIMACY_DELTA = 0.03;
export const MAX_FAST_TRAIT_HINT_STEP = 0.03;
export const MAX_CONSOLIDATION_TRAIT_STEP = 0.05;
export const MAX_CONSOLIDATION_INTIMACY_STEP = 0.05;

export const RELATIONSHIP_STAGE_THRESHOLDS = Object.freeze({
  acquaintance: 0.25,
  ambiguous: 0.55,
  intimate: 0.8,
});

const MAX_INTERACTION_RULES = 24;
const MAX_OBSERVED_ADAPTATIONS = 16;

/**
 * @typedef {import('./schema.js').HumanMindState} HumanMindState
 * @typedef {import('./schema.js').Fact} Fact
 * @typedef {import('./schema.js').EpisodicMemory} EpisodicMemory
 * @typedef {import('./schema.js').PersonaTraits} PersonaTraits
 * @typedef {import('./schema.js').RelationshipStage} RelationshipStage
 *
 * @typedef {Object} ChatMessageLike
 * @property {string} [role]
 * @property {string} [name]
 * @property {string} [content]
 *
 * @typedef {Object} OpenAIChatMessage
 * @property {'system' | 'user'} role
 * @property {string} content
 *
 * @typedef {OpenAIChatMessage[]} BuiltPromptMessages
 *
 * @typedef {{ ok: true, data: any, rawText: string } | { ok: false, error: string, rawText: string }} SafeParseJsonResult
 */

function cleanFloat(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveNowMs(now) {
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
  return Date.now();
}

/**
 * 根据亲密度数值推导关系发展阶段。
 * @param {unknown} intimacy
 * @returns {RelationshipStage}
 */
export function deriveRelationshipStage(intimacy) {
  const safeIntimacy = clamp(intimacy, FIELD_BOUNDS.intimacy.min, FIELD_BOUNDS.intimacy.max, 0);
  if (safeIntimacy < RELATIONSHIP_STAGE_THRESHOLDS.acquaintance) {
    return RELATIONSHIP_STAGES.STRANGER;
  }
  if (safeIntimacy < RELATIONSHIP_STAGE_THRESHOLDS.ambiguous) {
    return RELATIONSHIP_STAGES.ACQUAINTANCE;
  }
  if (safeIntimacy < RELATIONSHIP_STAGE_THRESHOLDS.intimate) {
    return RELATIONSHIP_STAGES.AMBIGUOUS;
  }
  return RELATIONSHIP_STAGES.INTIMATE;
}

/* ============================================================================
 * 1. 强容错 JSON 解析器（safeParseJson）
 * ============================================================================ */

function sanitizeDirtyJson(input) {
  let noComments = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = i + 1 < input.length ? input[i + 1] : '';

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') {
        i += 1;
      }
      if (i < input.length) {
        noComments += input[i];
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        i += 1;
      }
      i += 1;
      continue;
    }

    noComments += ch;
  }

  let cleaned = '';
  inString = false;
  escaped = false;

  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i];

    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ',') {
      let lookAhead = i + 1;
      while (lookAhead < noComments.length && /\s/.test(noComments[lookAhead])) {
        lookAhead += 1;
      }
      const nextToken = lookAhead < noComments.length ? noComments[lookAhead] : '';
      if (nextToken === '}' || nextToken === ']') {
        continue;
      }
    }

    cleaned += ch;
  }

  return cleaned.trim();
}

function tryParseCandidate(candidate) {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Empty JSON candidate' };
  }
  try {
    return { ok: true, data: JSON.parse(trimmed) };
  } catch (firstErr) {
    const sanitized = sanitizeDirtyJson(trimmed);
    if (sanitized.length === 0) {
      return {
        ok: false,
        error: firstErr instanceof Error ? firstErr.message : String(firstErr),
      };
    }
    try {
      return { ok: true, data: JSON.parse(sanitized) };
    } catch (secondErr) {
      return {
        ok: false,
        error: secondErr instanceof Error ? secondErr.message : String(secondErr),
      };
    }
  }
}

/**
 * 强容错解析 LLM 原始输出文本为 JSON，绝不抛出未捕获异常。
 * @param {unknown} rawText
 * @returns {SafeParseJsonResult}
 */
export function safeParseJson(rawText) {
  const rawStr = typeof rawText === 'string' ? rawText : '';
  if (rawStr.trim().length === 0) {
    return { ok: false, error: 'Input is empty or not a string', rawText: rawStr };
  }

  let stripped = rawStr
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning\b[^>]*>[\s\S]*?<\/reasoning>/gi, '')
    .trim();

  if (/^<think\b[^>]*>/i.test(stripped)) {
    const fenceIdx = stripped.indexOf('```');
    const braceIdx = stripped.indexOf('{');
    if (fenceIdx !== -1) {
      stripped = stripped.slice(fenceIdx);
    } else if (braceIdx !== -1) {
      stripped = stripped.slice(braceIdx);
    }
  }

  /** @type {string[]} */
  const candidates = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\s*([\s\S]*?)```/g;
  /** @type {string[]} */
  const jsonFences = [];
  /** @type {string[]} */
  const otherFences = [];
  let match = fenceRegex.exec(stripped);
  while (match !== null) {
    const lang = (match[1] || '').trim().toLowerCase();
    const body = (match[2] || '').trim();
    if (body.length > 0) {
      if (lang === 'json' || lang === 'jsonc') {
        jsonFences.push(body);
      } else {
        otherFences.push(body);
      }
    }
    match = fenceRegex.exec(stripped);
  }
  candidates.push(...jsonFences, ...otherFences);

  if (stripped.length > 0) {
    candidates.push(stripped);
  }

  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(stripped.slice(firstBrace, lastBrace + 1));
  }

  const firstBracket = stripped.indexOf('[');
  const lastBracket = stripped.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(stripped.slice(firstBracket, lastBracket + 1));
  }

  let lastError = 'No valid JSON found';
  /** @type {Set<string>} */
  const tried = new Set();

  for (const candidate of candidates) {
    if (tried.has(candidate)) continue;
    tried.add(candidate);
    const attempt = tryParseCandidate(candidate);
    if (attempt.ok) {
      return { ok: true, data: attempt.data, rawText: rawStr };
    }
    lastError = attempt.error;
  }

  return { ok: false, error: lastError, rawText: rawStr };
}

/* ============================================================================
 * 2. 内部辅助：信念修正、6 维特质限幅微调与去重合并
 * ============================================================================ */

function unwrapParsedPayload(parsedJson) {
  if (!isRecord(parsedJson) || parsedJson.ok === false) {
    return null;
  }
  if (parsedJson.ok === true && isRecord(parsedJson.data)) {
    return parsedJson.data;
  }
  return parsedJson;
}

function normalizeFactKey(key) {
  if (typeof key !== 'string') return '';
  return key.trim().replace(/\s+/g, ' ').toLowerCase();
}

function applyFactsBeliefRevision(factsList, deltas, nowMs) {
  if (!Array.isArray(deltas) || deltas.length === 0) return;

  for (const rawDelta of deltas) {
    if (!isRecord(rawDelta)) continue;
    const rawKey = typeof rawDelta.key === 'string' ? rawDelta.key.trim() : '';
    const rawValue =
      typeof rawDelta.value === 'string'
        ? rawDelta.value.trim()
        : typeof rawDelta.value === 'number' && Number.isFinite(rawDelta.value)
          ? String(rawDelta.value)
          : '';
    if (rawKey.length === 0 || rawValue.length === 0) continue;

    const normKey = normalizeFactKey(rawKey);
    const normReplaceKey = normalizeFactKey(rawDelta.replaceKey);
    const matchKeys = new Set([normKey]);
    if (normReplaceKey.length > 0) {
      matchKeys.add(normReplaceKey);
    }

    const incomingConfidence = clamp(rawDelta.confidence, 0, 1, 0.85);
    /** @type {Fact[]} */
    const matchedActive = [];
    for (const existing of factsList) {
      if (existing.status !== FACT_STATUSES.ACTIVE) continue;
      if (matchKeys.has(normalizeFactKey(existing.key))) {
        matchedActive.push(existing);
      }
    }

    const identicalActive = matchedActive.find(
      (f) => f.value.trim().toLowerCase() === rawValue.toLowerCase(),
    );
    if (identicalActive !== undefined && matchedActive.length === 1) {
      identicalActive.updatedAt = Math.max(identicalActive.createdAt, nowMs);
      identicalActive.confidence = cleanFloat(
        clamp(Math.max(identicalActive.confidence, incomingConfidence), 0, 1, 0.85),
      );
      continue;
    }

    const newFact = createFact(
      {
        key: rawKey,
        value: rawValue,
        status: FACT_STATUSES.ACTIVE,
        confidence: cleanFloat(incomingConfidence),
        createdAt: nowMs,
        updatedAt: nowMs,
        replacedBy: null,
      },
      { now: nowMs },
    );

    for (const oldFact of matchedActive) {
      oldFact.status = FACT_STATUSES.OUTDATED;
      oldFact.updatedAt = Math.max(oldFact.createdAt, nowMs);
      oldFact.replacedBy = newFact.id;
    }

    factsList.push(newFact);
  }
}

function applyBoundedTraitAdjustments(traits, rawAdjustments, maxStep) {
  if (!isRecord(rawAdjustments)) return;
  const safeMaxStep = clamp(maxStep, 0, 0.5, MAX_CONSOLIDATION_TRAIT_STEP);

  for (const axis of TRAIT_AXES) {
    const rawDelta =
      rawAdjustments[axis] !== undefined
        ? rawAdjustments[axis]
        : rawAdjustments[`${axis}Delta`];

    if (rawDelta === undefined || rawDelta === null || rawDelta === '') continue;
    const clampedStep = clamp(rawDelta, -safeMaxStep, safeMaxStep, 0);
    if (clampedStep === 0) continue;

    traits[axis] = cleanFloat(
      clamp(traits[axis] + clampedStep, FIELD_BOUNDS.trait.min, FIELD_BOUNDS.trait.max, traits[axis]),
    );
  }
}

function mergeUniqueStrings(targetList, incomingItems, maxItems) {
  if (!Array.isArray(incomingItems) || incomingItems.length === 0) {
    return targetList;
  }
  const seenLower = new Set(targetList.map((s) => s.trim().toLowerCase()));
  for (const raw of incomingItems) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim();
    const lower = cleaned.toLowerCase();
    if (cleaned.length === 0 || seenLower.has(lower)) continue;
    seenLower.add(lower);
    targetList.push(cleaned);
  }
  return targetList.length > maxItems ? targetList.slice(-maxItems) : targetList;
}

function formatRecentMessages(recentMessages) {
  if (!Array.isArray(recentMessages) || recentMessages.length === 0) {
    return '（无近期对话记录）';
  }
  /** @type {string[]} */
  const lines = [];
  for (const item of recentMessages.slice(-12)) {
    if (typeof item === 'string') {
      const cleaned = item.trim();
      if (cleaned.length > 0) lines.push(cleaned);
      continue;
    }
    if (!isRecord(item)) continue;
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (content.length === 0) continue;
    const role =
      typeof item.name === 'string' && item.name.trim().length > 0
        ? item.name.trim()
        : typeof item.role === 'string' && item.role.trim().length > 0
          ? item.role.trim()
          : 'unknown';
    lines.push(`${role}: ${content}`);
  }
  return lines.length > 0 ? lines.join('\n') : '（无近期对话记录）';
}

function formatActiveFactsBrief(facts) {
  const active = facts.filter((f) => f.status === FACT_STATUSES.ACTIVE && f.key && f.value);
  if (active.length === 0) return '（暂无）';
  return active
    .slice(-20)
    .map((f) => `- [${f.id}] ${f.key}: ${f.value}`)
    .join('\n');
}

/* ============================================================================
 * 3. 第 5 槽位：生成前极速情绪与姿态语义评估（Quick Evaluator）
 * ============================================================================ */

/**
 * 构造生成前极速语义情绪与互动姿态评估 Prompt（返回标准 OpenAI messages 数组）。
 * @param {unknown} state
 * @param {unknown} userMessage
 * @param {Array<ChatMessageLike | string>} [recentMessages=[]]
 * @returns {BuiltPromptMessages}
 */
export function buildQuickEvalPrompt(state, userMessage, recentMessages = []) {
  const safeState = normalizeState(state);
  const msg = typeof userMessage === 'string' ? userMessage.trim() : '';

  const system = [
    '你是极速语义情绪与互动姿态评估器。仅输出单一紧凑 JSON，不要任何解释文字。',
    '根据用户最新发言与角色雷区/安抚项，快速评估：',
    '- observedSignals: { userWarmth(0~1), userCaution(0~1), friction(0~1), encouragement(0~1), emotionalSupply(-1~1) }',
    '- moodDelta: { valenceDelta(-0.8~0.8), arousalDelta(-0.6~0.6), vulnerabilityDelta(-0.6~0.6), angerDelta(-0.6~0.6), isEncouragedInLowMood(bool), isOffended(bool), isApologyOrWeakness(bool) }',
    '输出示例：{"observedSignals":{"userWarmth":0.5,"userCaution":0.3,"friction":0.1,"encouragement":0.2,"emotionalSupply":0},"moodDelta":{"valenceDelta":0,"arousalDelta":0,"vulnerabilityDelta":0,"angerDelta":0,"isEncouragedInLowMood":false,"isOffended":false,"isApologyOrWeakness":false}}',
  ].join('\n');

  const user = [
    `[当前情绪] valence=${safeState.mood.valence}, arousal=${safeState.mood.arousal}, anger=${safeState.mood.anger}, vulnerability=${safeState.mood.vulnerability}`,
    `[角色雷区] ${safeState.self_model.triggers.landmines.join('、') || '无'}`,
    `[角色安抚项] ${safeState.self_model.triggers.soothers.join('、') || '无'}`,
    '[前文简要]',
    formatRecentMessages(recentMessages.slice(-4)),
    `[用户最新发言] ${msg}`,
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/* ============================================================================
 * 4. 任务 A：每轮回复后轻量抽取（Fast Extraction）
 * ============================================================================ */

/**
 * 构造每轮回复后轻量抽取任务 Prompt（返回标准 OpenAI messages 数组）。
 * @param {unknown} state
 * @param {Array<ChatMessageLike | string>} [recentMessages=[]]
 * @returns {BuiltPromptMessages}
 */
export function buildFastExtractPrompt(state, recentMessages = []) {
  const safeState = normalizeState(state);

  const system = [
    '你是 HumanMind 认知引擎的后台轻量信息抽取器。请根据最新对话，严格输出单一合法 JSON 对象，不要输出任何额外解释文字。',
    '核心抽取原则：',
    '1. userFactsDelta：抽取用户新透露或变更的客观事实、状态、偏好；若推翻旧事实，填入 replaceKey 指向被替换的旧 key。',
    '2. selfFactsDelta：务必重点抽取 AI 助手在最新回复中刚刚即兴编造或确认的个人经历、作息、喜好、随口承诺，防止后续对话自相矛盾打脸！',
    '3. moodDelta：评估本轮互动对角色情绪的合理偏移，包含 valenceDelta(-1~1)、arousalDelta(-1~1)、vulnerabilityDelta(-1~1)、angerDelta(-1~1)、isEncouragedInLowMood(bool)、isOffended(bool)、isApologyOrWeakness(bool)。',
    '4. observedSignals：评估本轮感知到的抽象对话信号 { userWarmth, userCaution, friction, encouragement, emotionalSupply(-1~1) }。',
    '5. episodicEvent：仅当本轮包含值得长期记住的具体事件/情感瞬间时设 shouldSave=true，否则 false。',
    '6. graphTriples：提取实体关系三元组 { source, relation, target, exclusive? }；互斥状态型关系设 exclusive=true。',
    '7. suppressedCandidate：仅当角色内心产生了此刻碍于分寸不便直说的心事/隐秘好感/委屈时设 shouldSave=true。',
    '8. userTraitHints：可选对对方 6 维特质（warmth/reactivity/dominance/guard/empathy/expressiveness）的极小观测偏移（单维 [-0.03, 0.03]）。',
    '9. mirrorUpdate：可选记录角色察觉到的二阶镜像认知（perceivedSelfByUser / observedUserAdaptation）。',
    '10. intimacyDelta：严格控制在 [-0.03, 0.03] 之间的微小亲密度变化。',
    '',
    '严格按以下 JSON Schema 输出：',
    '{',
    '  "userFactsDelta": [{ "key": "string", "value": "string", "replaceKey": "string(optional)", "confidence": 0.85 }],',
    '  "selfFactsDelta": [{ "key": "string", "value": "string", "replaceKey": "string(optional)", "confidence": 0.9 }],',
    '  "moodDelta": { "valenceDelta": 0, "arousalDelta": 0, "vulnerabilityDelta": 0, "angerDelta": 0, "isEncouragedInLowMood": false, "isOffended": false, "isApologyOrWeakness": false },',
    '  "observedSignals": { "userWarmth": 0.5, "userCaution": 0.3, "friction": 0.1, "encouragement": 0.2, "emotionalSupply": 0 },',
    '  "episodicEvent": { "shouldSave": false, "summary": "", "keywords": [], "importance": 0.5, "emotionTag": { "valence": 0, "arousal": 0.3 } },',
    '  "graphTriples": [{ "source": "string", "relation": "string", "target": "string", "exclusive": false }],',
    '  "suppressedCandidate": { "shouldSave": false, "content": "", "minIntimacy": 0.65, "requiredLowInhibition": 0.35 },',
    '  "userTraitHints": { "warmth": 0, "reactivity": 0, "dominance": 0, "guard": 0, "empathy": 0, "expressiveness": 0 },',
    '  "mirrorUpdate": { "perceivedSelfByUser": "", "observedUserAdaptation": "" },',
    '  "intimacyDelta": 0',
    '}',
  ].join('\n');

  const user = [
    `[当前关系阶段] ${safeState.relationship.stage}（intimacy=${safeState.relationship.intimacy}）`,
    `[当前情绪] valence=${safeState.mood.valence}, arousal=${safeState.mood.arousal}, anger=${safeState.mood.anger}, vulnerability=${safeState.mood.vulnerability}`,
    '[已有角色自身活跃设定（self_model.facts）]',
    formatActiveFactsBrief(safeState.self_model.facts),
    '[已有用户活跃事实（user_model.facts）]',
    formatActiveFactsBrief(safeState.user_model.facts),
    '[最新对话片段]',
    formatRecentMessages(recentMessages),
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 将每轮轻量抽取结果合并回状态（纯函数，绝不修改原 state）。
 * @param {unknown} state
 * @param {unknown} parsedJson
 * @param {Date | number | string} [now]
 * @returns {HumanMindState}
 */
export function applyFastExtraction(state, parsedJson, now) {
  const nowMs = resolveNowMs(now);
  const nextState = normalizeState(state, { now: nowMs });
  const payload = unwrapParsedPayload(parsedJson);
  if (payload === null) {
    return nextState;
  }

  // 1. 双向事实信念修正
  applyFactsBeliefRevision(nextState.user_model.facts, payload.userFactsDelta, nowMs);
  applyFactsBeliefRevision(nextState.self_model.facts, payload.selfFactsDelta, nowMs);

  // 2. 更新感知信号并同步刷新多轮 EMA 统计
  const rawObservedSignals = isRecord(payload.observedSignals)
    ? payload.observedSignals
    : isRecord(payload.signals)
      ? payload.signals
      : null;
  if (rawObservedSignals !== null) {
    nextState.lastSignals = normalizeSignals({
      ...nextState.lastSignals,
      ...rawObservedSignals,
    });
    nextState.signalStats = updateSignalStats(nextState.signalStats, nextState.lastSignals);
  }

  // 3. 动态情绪更新
  if (isRecord(payload.moodDelta)) {
    nextState.mood = updateMood(nextState, payload.moodDelta, { currentDate: nowMs });
  }

  // 4. 情景记忆写入
  /** @type {string | null} */
  let createdMemoryId = null;
  if (isRecord(payload.episodicEvent) && payload.episodicEvent.shouldSave === true) {
    const summary =
      typeof payload.episodicEvent.summary === 'string'
        ? payload.episodicEvent.summary.trim()
        : '';
    if (summary.length > 0) {
      const mem = createEpisodicMemory(
        {
          summary,
          fuzzySummary:
            typeof payload.episodicEvent.fuzzySummary === 'string'
              ? payload.episodicEvent.fuzzySummary.trim()
              : '',
          keywords: normalizeStringArray(payload.episodicEvent.keywords),
          importance: payload.episodicEvent.importance,
          emotionTag: isRecord(payload.episodicEvent.emotionTag)
            ? payload.episodicEvent.emotionTag
            : { valence: nextState.mood.valence, arousal: nextState.mood.arousal },
          strength: 1.0,
          recallCount: 0,
          createdAt: nowMs,
          lastRecalledAt: nowMs,
          isFuzzed: false,
        },
        { now: nowMs },
      );
      nextState.episodic_memories.push(mem);
      createdMemoryId = mem.id;
    }
  }

  // 5. 时序知识图谱三元组写入
  if (Array.isArray(payload.graphTriples)) {
    for (const triple of payload.graphTriples) {
      if (!isRecord(triple)) continue;
      upsertEdge(nextState.graph_edges, {
        source: typeof triple.source === 'string' ? triple.source : '',
        relation: typeof triple.relation === 'string' ? triple.relation : '',
        target: typeof triple.target === 'string' ? triple.target : '',
        exclusive: triple.exclusive === true,
        weight: typeof triple.weight === 'number' ? triple.weight : undefined,
        memoryId:
          typeof triple.memoryId === 'string' && triple.memoryId.trim().length > 0
            ? triple.memoryId.trim()
            : createdMemoryId,
        now: nowMs,
      });
    }
  }

  // 6. 隐性/压抑记忆候选写入
  if (isRecord(payload.suppressedCandidate) && payload.suppressedCandidate.shouldSave === true) {
    const content =
      typeof payload.suppressedCandidate.content === 'string'
        ? payload.suppressedCandidate.content.trim()
        : '';
    if (content.length > 0) {
      const alreadyExists = nextState.suppressed_memories.some(
        (m) => m.content.trim().toLowerCase() === content.toLowerCase(),
      );
      if (!alreadyExists) {
        nextState.suppressed_memories.push(
          createSuppressedMemory(
            {
              content,
              minIntimacy: payload.suppressedCandidate.minIntimacy,
              requiredLowInhibition: payload.suppressedCandidate.requiredLowInhibition,
              createdAt: nowMs,
              expressedAt: null,
            },
            { now: nowMs },
          ),
        );
      }
    }
  }

  // 7. 用户 6 维特质观测微调 & 二阶镜像认知增量更新
  applyBoundedTraitAdjustments(
    nextState.user_model.traits,
    payload.userTraitHints,
    MAX_FAST_TRAIT_HINT_STEP,
  );

  if (isRecord(payload.mirrorUpdate)) {
    const perceived =
      typeof payload.mirrorUpdate.perceivedSelfByUser === 'string'
        ? payload.mirrorUpdate.perceivedSelfByUser.trim()
        : '';
    if (perceived.length > 0) {
      nextState.self_model.mirrorCognition.perceivedSelfByUser = perceived;
    }
    /** @type {string[]} */
    const incomingAdaptations = [];
    for (const singleKey of ['observedUserAdaptation', 'observedAdaptation']) {
      if (typeof payload.mirrorUpdate[singleKey] === 'string') {
        const trimmed = payload.mirrorUpdate[singleKey].trim();
        if (trimmed.length > 0) incomingAdaptations.push(trimmed);
      }
    }
    if (Array.isArray(payload.mirrorUpdate.observedUserAdaptations)) {
      incomingAdaptations.push(...payload.mirrorUpdate.observedUserAdaptations);
    }
    if (incomingAdaptations.length > 0) {
      nextState.self_model.mirrorCognition.observedUserAdaptations = mergeUniqueStrings(
        nextState.self_model.mirrorCognition.observedUserAdaptations,
        incomingAdaptations,
        MAX_OBSERVED_ADAPTATIONS,
      );
    }
  }

  // 8. 亲密度经高冷/防备社交阻力调制后再严格钳制至单轮 ±0.03 并演进关系阶段
  const modulatedDelta = modulateIntimacyDelta(
    payload.intimacyDelta,
    nextState.self_model,
    nextState.lastSignals,
  );
  const clampedIntimacyDelta = clamp(
    modulatedDelta,
    -MAX_FAST_INTIMACY_DELTA,
    MAX_FAST_INTIMACY_DELTA,
    0,
  );
  const nextIntimacy = cleanFloat(
    clamp(
      nextState.relationship.intimacy + clampedIntimacyDelta,
      FIELD_BOUNDS.intimacy.min,
      FIELD_BOUNDS.intimacy.max,
      nextState.relationship.intimacy,
    ),
  );
  nextState.relationship.intimacy = nextIntimacy;
  nextState.relationship.stage = deriveRelationshipStage(nextIntimacy);

  // 9. 元数据刷新
  nextState.meta.updatedAt = Math.max(nextState.meta.createdAt, nowMs);
  nextState.meta.turnCount += 1;

  return nextState;
}

/* ============================================================================
 * 5. 任务 B：冷场/睡眠期深度巩固（Deep Consolidation）
 * ============================================================================ */

/**
 * 构造冷场/睡眠期深度巩固任务 Prompt（返回标准 OpenAI messages 数组）。
 * @param {unknown} state
 * @param {EpisodicMemory[]} [memoriesToFuzz=[]]
 * @param {EpisodicMemory[]} [recentEpisodes=[]]
 * @returns {BuiltPromptMessages}
 */
export function buildSleepConsolidationPrompt(
  state,
  memoriesToFuzz = [],
  recentEpisodes = [],
) {
  const safeState = normalizeState(state);

  const fuzzListText =
    Array.isArray(memoriesToFuzz) && memoriesToFuzz.length > 0
      ? memoriesToFuzz
          .filter((m) => isRecord(m) && typeof m.id === 'string' && m.id.trim().length > 0)
          .map((m) => `- [id=${m.id}] ${typeof m.summary === 'string' ? m.summary.trim() : ''}`)
          .join('\n')
      : '（本次无待模糊化记忆）';

  const episodeListText =
    Array.isArray(recentEpisodes) && recentEpisodes.length > 0
      ? recentEpisodes
          .filter((m) => isRecord(m))
          .slice(-15)
          .map((m) => `- ${typeof m.summary === 'string' ? m.summary.trim() : ''}`)
          .filter((line) => line.length > 2)
          .join('\n')
      : '（无近期新增情景）';

  const existingRulesText =
    safeState.relationship.interactionRules.length > 0
      ? safeState.relationship.interactionRules.map((r) => `- ${r}`).join('\n')
      : '（暂无）';

  const system = [
    '你是 HumanMind 认知引擎的后台睡眠期深度巩固器。请严格输出单一合法 JSON 对象，不要附加任何解释性文本。',
    '请完成以下深度整理与反思任务：',
    '1. fuzzedMemories：为列出的待模糊旧记忆生成模糊印象 fuzzySummary（去除精确年月日、具体钟点与数字，保留大概印象与情绪基调）。',
    '2. newInteractionRules：结合近期互动与已有默契，提炼 1~3 条简洁实用、不重复的新相处规则。',
    '3. selfTraitAdjustments & userTraitAdjustments：对双方 6 维特质（warmth, reactivity, dominance, guard, empathy, expressiveness）做缓慢漂移微调，单维绝对值严禁超过 ±0.05。',
    '4. mirrorCognitionUpdate：更新二阶镜像认知（perceivedSelfByUser：我认为对方眼中的我；newObservedAdaptations：我察觉到对方因我性格养成的相处适应）。',
    '5. intimacyAdjustment：可选给出关系复盘微调（严格在 [-0.05, +0.05] 内），用于平滑评估关系阶段跃迁。',
    '6. factConflicts：检查双方已有活跃事实中的隐性冲突并给出 resolvedValue。',
    '7. selfAwarenessUpdate：可选输出一句精简自我认知反思（无变化则留空）。',
    '',
    '严格按以下 JSON Schema 输出：',
    '{',
    '  "fuzzedMemories": [{ "id": "string", "fuzzySummary": "string" }],',
    '  "newInteractionRules": ["string"],',
    '  "selfTraitAdjustments": { "warmth": 0, "reactivity": 0, "dominance": 0, "guard": 0, "empathy": 0, "expressiveness": 0 },',
    '  "userTraitAdjustments": { "warmth": 0, "reactivity": 0, "dominance": 0, "guard": 0, "empathy": 0, "expressiveness": 0 },',
    '  "mirrorCognitionUpdate": { "perceivedSelfByUser": "", "newObservedAdaptations": [] },',
    '  "intimacyAdjustment": 0,',
    '  "selfAwarenessUpdate": "",',
    '  "factConflicts": [{ "scope": "self | user", "key": "string", "replaceKey": "string(optional)", "resolvedValue": "string" }]',
    '}',
  ].join('\n');

  const user = [
    `[当前关系] stage=${safeState.relationship.stage}, intimacy=${safeState.relationship.intimacy}`,
    `[当前自我特质] ${JSON.stringify(safeState.self_model.traits)}`,
    `[当前用户特质] ${JSON.stringify(safeState.user_model.traits)}`,
    `[多轮姿态均线] ${JSON.stringify(safeState.signalStats)}`,
    `[当前自我认知] ${safeState.self_model.selfAwareness || '（空）'}`,
    `[当前镜像认知] ${JSON.stringify(safeState.self_model.mirrorCognition)}`,
    '[已有相处规则（避免重复）]',
    existingRulesText,
    '[待模糊化的低强度旧记忆]',
    fuzzListText,
    '[近期情景记忆]',
    episodeListText,
    '[当前自身活跃事实]',
    formatActiveFactsBrief(safeState.self_model.facts),
    '[当前用户活跃事实]',
    formatActiveFactsBrief(safeState.user_model.facts),
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 将睡眠期深度巩固结果落盘至状态（纯函数，绝不修改原 state）。
 * @param {unknown} state
 * @param {unknown} parsedJson
 * @param {Date | number | string} [now]
 * @returns {HumanMindState}
 */
export function applySleepConsolidation(state, parsedJson, now) {
  const nowMs = resolveNowMs(now);
  const nextState = normalizeState(state, { now: nowMs });
  const payload = unwrapParsedPayload(parsedJson);
  if (payload === null) {
    return nextState;
  }

  // 1. 回填模糊摘要并设置 isFuzzed = true
  if (Array.isArray(payload.fuzzedMemories)) {
    /** @type {Map<string, EpisodicMemory>} */
    const memoryById = new Map();
    for (const mem of nextState.episodic_memories) {
      memoryById.set(mem.id, mem);
    }
    for (const item of payload.fuzzedMemories) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const fuzzySummary =
        typeof item.fuzzySummary === 'string' ? item.fuzzySummary.trim() : '';
      if (id.length === 0 || fuzzySummary.length === 0) continue;
      const targetMem = memoryById.get(id);
      if (targetMem !== undefined) {
        targetMem.fuzzySummary = fuzzySummary;
        targetMem.isFuzzed = true;
      }
    }
  }

  // 2. 去重合并 interactionRules
  const rawNewRules = Array.isArray(payload.newInteractionRules)
    ? payload.newInteractionRules
    : Array.isArray(payload.interactionRules)
      ? payload.interactionRules
      : [];
  nextState.relationship.interactionRules = mergeUniqueStrings(
    nextState.relationship.interactionRules,
    rawNewRules,
    MAX_INTERACTION_RULES,
  );

  // 3. 双向 6 维特质安全微调（严控 ±0.05）
  applyBoundedTraitAdjustments(
    nextState.self_model.traits,
    payload.selfTraitAdjustments,
    MAX_CONSOLIDATION_TRAIT_STEP,
  );
  applyBoundedTraitAdjustments(
    nextState.user_model.traits,
    payload.userTraitAdjustments,
    MAX_CONSOLIDATION_TRAIT_STEP,
  );

  // 4. 更新自我认知与二阶镜像自我认知
  if (typeof payload.selfAwarenessUpdate === 'string') {
    const trimmedAwareness = payload.selfAwarenessUpdate.trim();
    if (trimmedAwareness.length > 0) {
      nextState.self_model.selfAwareness = trimmedAwareness;
    }
  }
  if (isRecord(payload.mirrorCognitionUpdate)) {
    const perceived =
      typeof payload.mirrorCognitionUpdate.perceivedSelfByUser === 'string'
        ? payload.mirrorCognitionUpdate.perceivedSelfByUser.trim()
        : '';
    if (perceived.length > 0) {
      nextState.self_model.mirrorCognition.perceivedSelfByUser = perceived;
    }
    const rawAdaptations = Array.isArray(payload.mirrorCognitionUpdate.newObservedAdaptations)
      ? payload.mirrorCognitionUpdate.newObservedAdaptations
      : Array.isArray(payload.mirrorCognitionUpdate.newAdaptations)
        ? payload.mirrorCognitionUpdate.newAdaptations
        : Array.isArray(payload.mirrorCognitionUpdate.observedUserAdaptations)
          ? payload.mirrorCognitionUpdate.observedUserAdaptations
          : null;
    if (rawAdaptations !== null) {
      nextState.self_model.mirrorCognition.observedUserAdaptations = mergeUniqueStrings(
        nextState.self_model.mirrorCognition.observedUserAdaptations,
        rawAdaptations,
        MAX_OBSERVED_ADAPTATIONS,
      );
    }
  }

  // 5. 关系亲密度复盘微调（±0.05）并重新评估关系阶段
  const intimacyAdj = clamp(
    payload.intimacyAdjustment,
    -MAX_CONSOLIDATION_INTIMACY_STEP,
    MAX_CONSOLIDATION_INTIMACY_STEP,
    0,
  );
  if (intimacyAdj !== 0) {
    nextState.relationship.intimacy = cleanFloat(
      clamp(nextState.relationship.intimacy + intimacyAdj, 0, 1, nextState.relationship.intimacy),
    );
  }
  nextState.relationship.stage = deriveRelationshipStage(nextState.relationship.intimacy);

  // 6. 历史事实隐性冲突消解
  if (Array.isArray(payload.factConflicts)) {
    const selfConflictDeltas = [];
    const userConflictDeltas = [];
    for (const conflict of payload.factConflicts) {
      if (!isRecord(conflict)) continue;
      const key = typeof conflict.key === 'string' ? conflict.key.trim() : '';
      const resolvedValue =
        typeof conflict.resolvedValue === 'string'
          ? conflict.resolvedValue.trim()
          : typeof conflict.value === 'string'
            ? conflict.value.trim()
            : '';
      if (key.length === 0 || resolvedValue.length === 0) continue;
      const delta = {
        key,
        value: resolvedValue,
        replaceKey:
          typeof conflict.replaceKey === 'string' ? conflict.replaceKey.trim() : undefined,
      };
      const scope =
        typeof conflict.scope === 'string' ? conflict.scope.trim().toLowerCase() : 'user';
      if (scope === 'self') {
        selfConflictDeltas.push(delta);
      } else {
        userConflictDeltas.push(delta);
      }
    }
    applyFactsBeliefRevision(nextState.self_model.facts, selfConflictDeltas, nowMs);
    applyFactsBeliefRevision(nextState.user_model.facts, userConflictDeltas, nowMs);
  }

  // 7. 刷新巩固时间戳
  nextState.meta.lastConsolidatedAt = Math.max(nextState.meta.createdAt, nowMs);
  nextState.meta.updatedAt = Math.max(nextState.meta.createdAt, nowMs);

  return nextState;
}

/* ============================================================================
 * 6. 新角色卡与世界书（World Info / Lorebook）自动建档与面板完善
 * ============================================================================ */

/**
 * @typedef {Object} CharacterWorldBookProfile
 * @property {string} [characterId]
 * @property {string} [characterName]
 * @property {string} [description]
 * @property {string} [personality]
 * @property {string} [scenario]
 * @property {string[]} [worldNames]
 * @property {Array<{ title?: string, keys?: string[], content: string, source?: string }>} [loreEntries]
 * @property {string} [combinedText]
 */

/**
 * 构造「新角色世界书自动建档」Prompt（交给通用主力 API，绝不走硅基流动向量 API）。
 *
 * @param {unknown} state
 * @param {CharacterWorldBookProfile | null | undefined} profileData
 * @returns {BuiltPromptMessages}
 */
export function buildCharacterBootstrapPrompt(state, profileData) {
  const safeState = normalizeState(state);
  const src = isRecord(profileData) ? profileData : {};
  const charName = typeof src.characterName === 'string' && src.characterName.trim() ? src.characterName.trim() : '当前角色';
  const combinedText = typeof src.combinedText === 'string' ? src.combinedText.trim().slice(0, 6000) : '';

  const system = [
    '你是 HumanMind 认知引擎的角色初始化建档专家。请根据下方角色卡与世界书（World Info / Lorebook）中关于该角色的设定，严格输出单一合法 JSON 对象，不要输出任何解释文字。',
    '任务目标：将角色设定精准转化为面板所需的 6 维连续人格参数、静态锚点、作息、防打脸核心设定、雷区/安抚项、初始知识图谱与潜在压抑心事。',
    '字段说明：',
    '1. selfTraits：6 维连续人格（每项 0~1）：warmth(0高冷~1热情)、reactivity(0钝感平稳~1敏感易怒)、dominance(0顺从~1强势主导)、guard(0直球低设防~1高防备克制)、empathy(0冷硬~1心软共情)、expressiveness(0口是心非嘴硬~1直率坦诚)。',
    '2. approachIntent：初始对用户的亲近意图（-1 疏远 ~ +1 主动亲近，默认 0）。',
    '3. selfAwareness：一句话概括角色的一阶自我认知（知道自己有什么性格特点或习惯）。',
    '4. mirrorCognition：{ perceivedSelfByUser: "角色认为外人/对方眼中的自己是什么样", observedUserAdaptations: [] }。',
    '5. profile：{ coreValues: ["3~5条核心价值观"], speechStyle: "简短语言风格底色", sleepSchedule: { lateNightStartHour: 0~23, lateNightEndHour: 0~23 } }。',
    '6. triggers：{ landmines: ["绝对雷区词"], soothers: ["安抚/喜欢的事物"] }。',
    '7. selfFacts：从角色卡与世界书提炼 4~10 条关键身份、背景、习惯、人际关系或承诺，格式 [{ "key": "属性", "value": "设定值", "confidence": 0.95 }]。',
    '8. graphTriples：提取角色与重要人物/地点/物品的关系三元组 [{ "source": "角色名或实体", "relation": "关系", "target": "目标实体" }]（最多 8 条）。',
    '9. initialSuppressed：仅当世界书明确提到角色藏在心底、不轻易吐露的心事/秘密/暗恋时提取 1~2 条 [{ "content": "心事", "minIntimacy": 0.65, "requiredLowInhibition": 0.35 }]，否则返回空数组。',
    '10. initialMood：{ baselineValence(-1~1), baselineArousal(0~1), baselineAnger(0~1) }。',
    '',
    '严格按以下 JSON Schema 输出：',
    '{',
    '  "selfTraits": { "warmth": 0.5, "reactivity": 0.5, "dominance": 0.5, "guard": 0.5, "empathy": 0.5, "expressiveness": 0.5 },',
    '  "approachIntent": 0,',
    '  "selfAwareness": "",',
    '  "mirrorCognition": { "perceivedSelfByUser": "", "observedUserAdaptations": [] },',
    '  "profile": { "coreValues": [], "speechStyle": "", "sleepSchedule": { "lateNightStartHour": 23, "lateNightEndHour": 5 } },',
    '  "triggers": { "landmines": [], "soothers": [] },',
    '  "selfFacts": [{ "key": "身份", "value": "设定值", "confidence": 0.95 }],',
    '  "graphTriples": [{ "source": "角色", "relation": "关系", "target": "实体" }],',
    '  "initialSuppressed": [],',
    '  "initialMood": { "baselineValence": 0, "baselineArousal": 0.3, "baselineAnger": 0 }',
    '}',
  ].join('\n');

  const user = [
    `[待建档角色名] ${charName}`,
    `[当前已有事实数] ${safeState.self_model.facts.length}`,
    '[角色卡与世界书相关设定原文]',
    combinedText || '（暂无补充设定文本）',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 纯本地零 API 兜底建档器：当通用主力 API 未配置或离线时，
 * 直接从角色卡与世界书条目中结构化提炼事实、作息、风格与图谱边以完善面板。
 *
 * @param {CharacterWorldBookProfile | null | undefined} profileData
 * @returns {Record<string, unknown>}
 */
export function extractLocalBootstrapProfile(profileData) {
  const src = isRecord(profileData) ? profileData : {};
  const charName =
    typeof src.characterName === 'string' && src.characterName.trim().length > 0
      ? src.characterName.trim()
      : '角色';
  const description = typeof src.description === 'string' ? src.description.trim() : '';
  const personality = typeof src.personality === 'string' ? src.personality.trim() : '';
  const scenario = typeof src.scenario === 'string' ? src.scenario.trim() : '';
  const loreEntries = Array.isArray(src.loreEntries) ? src.loreEntries : [];
  const fullText = [
    description,
    personality,
    scenario,
    ...loreEntries.map((e) => `${e?.title || ''} ${e?.content || ''}`),
  ]
    .join('\n')
    .trim();

  /** @type {Array<{ key: string, value: string, confidence: number }>} */
  const selfFacts = [];
  /** @type {Array<{ source: string, relation: string, target: string }>} */
  const graphTriples = [];

  if (personality.length > 0) {
    selfFacts.push({
      key: '性格底色',
      value: personality.replace(/\s+/g, ' ').slice(0, 120),
      confidence: 0.9,
    });
  }
  if (description.length > 0) {
    selfFacts.push({
      key: '基础设定',
      value: description.replace(/\s+/g, ' ').slice(0, 140),
      confidence: 0.9,
    });
  }
  if (scenario.length > 0) {
    selfFacts.push({
      key: '初始情境',
      value: scenario.replace(/\s+/g, ' ').slice(0, 120),
      confidence: 0.85,
    });
  }

  // 从世界书条目中提取结构化事实与初始图谱
  for (const entry of loreEntries.slice(0, 8)) {
    if (!isRecord(entry) || typeof entry.content !== 'string') continue;
    const cleanedContent = entry.content.replace(/\s+/g, ' ').trim();
    if (cleanedContent.length === 0) continue;
    const rawTitle =
      typeof entry.title === 'string' && entry.title.trim().length > 0
        ? entry.title.trim()
        : Array.isArray(entry.keys) && typeof entry.keys[0] === 'string' && entry.keys[0].trim()
          ? entry.keys[0].trim()
          : `世界书设定`;
    const keyName = rawTitle.slice(0, 24);
    selfFacts.push({
      key: keyName,
      value: cleanedContent.slice(0, 140),
      confidence: 0.9,
    });
    if (keyName !== charName && keyName !== '世界书设定') {
      graphTriples.push({
        source: charName,
        relation: '关联设定',
        target: keyName,
      });
    }
  }

  // 从正文中识别显式标注的「字段：值」结构（如 雷区：xxx / 价值观：xxx / 口癖：xxx）
  /** @param {RegExp} regex */
  const extractLabeledList = (regex) => {
    const match = fullText.match(regex);
    if (!match || !match[1]) return [];
    return match[1]
      .split(/[,，、;；/]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 24)
      .slice(0, 6);
  };

  const landmines = extractLabeledList(/(?:雷区|禁忌|讨厌|忌讳)[：:]\s*([^\n。]+)/);
  const soothers = extractLabeledList(/(?:喜好|喜欢|安抚|偏爱)[：:]\s*([^\n。]+)/);
  const coreValues = extractLabeledList(/(?:价值观|原则|信条|底线)[：:]\s*([^\n。]+)/);
  const speechMatch = fullText.match(/(?:语言风格|说话风格|口癖|语气)[：:]\s*([^\n。]+)/);
  const speechStyle = speechMatch && speechMatch[1] ? speechMatch[1].trim().slice(0, 80) : '';

  // 作息窗口简单识别（夜猫子 / 熬夜 -> 01:00~07:00，早睡 -> 22:00~05:00）
  let sleepSchedule = { lateNightStartHour: 23, lateNightEndHour: 5 };
  if (/夜猫子|习惯熬夜|凌晨才睡|晚睡/.test(fullText)) {
    sleepSchedule = { lateNightStartHour: 1, lateNightEndHour: 7 };
  } else if (/早睡|作息规律|十点睡/.test(fullText)) {
    sleepSchedule = { lateNightStartHour: 22, lateNightEndHour: 5 };
  }

  return {
    selfAwareness: personality ? personality.replace(/\s+/g, ' ').slice(0, 80) : '',
    profile: {
      coreValues,
      speechStyle,
      sleepSchedule,
    },
    triggers: {
      landmines,
      soothers,
    },
    selfFacts: selfFacts.slice(0, 10),
    graphTriples: graphTriples.slice(0, 8),
  };
}

/**
 * 将角色卡/世界书建档结果合并写入状态（纯函数，绝不修改原 state）。
 *
 * @param {unknown} state
 * @param {unknown} bootstrapData
 * @param {{ now?: Date | number | string, source?: 'llm' | 'local' }} [options]
 * @returns {HumanMindState}
 */
export function applyCharacterBootstrap(state, bootstrapData, options = {}) {
  const nowMs = resolveNowMs(options?.now);
  const source = options?.source === 'llm' ? 'llm' : 'local';
  const nextState = normalizeState(state, { now: nowMs });
  const payload = unwrapParsedPayload(bootstrapData);
  if (payload === null) {
    return nextState;
  }

  // 1. 6 维连续人格参数
  if (isRecord(payload.selfTraits)) {
    for (const axis of TRAIT_AXES) {
      const rawVal = payload.selfTraits[axis];
      if (rawVal === undefined || rawVal === null || rawVal === '') continue;
      nextState.self_model.traits[axis] = cleanFloat(
        clamp(rawVal, FIELD_BOUNDS.trait.min, FIELD_BOUNDS.trait.max, nextState.self_model.traits[axis]),
      );
    }
  }

  // 2. 初始亲近意图与一阶自我认知
  if (payload.approachIntent !== undefined && payload.approachIntent !== null && payload.approachIntent !== '') {
    nextState.self_model.approachIntent = cleanFloat(
      clamp(payload.approachIntent, -1, 1, nextState.self_model.approachIntent),
    );
  }
  if (typeof payload.selfAwareness === 'string' && payload.selfAwareness.trim().length > 0) {
    nextState.self_model.selfAwareness = payload.selfAwareness.trim();
  }

  // 3. 二阶镜像自我认知
  if (isRecord(payload.mirrorCognition)) {
    const perceived =
      typeof payload.mirrorCognition.perceivedSelfByUser === 'string'
        ? payload.mirrorCognition.perceivedSelfByUser.trim()
        : '';
    if (perceived.length > 0) {
      nextState.self_model.mirrorCognition.perceivedSelfByUser = perceived;
    }
    if (Array.isArray(payload.mirrorCognition.observedUserAdaptations)) {
      nextState.self_model.mirrorCognition.observedUserAdaptations = mergeUniqueStrings(
        nextState.self_model.mirrorCognition.observedUserAdaptations,
        payload.mirrorCognition.observedUserAdaptations,
        MAX_OBSERVED_ADAPTATIONS,
      );
    }
  }

  // 4. 静态基础人设锚点（核心价值观、语言风格、作息窗口）
  if (isRecord(payload.profile)) {
    if (Array.isArray(payload.profile.coreValues) && payload.profile.coreValues.length > 0) {
      nextState.self_model.profile.coreValues = mergeUniqueStrings(
        nextState.self_model.profile.coreValues,
        payload.profile.coreValues,
        8,
      );
    }
    if (typeof payload.profile.speechStyle === 'string' && payload.profile.speechStyle.trim().length > 0) {
      nextState.self_model.profile.speechStyle = payload.profile.speechStyle.trim();
    }
    if (isRecord(payload.profile.sleepSchedule)) {
      const startHour = Math.round(
        clamp(payload.profile.sleepSchedule.lateNightStartHour, 0, 23, nextState.self_model.profile.sleepSchedule.lateNightStartHour),
      );
      const endHour = Math.round(
        clamp(payload.profile.sleepSchedule.lateNightEndHour, 0, 23, nextState.self_model.profile.sleepSchedule.lateNightEndHour),
      );
      nextState.self_model.profile.sleepSchedule = {
        lateNightStartHour: startHour,
        lateNightEndHour: endHour,
      };
    }
  }

  // 5. 雷区与安抚项
  if (isRecord(payload.triggers)) {
    if (Array.isArray(payload.triggers.landmines)) {
      nextState.self_model.triggers.landmines = mergeUniqueStrings(
        nextState.self_model.triggers.landmines,
        payload.triggers.landmines,
        16,
      );
    }
    if (Array.isArray(payload.triggers.soothers)) {
      nextState.self_model.triggers.soothers = mergeUniqueStrings(
        nextState.self_model.triggers.soothers,
        payload.triggers.soothers,
        16,
      );
    }
  }

  // 6. 自我设定防打脸事实（走信念修正避免重复）
  applyFactsBeliefRevision(nextState.self_model.facts, payload.selfFacts, nowMs);

  // 7. 初始关系知识图谱边
  if (Array.isArray(payload.graphTriples)) {
    for (const triple of payload.graphTriples.slice(0, 12)) {
      if (!isRecord(triple)) continue;
      upsertEdge(nextState.graph_edges, {
        source: typeof triple.source === 'string' ? triple.source : '',
        relation: typeof triple.relation === 'string' ? triple.relation : '',
        target: typeof triple.target === 'string' ? triple.target : '',
        memoryId: null,
        weight: clamp(triple.weight, 0, 1, 0.8),
        exclusive: triple.exclusive === true,
        now: nowMs,
      });
    }
  }

  // 8. 初始隐性/压抑心事（按内容去重）
  if (Array.isArray(payload.initialSuppressed)) {
    const existingSupSet = new Set(
      nextState.suppressed_memories.map((s) => s.content.trim().toLowerCase()),
    );
    for (const item of payload.initialSuppressed.slice(0, 3)) {
      if (!isRecord(item) || typeof item.content !== 'string') continue;
      const content = item.content.trim();
      if (content.length === 0 || existingSupSet.has(content.toLowerCase())) continue;
      existingSupSet.add(content.toLowerCase());
      nextState.suppressed_memories.push(
        createSuppressedMemory(
          {
            content,
            minIntimacy: clamp(item.minIntimacy, 0, 1, 0.65),
            requiredLowInhibition: clamp(item.requiredLowInhibition, 0, 1, 0.35),
            status: SUPPRESSED_STATUSES.SUPPRESSED,
            createdAt: nowMs,
            expressedAt: null,
          },
          { now: nowMs },
        ),
      );
    }
  }

  // 9. 初始基准情绪
  if (isRecord(payload.initialMood)) {
    if (payload.initialMood.baselineValence !== undefined) {
      const bv = cleanFloat(clamp(payload.initialMood.baselineValence, -1, 1, nextState.mood.baselineValence));
      nextState.mood.baselineValence = bv;
      if (nextState.meta.turnCount === 0) {
        nextState.mood.valence = bv;
      }
    }
    if (payload.initialMood.baselineArousal !== undefined) {
      const ba = cleanFloat(clamp(payload.initialMood.baselineArousal, 0, 1, nextState.mood.baselineArousal));
      nextState.mood.baselineArousal = ba;
      if (nextState.meta.turnCount === 0) {
        nextState.mood.arousal = ba;
      }
    }
    if (payload.initialMood.baselineAnger !== undefined) {
      const bang = cleanFloat(clamp(payload.initialMood.baselineAnger, 0, 1, nextState.mood.baselineAnger));
      nextState.mood.baselineAnger = bang;
      if (nextState.meta.turnCount === 0) {
        nextState.mood.anger = bang;
      }
    }
  }

  // 10. 标记已自动建档
  nextState.meta.bootstrappedAt = Math.max(nextState.meta.createdAt, nowMs);
  nextState.meta.bootstrapSource = source;
  nextState.meta.updatedAt = Math.max(nextState.meta.createdAt, nowMs);

  return nextState;
}
