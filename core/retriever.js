/**
 * @fileoverview HumanMind 毫秒级本地混合检索引擎与三档元记忆门控。
 *
 * 职责：
 * 1. 双通道相似度：在线向量余弦相似度（cosineSimilarity）+ 零配置中文友好本地词法相似度（lexicalSimilarity）
 * 2. 多维生物-心境-图谱综合打分：relevance + recency + currentStrength + moodCongruence + graphBonus
 * 3. 可选异步 Reranker 精排回调钩子，支持异常自动降级
 * 4. 三档元记忆门控（clearMemories / fuzzyMemories / dropped）与 topK 预算控制
 *
 * 硬性红线：零 DOM / 零宿主全局依赖，纯原生 ES6 Module，零占位符，绝不修改入参。
 */

import { clamp, normalizeMood, normalizeState } from './schema.js';
import {
  DEFAULT_FUZZ_THRESHOLD,
  computeMemoryStrength,
} from './decayEngine.js';
import {
  matchOrderedSubsequence,
  normalizeEntityName,
  spreadActivation,
} from './graphStore.js';

/**
 * 默认多维检索权重（注意：wRec + wStr + wMood = 0.32 < midThreshold 0.33，
 * 保证无语义且无图谱联想的完全无关记忆不会误入召回池）。
 * @readonly
 */
export const DEFAULT_RETRIEVAL_WEIGHTS = Object.freeze({
  wRel: 0.42,
  wRec: 0.06,
  wStr: 0.14,
  wMood: 0.12,
  wGraph: 0.26,
});

/**
 * 默认检索与元记忆门控参数。
 * @readonly
 */
export const DEFAULT_RETRIEVAL_OPTIONS = Object.freeze({
  topK: 5,
  highThreshold: 0.46,
  midThreshold: 0.33,
  minClearStrength: DEFAULT_FUZZ_THRESHOLD,
  rerankMaxCandidates: 20,
});

const MS_PER_DAY = 86400000;
const RECENCY_TAU_DAYS = 14;
const CJK_RUN_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
const LATIN_TOKEN_REGEX = /[a-z0-9_]+/g;

/**
 * @typedef {import('./schema.js').HumanMindState} HumanMindState
 * @typedef {import('./schema.js').EpisodicMemory} EpisodicMemory
 * @typedef {import('./schema.js').MoodState} MoodState
 * @typedef {import('./schema.js').EmotionTag} EmotionTag
 * @typedef {import('./graphStore.js').ActivationTraceStep} ActivationTraceStep
 * @typedef {import('./graphStore.js').SpreadActivationOptions} SpreadActivationOptions
 *
 * @typedef {Object} RetrievalWeights
 * @property {number} [wRel=0.42] - 相关性权重
 * @property {number} [wRec=0.06] - 时间新鲜度权重
 * @property {number} [wStr=0.14] - 生物记忆强度权重
 * @property {number} [wMood=0.12] - 心境一致性权重
 * @property {number} [wGraph=0.26] - 时序图谱扩散联想权重
 *
 * @typedef {Object} RerankCandidateDoc
 * @property {string} id - 情景记忆 ID
 * @property {string} text - 用于精排评估的文本内容
 * @property {string} summary - 原始清晰摘要
 * @property {string} fuzzySummary - 模糊摘要
 * @property {string[]} keywords - 关键词列表
 *
 * @typedef {(queryText: string, candidateDocs: RerankCandidateDoc[]) => Promise<unknown> | unknown} RerankCallback
 *
 * @typedef {Object} RetrieveOptions
 * @property {number[] | null} [queryEmbedding] - 可选查询文本向量
 * @property {Date | number | string} [now] - 可选当前时间戳（支持模拟时间）
 * @property {number} [topK=5] - 清晰 + 模糊总召回条数上限
 * @property {number} [highThreshold=0.46] - 高置信度（clear）门槛
 * @property {number} [midThreshold=0.33] - 中置信度（fuzzy）门槛
 * @property {number} [minClearStrength=0.35] - 进入 clearMemories 所需的最低生物记忆强度
 * @property {RetrievalWeights} [weights] - 可选覆盖多维打分权重
 * @property {SpreadActivationOptions} [graphOptions] - 透传至图谱扩散激活的配置
 * @property {RerankCallback | null} [rerankFn] - 可选异步精排回调（失败自动降级本地打分）
 * @property {number} [rerankMaxCandidates=20] - 送入精排的候选数量上限
 *
 * @typedef {Object} ScoreBreakdown
 * @property {number} relevance - 最终相关性得分 [0, 1]
 * @property {number} localRelevance - 本地向量或词法初筛相关性得分 [0, 1]
 * @property {number | null} rerankScore - 精排得分（未启用或降级时为 null）
 * @property {number} recency - 时间新鲜度得分 [0, 1]
 * @property {number} strength - 当前生物记忆强度 [0.02, 1]
 * @property {number} moodCongruence - 心境一致性得分 [0, 1]
 * @property {number} graphBonus - 图谱多跳激活奖励 [0, 1]
 * @property {number} totalScore - 综合得分 [0, 1]
 * @property {boolean} usedVector - 本条是否命中向量通道
 * @property {boolean} usedRerank - 本条是否融合了外部精排得分
 *
 * @typedef {EpisodicMemory & {
 *   tier: 'clear' | 'fuzzy',
 *   displayText: string,
 *   score: number,
 *   currentStrength: number,
 *   scoreBreakdown: ScoreBreakdown,
 * }} RetrievedMemory
 *
 * @typedef {Object} DebugScoreEntry
 * @property {string} id - 情景记忆 ID
 * @property {string} summary - 记忆摘要
 * @property {'clear' | 'fuzzy' | 'dropped'} tier - 最终门控档位
 * @property {boolean} droppedByTopK - 是否因超出 topK 上限而被裁剪
 * @property {ScoreBreakdown} scores - 各维度得分明细
 *
 * @typedef {Object} RetrievalResult
 * @property {RetrievedMemory[]} clearMemories - 高置信度清晰记忆列表
 * @property {RetrievedMemory[]} fuzzyMemories - 中置信度模糊记忆列表
 * @property {number} droppedCount - 被低分丢弃或超出 topK 裁剪的记忆总数
 * @property {ActivationTraceStep[]} graphTrace - 时序图谱扩散联想轨迹
 * @property {DebugScoreEntry[]} debugScores - 全量候选记忆详细打分列表（按总分降序）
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
 * 解析安全当前时间戳（ms）。
 * @param {unknown} input
 * @param {number} fallbackMs
 * @returns {number}
 */
function resolveNowMs(input, fallbackMs) {
  if (input instanceof Date && Number.isFinite(input.getTime()) && input.getTime() >= 0) {
    return Math.floor(input.getTime());
  }
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(input));
  }
  if (typeof input === 'string' && input.trim().length > 0) {
    const parsed = Date.parse(input.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return fallbackMs;
}

/**
 * 校验输入是否为有效的非空有限数值向量。
 * @param {unknown} vec
 * @returns {vec is number[]}
 */
function isValidVector(vec) {
  if (!Array.isArray(vec) || vec.length === 0) {
    return false;
  }
  for (let i = 0; i < vec.length; i += 1) {
    if (typeof vec[i] !== 'number' || !Number.isFinite(vec[i])) {
      return false;
    }
  }
  return true;
}

/**
 * 计算两个等长有限数值向量的余弦相似度，结果严格裁剪于 [-1, 1]。
 * 若向量无效、维度不匹配或存在零向量，安全返回 0。
 *
 * @param {unknown} vecA
 * @param {unknown} vecB
 * @returns {number} 余弦相似度 [-1, 1]
 */
export function cosineSimilarity(vecA, vecB) {
  if (!isValidVector(vecA) || !isValidVector(vecB) || vecA.length !== vecB.length) {
    return 0;
  }

  let dot = 0;
  let normASq = 0;
  let normBSq = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normASq += a * a;
    normBSq += b * b;
  }

  if (normASq <= 0 || normBSq <= 0) {
    return 0;
  }

  const denom = Math.sqrt(normASq) * Math.sqrt(normBSq);
  if (!Number.isFinite(denom) || denom <= 0) {
    return 0;
  }

  return cleanFloat(clamp(dot / denom, -1, 1, 0));
}

/**
 * 提取中文 2-gram（Bigram）、中文 1-gram 及英文/数字词元集合。
 * @param {string} normalizedText
 * @returns {{ primary: Set<string>, cjkUnigrams: Set<string> }}
 */
function tokenizeBilingual(normalizedText) {
  /** @type {Set<string>} */
  const primary = new Set();
  /** @type {Set<string>} */
  const cjkUnigrams = new Set();

  if (normalizedText.length === 0) {
    return { primary, cjkUnigrams };
  }

  const cjkRuns = normalizedText.match(CJK_RUN_REGEX);
  if (cjkRuns !== null) {
    for (const run of cjkRuns) {
      const chars = Array.from(run);
      for (let i = 0; i < chars.length; i += 1) {
        cjkUnigrams.add(chars[i]);
      }
      if (chars.length === 1) {
        primary.add(chars[0]);
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          primary.add(chars[i] + chars[i + 1]);
        }
      }
    }
  }

  const latinWords = normalizedText.match(LATIN_TOKEN_REGEX);
  if (latinWords !== null) {
    for (const word of latinWords) {
      if (word.length >= 2 || /^\d+$/.test(word)) {
        primary.add(word);
      }
    }
  }

  return { primary, cjkUnigrams };
}

/**
 * 计算两个集合的 Dice 与 Jaccard 混合相似度 [0, 1]。
 * @param {Set<string>} setA
 * @param {Set<string>} setB
 * @returns {number}
 */
function computeSetSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) {
      intersection += 1;
    }
  }
  if (intersection === 0) {
    return 0;
  }

  const dice = (2 * intersection) / (setA.size + setB.size);
  const union = setA.size + setB.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  return clamp(0.65 * dice + 0.35 * jaccard, 0, 1, 0);
}

/**
 * 纯前端中文友好的本地词法相似度 [0, 1]。
 * 结合中文 2-gram (Bigram) + 英文分词的 Dice/Jaccard 混合系数、汉字单字柔和回退，
 * 以及关键词精确/紧凑有序子序列命中加成。
 *
 * @param {unknown} textA - 查询文本
 * @param {unknown} textB - 记忆文本
 * @param {unknown} [keywords=[]] - 记忆附带的关键词列表
 * @returns {number} 词法相似度 [0, 1]
 */
export function lexicalSimilarity(textA, textB, keywords = []) {
  const normA = normalizeEntityName(textA);
  const normB = normalizeEntityName(textB);
  if (normA.length === 0) {
    return 0;
  }

  let baseSim = 0;
  if (normB.length > 0) {
    if (normA === normB) {
      return 1;
    }
    const tokensA = tokenizeBilingual(normA);
    const tokensB = tokenizeBilingual(normB);
    const primarySim = computeSetSimilarity(tokensA.primary, tokensB.primary);
    const unigramSim = computeSetSimilarity(tokensA.cjkUnigrams, tokensB.cjkUnigrams);

    // 主通道依赖 2-gram 与英文词元，单字重合仅提供低权重柔和补足，防止无语义巧合抬分
    baseSim = clamp(Math.max(primarySim, primarySim * 0.75 + unigramSim * 0.25), 0, 1, 0);

    // 较长子串直接包含给予适度保底
    if (normA.length >= 2 && normB.includes(normA)) {
      baseSim = Math.max(baseSim, 0.72);
    } else if (normB.length >= 2 && normA.includes(normB)) {
      baseSim = Math.max(baseSim, 0.72);
    }
  }

  let keywordBonus = 0;
  if (Array.isArray(keywords) && keywords.length > 0) {
    let validCount = 0;
    let weightedHits = 0;
    for (const rawKw of keywords) {
      const kw = normalizeEntityName(rawKw);
      if (kw.length === 0) {
        continue;
      }
      validCount += 1;
      if (normA.includes(kw) || (normA.length >= 2 && kw.includes(normA))) {
        weightedHits += 1;
      } else if (kw.length >= 2) {
        const subseq = matchOrderedSubsequence(kw, normA, 2);
        if (subseq >= 0.55) {
          weightedHits += subseq * 0.85;
        }
      }
    }
    if (validCount > 0 && weightedHits > 0) {
      const hitRatio = clamp(weightedHits / validCount, 0, 1, 0);
      keywordBonus = clamp(
        hitRatio * 0.48 + Math.min(0.24, weightedHits * 0.14),
        0,
        0.6,
        0,
      );
    }
  }

  const combined = baseSim + (1 - baseSim) * keywordBonus;
  return cleanFloat(clamp(combined, 0, 1, 0));
}

/**
 * 计算当前角色心境 `(valence, arousal)` 与记忆情绪标签的心境一致性得分 [0, 1]。
 * 同频情绪（如低落时对应低落/曾被安慰的片段）距离更近、得分更高。
 *
 * @param {Partial<MoodState> | null | undefined} mood
 * @param {Partial<EmotionTag> | null | undefined} emotionTag
 * @returns {number} 心境一致性 [0, 1]
 */
export function computeMoodCongruence(mood, emotionTag) {
  const safeMood = normalizeMood(mood);
  const tagSrc = isRecord(emotionTag) ? emotionTag : {};
  const tagValence = clamp(tagSrc.valence, -1, 1, 0);
  const tagArousal = clamp(tagSrc.arousal, 0, 1, 0.3);

  const dv = (safeMood.valence - tagValence) / 2; // [-1, 1]
  const da = safeMood.arousal - tagArousal; // [-1, 1]
  // 效价极性占 0.7 权重，唤醒度占 0.3 权重；最大距离严格为 1.0
  const distance = Math.sqrt(0.7 * dv * dv + 0.3 * da * da);
  return cleanFloat(clamp(1 - distance, 0, 1, 0.5));
}

/**
 * 计算时间新鲜度得分 [0, 1]。
 * @param {EpisodicMemory} memory
 * @param {number} nowMs
 * @returns {number}
 */
function computeRecencyScore(memory, nowMs) {
  const refMs = Math.max(memory.createdAt, memory.lastRecalledAt);
  const elapsedDays = Math.max(0, (nowMs - refMs) / MS_PER_DAY);
  return cleanFloat(clamp(Math.exp(-elapsedDays / RECENCY_TAU_DAYS), 0, 1, 0));
}

/**
 * 当中置信度模糊记忆缺少预设 `fuzzySummary` 时，自动生成去除具体日期、时刻与精确数字的降级模糊表述。
 *
 * @param {unknown} summary
 * @returns {string}
 */
export function buildFallbackFuzzySummary(summary) {
  const raw = typeof summary === 'string' ? summary.trim() : '';
  if (raw.length === 0) {
    return '隐约记得曾发生过一段有些模糊的往事';
  }

  let blurred = raw
    // 去除 ISO / 斜杠日期（如 2026-05-10, 2026/5/10）
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, '那阵子')
    // 去除中文年月日与周几
    .replace(/(?:\d{2,4}年)?\d{1,2}月\d{1,2}[日号]?/g, '某天')
    .replace(/(?:星期|周)[一二三四五六日天末]/g, '某天')
    // 去除具体钟点（如 14:30, 凌晨1点40分, 3点半）
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '某个时候')
    .replace(/(?:凌晨|早上|上午|中午|下午|傍晚|晚上|深夜)?\d{1,2}点(?:半|\d{1,2}分?)?/g, '某个时候')
    // 去除精确金额、时长或数量词中的数字
    .replace(/\d+(?:\.\d+)?\s*(?:元|块|人民币|美元|分钟|小时|天|周|个月|年|次|公里|米|斤|克|%|％)/g, '一些')
    .replace(/\d+(?:\.\d+)?/g, '几')
    .replace(/\s+/g, ' ')
    .replace(/(?:那阵子|某天|某个时候){2,}/g, '那阵子')
    .trim();

  if (blurred.length === 0) {
    blurred = '曾发生过相关的一件事';
  }

  return blurred.startsWith('隐约记得') ? blurred : `隐约记得${blurred}`;
}

/**
 * 将外部精排回调的各种常见返回格式统一解析为 `Map<memoryId, normalizedScore>`。
 * 兼容：
 * - `number[]`（按 candidateDocs 顺序对应）
 * - `Array<{ id, score | relevance_score }>`
 * - `Array<{ index, relevance_score | score }>`（SiliconFlow / Cohere / Jina 格式）
 * - `{ results: Array<...> }`（原始 API 响应体）
 *
 * @param {unknown} rawResult
 * @param {RerankCandidateDoc[]} candidateDocs
 * @returns {Map<string, number>}
 */
function parseRerankScores(rawResult, candidateDocs) {
  /** @type {Map<string, number>} */
  const rawScoreMap = new Map();
  if (rawResult === null || rawResult === undefined || candidateDocs.length === 0) {
    return rawScoreMap;
  }

  const list = Array.isArray(rawResult)
    ? rawResult
    : isRecord(rawResult) && Array.isArray(rawResult.results)
      ? rawResult.results
      : isRecord(rawResult) && Array.isArray(rawResult.data)
        ? rawResult.data
        : null;

  if (list === null || list.length === 0) {
    return rawScoreMap;
  }

  // 格式 1：纯数值数组
  if (list.every((item) => typeof item === 'number')) {
    const count = Math.min(list.length, candidateDocs.length);
    for (let i = 0; i < count; i += 1) {
      const val = list[i];
      if (Number.isFinite(val)) {
        rawScoreMap.set(candidateDocs[i].id, val);
      }
    }
  } else {
    // 格式 2 / 3：对象数组（id 或 index + score / relevance_score）
    for (const item of list) {
      if (!isRecord(item)) {
        continue;
      }
      const rawVal =
        typeof item.relevance_score === 'number'
          ? item.relevance_score
          : typeof item.score === 'number'
            ? item.score
            : null;
      if (rawVal === null || !Number.isFinite(rawVal)) {
        continue;
      }

      if (typeof item.id === 'string' && item.id.trim().length > 0) {
        rawScoreMap.set(item.id.trim(), rawVal);
      } else if (
        typeof item.index === 'number' &&
        Number.isInteger(item.index) &&
        item.index >= 0 &&
        item.index < candidateDocs.length
      ) {
        rawScoreMap.set(candidateDocs[item.index].id, rawVal);
      }
    }
  }

  if (rawScoreMap.size === 0) {
    return rawScoreMap;
  }

  // 若精排返回的是超出 [0, 1] 的原始 logit，则以 Sigmoid 柔和映射至 (0, 1) 并保持严格序关系
  let needsSigmoid = false;
  for (const val of rawScoreMap.values()) {
    if (val < 0 || val > 1) {
      needsSigmoid = true;
      break;
    }
  }

  /** @type {Map<string, number>} */
  const normalized = new Map();
  for (const [id, val] of rawScoreMap.entries()) {
    const mapped = needsSigmoid ? 1 / (1 + Math.exp(-val)) : val;
    normalized.set(id, cleanFloat(clamp(mapped, 0, 1, 0)));
  }
  return normalized;
}

/**
 * 将图谱扩散激活强度映射为检索图谱奖励分 [0, 1]。
 * @param {number} rawActivation
 * @returns {number}
 */
function scaleGraphBonus(rawActivation) {
  if (typeof rawActivation !== 'number' || !Number.isFinite(rawActivation) || rawActivation <= 0) {
    return 0;
  }
  return cleanFloat(clamp(0.35 + 0.65 * Math.sqrt(clamp(rawActivation, 0, 1, 0)), 0, 1, 0));
}

/**
 * 执行本地混合记忆检索与三档元记忆门控（纯异步函数，绝不修改输入 state）。
 *
 * @param {unknown} state - 当前 HumanMindState
 * @param {unknown} queryText - 当前查询文本（用户输入或话题线索）
 * @param {RetrieveOptions} [options] - 检索、权重、向量、图谱与精排选项
 * @returns {Promise<RetrievalResult>}
 */
export async function retrieveMemories(state, queryText, options = {}) {
  const safeOptions = isRecord(options) ? options : {};
  const fallbackNow = Date.now();
  const nowMs = resolveNowMs(safeOptions.now, fallbackNow);
  const safeState = normalizeState(state, { now: nowMs });
  const safeQuery = typeof queryText === 'string' ? queryText.trim() : '';

  const topK = Math.round(clamp(safeOptions.topK, 1, 50, DEFAULT_RETRIEVAL_OPTIONS.topK));
  const midThreshold = clamp(
    safeOptions.midThreshold,
    0,
    1,
    DEFAULT_RETRIEVAL_OPTIONS.midThreshold,
  );
  const highThreshold = clamp(
    safeOptions.highThreshold,
    midThreshold,
    1,
    Math.max(midThreshold, DEFAULT_RETRIEVAL_OPTIONS.highThreshold),
  );
  const minClearStrength = clamp(
    safeOptions.minClearStrength,
    0.02,
    1,
    DEFAULT_RETRIEVAL_OPTIONS.minClearStrength,
  );
  const rerankMaxCandidates = Math.round(
    clamp(
      safeOptions.rerankMaxCandidates,
      1,
      100,
      DEFAULT_RETRIEVAL_OPTIONS.rerankMaxCandidates,
    ),
  );

  const rawWeights = isRecord(safeOptions.weights) ? safeOptions.weights : {};
  const weights = {
    wRel: clamp(rawWeights.wRel, 0, 2, DEFAULT_RETRIEVAL_WEIGHTS.wRel),
    wRec: clamp(rawWeights.wRec, 0, 2, DEFAULT_RETRIEVAL_WEIGHTS.wRec),
    wStr: clamp(rawWeights.wStr, 0, 2, DEFAULT_RETRIEVAL_WEIGHTS.wStr),
    wMood: clamp(rawWeights.wMood, 0, 2, DEFAULT_RETRIEVAL_WEIGHTS.wMood),
    wGraph: clamp(rawWeights.wGraph, 0, 2, DEFAULT_RETRIEVAL_WEIGHTS.wGraph),
  };

  // 1. 时序知识图谱多跳扩散激活
  const graphResult = spreadActivation(
    safeState.graph_edges,
    safeQuery,
    safeOptions.graphOptions,
  );

  if (safeState.episodic_memories.length === 0) {
    return {
      clearMemories: [],
      fuzzyMemories: [],
      droppedCount: 0,
      graphTrace: graphResult.trace,
      debugScores: [],
    };
  }

  const queryEmbedding = isValidVector(safeOptions.queryEmbedding)
    ? safeOptions.queryEmbedding
    : null;

  // 2. 计算全量候选的本地多维初筛得分
  const scoredCandidates = safeState.episodic_memories.map((memory) => {
    const useVector =
      queryEmbedding !== null &&
      Array.isArray(memory.embedding) &&
      memory.embedding.length === queryEmbedding.length;

    const memoryText = memory.summary || memory.fuzzySummary;
    const localRelevance = useVector
      ? cleanFloat(clamp(cosineSimilarity(queryEmbedding, memory.embedding), 0, 1, 0))
      : lexicalSimilarity(safeQuery, memoryText, memory.keywords);

    const recency = computeRecencyScore(memory, nowMs);
    const currentStrength = computeMemoryStrength(memory, nowMs);
    const moodCongruence = computeMoodCongruence(safeState.mood, memory.emotionTag);
    const rawGraphAct = graphResult.activatedMemoryIds.get(memory.id) ?? 0;
    const graphBonus = scaleGraphBonus(rawGraphAct);

    const totalScore = cleanFloat(
      clamp(
        weights.wRel * localRelevance +
          weights.wRec * recency +
          weights.wStr * currentStrength +
          weights.wMood * moodCongruence +
          weights.wGraph * graphBonus,
        0,
        1,
        0,
      ),
    );

    return {
      memory,
      currentStrength,
      usedVector: useVector,
      usedRerank: false,
      localRelevance,
      rerankScore: /** @type {number | null} */ (null),
      relevance: localRelevance,
      recency,
      moodCongruence,
      graphBonus,
      totalScore,
    };
  });

  scoredCandidates.sort(
    (a, b) => b.totalScore - a.totalScore || b.currentStrength - a.currentStrength,
  );

  // 3. 可选外部异步 Reranker 精排钩子（抛错或非法结果安全降级到本地得分）
  if (typeof safeOptions.rerankFn === 'function' && safeQuery.length > 0) {
    const toRerank = scoredCandidates.slice(0, rerankMaxCandidates);
    /** @type {RerankCandidateDoc[]} */
    const candidateDocs = toRerank.map((item) => ({
      id: item.memory.id,
      text: item.memory.summary || item.memory.fuzzySummary,
      summary: item.memory.summary,
      fuzzySummary: item.memory.fuzzySummary,
      keywords: item.memory.keywords.slice(),
    }));

    try {
      const rawRerankResult = await safeOptions.rerankFn(safeQuery, candidateDocs);
      const rerankScoreMap = parseRerankScores(rawRerankResult, candidateDocs);

      if (rerankScoreMap.size > 0) {
        for (const candidate of toRerank) {
          const rScore = rerankScoreMap.get(candidate.memory.id);
          if (rScore !== undefined) {
            candidate.rerankScore = rScore;
            candidate.usedRerank = true;
            candidate.relevance = cleanFloat(
              clamp(0.85 * rScore + 0.15 * candidate.localRelevance, 0, 1, rScore),
            );
            candidate.totalScore = cleanFloat(
              clamp(
                weights.wRel * candidate.relevance +
                  weights.wRec * candidate.recency +
                  weights.wStr * candidate.currentStrength +
                  weights.wMood * candidate.moodCongruence +
                  weights.wGraph * candidate.graphBonus,
                0,
                1,
                0,
              ),
            );
          }
        }
        scoredCandidates.sort(
          (a, b) => b.totalScore - a.totalScore || b.currentStrength - a.currentStrength,
        );
      }
    } catch {
      // 精排服务超时/报错时静默安全降级，沿用本地多维得分
    }
  }

  // 4. 三档元记忆门控 + topK 上限控制
  /** @type {RetrievedMemory[]} */
  const clearMemories = [];
  /** @type {RetrievedMemory[]} */
  const fuzzyMemories = [];
  /** @type {DebugScoreEntry[]} */
  const debugScores = [];
  let droppedCount = 0;

  for (const item of scoredCandidates) {
    /** @type {ScoreBreakdown} */
    const scoreBreakdown = {
      relevance: item.relevance,
      localRelevance: item.localRelevance,
      rerankScore: item.rerankScore,
      recency: item.recency,
      strength: item.currentStrength,
      moodCongruence: item.moodCongruence,
      graphBonus: item.graphBonus,
      totalScore: item.totalScore,
      usedVector: item.usedVector,
      usedRerank: item.usedRerank,
    };

    if (item.totalScore < midThreshold) {
      droppedCount += 1;
      debugScores.push({
        id: item.memory.id,
        summary: item.memory.summary,
        tier: 'dropped',
        droppedByTopK: false,
        scores: scoreBreakdown,
      });
      continue;
    }

    const totalAccepted = clearMemories.length + fuzzyMemories.length;
    if (totalAccepted >= topK) {
      droppedCount += 1;
      debugScores.push({
        id: item.memory.id,
        summary: item.memory.summary,
        tier: 'dropped',
        droppedByTopK: true,
        scores: scoreBreakdown,
      });
      continue;
    }

    const isClear =
      item.totalScore >= highThreshold &&
      item.memory.isFuzzed === false &&
      item.currentStrength >= minClearStrength;

    if (isClear) {
      const displayText = item.memory.summary || item.memory.fuzzySummary;
      clearMemories.push({
        ...item.memory,
        keywords: item.memory.keywords.slice(),
        embedding: item.memory.embedding ? item.memory.embedding.slice() : null,
        emotionTag: { ...item.memory.emotionTag },
        strength: item.currentStrength,
        tier: 'clear',
        displayText,
        score: item.totalScore,
        currentStrength: item.currentStrength,
        scoreBreakdown,
      });
      debugScores.push({
        id: item.memory.id,
        summary: item.memory.summary,
        tier: 'clear',
        droppedByTopK: false,
        scores: scoreBreakdown,
      });
    } else {
      const displayText =
        item.memory.fuzzySummary.length > 0
          ? item.memory.fuzzySummary
          : buildFallbackFuzzySummary(item.memory.summary);
      fuzzyMemories.push({
        ...item.memory,
        keywords: item.memory.keywords.slice(),
        embedding: item.memory.embedding ? item.memory.embedding.slice() : null,
        emotionTag: { ...item.memory.emotionTag },
        strength: item.currentStrength,
        tier: 'fuzzy',
        displayText,
        score: item.totalScore,
        currentStrength: item.currentStrength,
        scoreBreakdown,
      });
      debugScores.push({
        id: item.memory.id,
        summary: item.memory.summary,
        tier: 'fuzzy',
        droppedByTopK: false,
        scores: scoreBreakdown,
      });
    }
  }

  return {
    clearMemories,
    fuzzyMemories,
    droppedCount,
    graphTrace: graphResult.trace,
    debugScores,
  };
}
