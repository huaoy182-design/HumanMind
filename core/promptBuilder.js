/**
 * @fileoverview HumanMind v0.3.0 小模型友好型心理潜台词提示词装配器与 Token 估算器。
 *
 * 新增能力：
 * - `estimateTokenCount(text)`：中英混合 BPE 轻量 Token 估算（供调试透视区实时展示）
 * - `[当前内在状态]`：融合 `anger`（怒气）、`energy`（精力）与 `expressiveness`（直率 vs 口是心非/嘴硬）表达基调
 * - `[互动分寸与自知]`：自然融入二阶镜像自我认知（`mirrorCognition`）
 * - `[牢记不穿帮的设定]`：融合静态人设锚点（核心价值观与语言风格底色）及活跃双视角事实
 *
 * 硬性红线：零 DOM / 零宿主全局依赖，纯原生 ESM，锁定隐性记忆绝不泄露，严格满足 <= maxChars。
 */

import { FACT_STATUSES, clamp, normalizeState } from './schema.js';
import { evaluateSuppressedMemories } from './emotionEngine.js';
import { computeInteractionStance } from './dynamicsEngine.js';
import { buildFallbackFuzzySummary, lexicalSimilarity } from './retriever.js';

export const DEFAULT_PROMPT_MAX_CHARS = 900;

const FUZZY_INSTRUCTION =
  '以下记忆已模糊，若提起请用不确定、试探核实的口吻，不要装作记得一清二楚：';

const UNLOCKED_INSTRUCTION = '此刻防线松动，以下藏在心底的念头允许在对话中自然流露：';

/**
 * @typedef {import('./schema.js').HumanMindState} HumanMindState
 * @typedef {import('./schema.js').Fact} Fact
 * @typedef {import('./emotionEngine.js').SuppressedEvaluationResult} SuppressedEvaluationResult
 * @typedef {import('./dynamicsEngine.js').InteractionStanceReport} InteractionStanceReport
 * @typedef {import('./retriever.js').RetrievalResult} RetrievalResult
 *
 * @typedef {Object} PromptBuildInput
 * @property {unknown} state
 * @property {Partial<SuppressedEvaluationResult> | null} [emotionReport]
 * @property {Partial<InteractionStanceReport> | null} [stance]
 * @property {Partial<RetrievalResult> | null} [retrievalResult]
 * @property {string} [queryText]
 * @property {number} [maxChars=900]
 */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeInlineText(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function truncateText(text, limit) {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) return '';
  if (text.length <= safeLimit) return text;
  if (safeLimit === 1) return '…';
  return `${text.slice(0, safeLimit - 1).trimEnd()}…`;
}

/**
 * 估算中英混合文本的近似 LLM Token 数（纯本地零依赖估算，适配主流 BPE 分词器）。
 * @param {unknown} text
 * @returns {number}
 */
export function estimateTokenCount(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return 0;
  }
  const cjkMatches = text.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkText = text.replace(/[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g, ' ');
  const latinWords = nonCjkText.match(/[a-zA-Z0-9_]+/g);
  const latinWordCount = latinWords ? latinWords.length : 0;
  const remainingChars = Math.max(0, text.length - cjkCount - (latinWords ? latinWords.join('').length : 0));

  const estimate = cjkCount * 0.72 + latinWordCount * 1.3 + remainingChars * 0.28;
  return Math.max(1, Math.ceil(estimate));
}

/**
 * 将多维情绪、精力、怒气、抑制防线与外露度转化为自然中文潜台词。
 * @param {HumanMindState} state
 * @param {Partial<SuppressedEvaluationResult>} emotionReport
 * @returns {string}
 */
function describeInnerState(state, emotionReport) {
  const { mood } = state;
  const { expressiveness } = state.self_model.traits;
  const inhibition =
    typeof emotionReport.inhibitionThreshold === 'number' &&
    Number.isFinite(emotionReport.inhibitionThreshold)
      ? clamp(emotionReport.inhibitionThreshold, 0.05, 0.98, mood.lastInhibitionThreshold)
      : mood.lastInhibitionThreshold;

  const isLateNight = Boolean(
    isRecord(emotionReport.breakdown) && emotionReport.breakdown.isLateNight === true,
  );
  const hasUnlocked =
    Array.isArray(emotionReport.unlocked) && emotionReport.unlocked.length > 0;

  let valenceText = '心境大体平静';
  if (mood.valence <= -0.6) {
    valenceText = '心里有些低落压抑';
  } else if (mood.valence <= -0.25) {
    valenceText = '情绪偏闷、略显低沉';
  } else if (mood.valence >= 0.6) {
    valenceText = '心情明朗轻快';
  } else if (mood.valence >= 0.25) {
    valenceText = '心情比较舒展愉快';
  }

  let angerText = '';
  if (mood.anger >= 0.6) {
    angerText = '心头压着明显火气与烦躁，语气容易发冲';
  } else if (mood.anger >= 0.3) {
    angerText = '隐约带着些许不耐烦与闷气';
  }

  let arousalText = '状态相对沉稳';
  if (mood.arousal >= 0.72) {
    arousalText = '情绪波动较大、容易上头';
  } else if (mood.arousal >= 0.48) {
    arousalText = '内心带着几分起伏与在意';
  } else if (mood.arousal <= 0.22) {
    arousalText = '语气偏安静倦怠';
  }

  let vulnText = '';
  if (mood.vulnerability >= 0.6) {
    vulnText = '内心颇为柔软脆弱、容易动容';
  } else if (mood.vulnerability >= 0.35) {
    vulnText = '心底隐约有些软化松动';
  }

  let energyText = '';
  if (mood.energy <= 0.35) {
    energyText = '精神略显疲惫困倦';
  }

  let defenseText = '维持着适度的分寸与克制';
  if (inhibition <= 0.35) {
    const triggerNote =
      mood.anger >= 0.6
        ? '（火气上头难以完全按捺）'
        : isLateNight
          ? '（深夜氛围让心防卸下了不少）'
          : hasUnlocked
            ? '（情绪触动下难以继续压抑真心）'
            : '';
    defenseText = `心理防线明显松动${triggerNote}`;
  } else if (inhibition <= 0.58) {
    defenseText = '防备心较平时缓和，愿意多吐露一点真实感受';
  } else if (inhibition >= 0.75) {
    defenseText = '理性防线较高，习惯克制情绪、保持边界感';
  }

  let styleText = '';
  if (expressiveness <= 0.32) {
    styleText = '表达习惯偏口是心非或嘴硬克制，真心话常藏在轻描淡写后面';
  } else if (expressiveness >= 0.75) {
    styleText = '表达偏直率坦诚，情绪倾向于直接自然地流露';
  }

  const parts = [valenceText];
  if (angerText) parts.push(angerText);
  parts.push(arousalText);
  if (vulnText) parts.push(vulnText);
  if (energyText) parts.push(energyText);
  parts.push(defenseText);
  if (styleText) parts.push(styleText);

  return `${parts.join('，')}。`;
}

function selectActiveFacts(facts, queryText, maxCount) {
  if (!Array.isArray(facts) || facts.length === 0) return [];
  const activeFacts = facts.filter(
    (fact) =>
      fact &&
      fact.status === FACT_STATUSES.ACTIVE &&
      fact.key.length > 0 &&
      fact.value.length > 0,
  );
  if (activeFacts.length === 0) return [];

  const scored = activeFacts.map((fact) => {
    const pairText = `${fact.key} ${fact.value}`;
    const rel = queryText.length > 0 ? lexicalSimilarity(queryText, pairText, [fact.key]) : 0;
    return {
      fact,
      score: rel * 2 + fact.confidence * 0.5,
      updatedAt: fact.updatedAt,
    };
  });
  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return scored.slice(0, maxCount).map((item) => item.fact);
}

function buildActiveFactLines(state, queryText) {
  const selfFacts = selectActiveFacts(state.self_model.facts, queryText, 6);
  const userFacts = selectActiveFacts(state.user_model.facts, queryText, 6);
  const { profile } = state.self_model;

  /** @type {string[]} */
  const lines = [];
  if (profile) {
    const anchorParts = [];
    if (Array.isArray(profile.coreValues) && profile.coreValues.length > 0) {
      anchorParts.push(`底线/价值观：${profile.coreValues.slice(0, 4).join('、')}`);
    }
    if (profile.speechStyle && profile.speechStyle.length > 0) {
      anchorParts.push(`说话底色：${profile.speechStyle}`);
    }
    if (anchorParts.length > 0) {
      lines.push(`人设锚点：${anchorParts.join('；')}`);
    }
  }

  if (selfFacts.length > 0) {
    const pairs = selfFacts.map((f) => `${f.key}：${f.value}`);
    lines.push(`关于自己（勿自相矛盾）：${pairs.join('；')}`);
  }
  if (userFacts.length > 0) {
    const pairs = userFacts.map((f) => `${f.key}：${f.value}`);
    lines.push(`关于对方：${pairs.join('；')}`);
  }
  return lines;
}

function buildSuppressedLines(emotionReport) {
  /** @type {string[]} */
  const lines = [];
  const unlocked = Array.isArray(emotionReport.unlocked) ? emotionReport.unlocked : [];
  const validUnlocked = unlocked
    .map((item) => (isRecord(item) ? normalizeInlineText(item.content) : ''))
    .filter((text) => text.length > 0);

  if (validUnlocked.length > 0) {
    lines.push(`${UNLOCKED_INSTRUCTION}${validUnlocked.map((c) => `「${c}」`).join('；')}`);
  }

  const aftermath = Array.isArray(emotionReport.aftermathHints)
    ? emotionReport.aftermathHints
    : [];
  for (const rawHint of aftermath) {
    const hint = normalizeInlineText(rawHint);
    if (hint.length > 0) {
      lines.push(hint);
    }
  }
  return lines;
}

function buildStanceLines(state, stance) {
  /** @type {string[]} */
  const lines = [];
  /** @type {Set<string>} */
  const seen = new Set();

  const guidance = Array.isArray(stance.guidanceLines) ? stance.guidanceLines : [];
  for (const rawLine of guidance) {
    const line = normalizeInlineText(rawLine);
    if (line.length > 0 && !seen.has(line)) {
      seen.add(line);
      lines.push(`- ${line}`);
    }
  }

  // 二阶镜像自我认知
  const mirror = state.self_model.mirrorCognition;
  if (mirror) {
    const perceived = normalizeInlineText(mirror.perceivedSelfByUser);
    if (perceived.length > 0 && !seen.has(perceived)) {
      seen.add(perceived);
      lines.push(`- 对方眼中的自己：${perceived}`);
    }
    const adaptations = Array.isArray(mirror.observedUserAdaptations)
      ? mirror.observedUserAdaptations.map((s) => normalizeInlineText(s)).filter(Boolean).slice(0, 2)
      : [];
    if (adaptations.length > 0) {
      lines.push(`- 察觉对方的适应：${adaptations.join('；')}`);
    }
  }

  const rules = Array.isArray(state.relationship.interactionRules)
    ? state.relationship.interactionRules
    : [];
  const cleanRules = rules
    .map((r) => normalizeInlineText(r))
    .filter((r) => r.length > 0 && !seen.has(r))
    .slice(0, 2);

  if (cleanRules.length > 0) {
    lines.push(`- 默契约定：${cleanRules.join('；')}`);
  }

  return lines;
}

function buildClearMemoryLines(retrievalResult) {
  const clearList = Array.isArray(retrievalResult.clearMemories)
    ? retrievalResult.clearMemories
    : [];
  /** @type {string[]} */
  const lines = [];
  for (const item of clearList) {
    if (!isRecord(item)) continue;
    const text = normalizeInlineText(item.displayText || item.summary || item.fuzzySummary);
    if (text.length > 0) {
      lines.push(`- ${text}`);
    }
  }
  return lines;
}

function buildFuzzyMemoryBlock(retrievalResult) {
  const fuzzyList = Array.isArray(retrievalResult.fuzzyMemories)
    ? retrievalResult.fuzzyMemories
    : [];
  /** @type {string[]} */
  const items = [];
  for (const item of fuzzyList) {
    if (!isRecord(item)) continue;
    const rawFuzzy = normalizeInlineText(item.displayText || item.fuzzySummary);
    const text =
      rawFuzzy.length > 0
        ? rawFuzzy
        : buildFallbackFuzzySummary(typeof item.summary === 'string' ? item.summary : '');
    if (text.length > 0) {
      items.push(`- ${text}`);
    }
  }
  return {
    prefix: FUZZY_INSTRUCTION,
    items,
  };
}

function fitSectionToBudget(header, lines, maxSectionChars, requiredPrefix = '') {
  if (!Array.isArray(lines) || lines.length === 0 || maxSectionChars <= header.length + 2) {
    return '';
  }

  const baseHead = requiredPrefix.length > 0 ? `${header}\n${requiredPrefix}` : header;
  if (maxSectionChars <= baseHead.length + 2) {
    return '';
  }

  let current = baseHead;
  let addedCount = 0;

  for (const rawLine of lines) {
    const line = normalizeInlineText(rawLine);
    if (line.length === 0) continue;
    const candidate = `${current}\n${line}`;
    if (candidate.length <= maxSectionChars) {
      current = candidate;
      addedCount += 1;
      continue;
    }

    const remainingForLine = maxSectionChars - current.length - 1;
    if (addedCount === 0 && remainingForLine >= 12) {
      const clipped = truncateText(line, remainingForLine);
      if (clipped.length > 0) {
        current = `${current}\n${clipped}`;
        addedCount += 1;
      }
    }
    break;
  }

  return addedCount > 0 ? current : '';
}

/**
 * 装配面向小模型优化的心理潜台词与记忆注入文本，严格受 `maxChars` 字符预算约束。
 *
 * @param {PromptBuildInput} [params={}]
 * @returns {string}
 */
export function buildInjectionPrompt(params = {}) {
  const safeParams = isRecord(params) ? params : {};
  const maxChars = Math.round(clamp(safeParams.maxChars, 1, 32000, DEFAULT_PROMPT_MAX_CHARS));

  const safeState = normalizeState(safeParams.state);
  const queryText = normalizeInlineText(safeParams.queryText || '');

  const emotionReport = isRecord(safeParams.emotionReport)
    ? safeParams.emotionReport
    : evaluateSuppressedMemories(safeState);

  const stance = isRecord(safeParams.stance)
    ? safeParams.stance
    : computeInteractionStance(safeState, safeState.lastSignals, emotionReport);

  const retrievalResult = isRecord(safeParams.retrievalResult)
    ? safeParams.retrievalResult
    : { clearMemories: [], fuzzyMemories: [] };

  const omitEmotionAndStance = safeParams.omitEmotionAndStance === true;

  const innerStateLine = describeInnerState(safeState, emotionReport);
  const suppressedLines = buildSuppressedLines(emotionReport);
  const stanceLines = buildStanceLines(safeState, stance);
  const factLines = buildActiveFactLines(safeState, queryText);
  const clearLines = buildClearMemoryLines(retrievalResult);
  const fuzzyBlock = buildFuzzyMemoryBlock(retrievalResult);

  const orderedSections = omitEmotionAndStance
    ? [
        { header: '[心底压抑的念头]', lines: suppressedLines },
        { header: '[牢记不穿帮的设定]', lines: factLines },
        { header: '[清晰记忆]', lines: clearLines },
        { header: '[模糊记忆]', lines: fuzzyBlock.items, prefix: fuzzyBlock.prefix },
      ]
    : [
        { header: '[当前内在状态]', lines: [innerStateLine] },
        { header: '[心底压抑的念头]', lines: suppressedLines },
        { header: '[互动分寸与自知]', lines: stanceLines },
        { header: '[牢记不穿帮的设定]', lines: factLines },
        { header: '[清晰记忆]', lines: clearLines },
        { header: '[模糊记忆]', lines: fuzzyBlock.items, prefix: fuzzyBlock.prefix },
      ];

  /** @type {string[]} */
  const assembledSections = [];
  let usedChars = 0;

  for (const section of orderedSections) {
    if (section.lines.length === 0) continue;
    const separatorLen = assembledSections.length > 0 ? 1 : 0;
    const remaining = maxChars - usedChars - separatorLen;
    if (remaining <= 0) break;

    const fitted = fitSectionToBudget(
      section.header,
      section.lines,
      remaining,
      section.prefix || '',
    );
    if (fitted.length > 0) {
      assembledSections.push(fitted);
      usedChars += separatorLen + fitted.length;
    }
  }

  let output = assembledSections.join('\n');
  if (!omitEmotionAndStance && output.length === 0 && maxChars > 0) {
    output = truncateText(`[当前内在状态] ${innerStateLine}`, maxChars);
  }
  if (output.length > maxChars) {
    output = truncateText(output, maxChars);
  }

  return output;
}
