/**
 * @fileoverview HumanMind 轻量内存时序知识图谱引擎。
 *
 * 职责：
 * 1. 实体名称规范化与时序三元组写入/强化/互斥废止（upsertEdge）
 * 2. 基于无向邻接表的多跳扩散激活与完整联想路径追踪（spreadActivation）
 *
 * 硬性红线：零 DOM / 零宿主全局依赖，纯原生 ES6 Module，零占位符，防御所有非法输入。
 */

import {
  EDGE_STATUSES,
  FIELD_BOUNDS,
  clamp,
  createGraphEdge,
  normalizeGraphEdge,
} from './schema.js';

/**
 * 扩散激活默认参数。
 * @readonly
 */
export const DEFAULT_SPREAD_OPTIONS = Object.freeze({
  maxHops: 2,
  hopDecay: 0.6,
  minActivation: 0.15,
  minSeedScore: 0.5,
});

const SAME_EDGE_WEIGHT_BOOST = 0.08;
const DEFAULT_NEW_EDGE_WEIGHT = 0.65;
const CJK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const LATIN_WORD_REGEX = /^[a-z0-9_]+$/;
const SINGLE_CHAR_STOPWORDS = new Set([
  '的',
  '了',
  '吗',
  '呢',
  '吧',
  '啊',
  '哦',
  '嗯',
  '呀',
  '在',
  '是',
  '有',
  '和',
  '与',
  '也',
  '都',
  '很',
  '就',
  '还',
  '这',
  '那',
]);

/**
 * @typedef {import('./schema.js').GraphEdge} GraphEdge
 *
 * @typedef {Object} UpsertEdgeInput
 * @property {string} source - 头实体
 * @property {string} relation - 关系谓词
 * @property {string} target - 尾实体
 * @property {string | null} [memoryId=null] - 关联的情景记忆 ID
 * @property {number} [weight] - 关系权重 [0, 1]
 * @property {number} [now] - 可选当前时间戳（ms）
 * @property {boolean} [exclusive=false] - 是否为互斥状态型关系（同 source+relation 的旧不同 target 将置为 outdated）
 *
 * @typedef {Object} SpreadActivationOptions
 * @property {number} [maxHops=2] - 最大扩散跳数（裁剪至 [0, 6]）
 * @property {number} [hopDecay=0.6] - 每跳衰减系数（裁剪至 [0.05, 0.99]）
 * @property {number} [minActivation=0.15] - 最低有效激活阈值（裁剪至 [0.01, 1]）
 * @property {number} [minSeedScore=0.5] - 种子节点匹配最低得分（裁剪至 [0.1, 1]）
 * @property {string[]} [keywords] - 可选附加查询关键词列表
 *
 * @typedef {Object} ActivationTraceStep
 * @property {number} hop - 当前跳数（从 1 开始）
 * @property {string} from - 起点实体
 * @property {string} relation - 经过的关系谓词
 * @property {string} to - 终点实体
 * @property {string} edgeId - 经过的图谱边 ID
 * @property {string | null} memoryId - 该边关联的情景记忆 ID
 * @property {number} activation - 到达该节点/边时的激活强度 [0, 1]
 * @property {string[]} path - 从种子节点出发的完整联想路径序列
 *
 * @typedef {Object} SpreadActivationResult
 * @property {Array<{ node: string, score: number }>} seedNodes - 命中的初始种子实体
 * @property {Map<string, number>} activatedNodes - 全部被激活实体及其最高激活分
 * @property {Map<string, number>} activatedMemoryIds - 被激活情景记忆 ID 到综合激活分的映射
 * @property {ActivationTraceStep[]} trace - 完整多跳扩散联想轨迹
 */

/**
 * 保留 6 位有效小数精度，消除浮点误差。
 * @param {number} value
 * @returns {number}
 */
function cleanFloat(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 判断值是否为普通对象。
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 解析安全时间戳（ms），兼容 Date、毫秒数值与 ISO 日期字符串。
 * @param {unknown} value
 * @returns {number}
 */
function resolveTimestamp(value) {
  if (value instanceof Date && Number.isFinite(value.getTime()) && value.getTime() >= 0) {
    return Math.floor(value.getTime());
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return Date.now();
}

/**
 * 标准化图谱实体与关系名：去除首尾空白、折叠内部空白并转为小写。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeEntityName(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * 检测规范化实体名在查询文本中的紧凑有序子序列匹配度。
 * 通用适配中文修饰语插入现象（例如实体 "下雨" 匹配 "下大雨" / "下了场雨"，
 * 实体 "白鞋" 匹配 "白色运动鞋"），通过限制相邻字符最大间隔避免远距误匹配。
 *
 * @param {string} entity - 规范化后的实体文本（长度 >= 2）
 * @param {string} query - 规范化后的查询文本
 * @param {number} [maxCharGap=2] - 相邻匹配字符间允许的最大间隔字符数
 * @returns {number} 匹配得分 [0, 1]，未命中返回 0
 */
export function matchOrderedSubsequence(entity, query, maxCharGap = 2) {
  if (entity.length < 2 || query.length < entity.length) {
    return 0;
  }
  // 仅对包含非拉丁字符（如中文/日文）的实体启用字符级紧凑子序列匹配，避免英文短词误匹配
  if (!CJK_REGEX.test(entity)) {
    return 0;
  }

  const chars = Array.from(entity);
  const queryChars = Array.from(query);
  const maxSpan = chars.length + Math.min(3, (chars.length - 1) * maxCharGap);
  let bestScore = 0;

  for (let start = 0; start < queryChars.length; start += 1) {
    if (queryChars[start] !== chars[0]) {
      continue;
    }

    let prevIdx = start;
    let matchedAll = true;
    for (let k = 1; k < chars.length; k += 1) {
      let foundIdx = -1;
      const searchEnd = Math.min(queryChars.length - 1, prevIdx + 1 + maxCharGap);
      for (let j = prevIdx + 1; j <= searchEnd; j += 1) {
        if (queryChars[j] === chars[k]) {
          foundIdx = j;
          break;
        }
      }
      if (foundIdx === -1) {
        matchedAll = false;
        break;
      }
      prevIdx = foundIdx;
    }

    if (matchedAll) {
      const span = prevIdx - start + 1;
      if (span <= maxSpan) {
        const density = chars.length / span; // 连续命中为 1.0，插 1 字为 0.667，插 2 字为 0.5
        const score = clamp(0.55 + 0.35 * density, 0, 0.9, 0);
        if (score > bestScore) {
          bestScore = score;
        }
      }
    }
  }

  return cleanFloat(bestScore);
}

/**
 * 判断英文/数字实体是否以完整词边界或合理子串出现在查询中。
 * @param {string} entity
 * @param {string} query
 * @returns {boolean}
 */
function matchesLatinEntity(entity, query) {
  if (entity.length === 0 || query.length === 0) {
    return false;
  }
  if (entity.length <= 2) {
    const escaped = entity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`).test(query);
  }
  return query.includes(entity);
}

/**
 * 计算单个图谱节点与查询文本（及可选关键词）之间的种子匹配得分 [0, 1]。
 * @param {string} node - 已规范化的图谱实体名
 * @param {string} normalizedQuery - 已规范化的查询文本
 * @param {string[]} normalizedKeywords - 已规范化的附加查询关键词
 * @returns {number}
 */
function scoreSeedNodeMatch(node, normalizedQuery, normalizedKeywords) {
  if (node.length === 0) {
    return 0;
  }

  let bestScore = 0;

  if (normalizedQuery.length > 0) {
    if (LATIN_WORD_REGEX.test(node)) {
      if (matchesLatinEntity(node, normalizedQuery)) {
        bestScore = Math.max(bestScore, 1.0);
      } else if (normalizedQuery.length >= 3 && node.includes(normalizedQuery)) {
        bestScore = Math.max(bestScore, 0.8);
      }
    } else if (node.length === 1) {
      if (
        CJK_REGEX.test(node) &&
        !SINGLE_CHAR_STOPWORDS.has(node) &&
        normalizedQuery.includes(node)
      ) {
        bestScore = Math.max(bestScore, 0.65);
      }
    } else {
      if (normalizedQuery.includes(node)) {
        bestScore = Math.max(bestScore, 1.0);
      } else if (normalizedQuery.length >= 2 && node.includes(normalizedQuery)) {
        bestScore = Math.max(bestScore, 0.85);
      } else {
        const subseqScore = matchOrderedSubsequence(node, normalizedQuery, 2);
        bestScore = Math.max(bestScore, subseqScore);
      }
    }
  }

  for (const kw of normalizedKeywords) {
    if (kw.length === 0) {
      continue;
    }
    if (kw === node) {
      bestScore = Math.max(bestScore, 1.0);
    } else if (node.length >= 2 && kw.includes(node)) {
      bestScore = Math.max(bestScore, 0.9);
    } else if (kw.length >= 2 && node.includes(kw)) {
      bestScore = Math.max(bestScore, 0.85);
    } else if (node.length >= 2) {
      bestScore = Math.max(bestScore, matchOrderedSubsequence(node, kw, 2));
    }
  }

  return cleanFloat(clamp(bestScore, 0, 1, 0));
}

/**
 * 向时序知识图谱写入或更新三元组（直接操作传入的 edges 数组并返回该数组）。
 * - 标准化 `source`、`relation`、`target`（去空白、小写归一）；任一为空则安全忽略。
 * - 若已存在完全相同的 `active` 边：刷新 `updatedAt`、温和增强 `weight`，并在传入非空 `memoryId` 时更新溯源。
 * - 若 `exclusive: true` 且存在相同 `(source, relation)` 但不同 `target` 的 `active` 边：
 *   将旧边标记为 `status: 'outdated'` 并保留历史记录，再插入新边。
 *
 * @param {GraphEdge[]} edges - `state.graph_edges` 数组
 * @param {UpsertEdgeInput} edgeInput - 待写入的三元组信息
 * @returns {GraphEdge[]} 更新后的图谱边数组
 */
export function upsertEdge(edges, edgeInput) {
  const targetEdges = Array.isArray(edges) ? edges : [];
  if (!isRecord(edgeInput)) {
    return targetEdges;
  }

  const source = normalizeEntityName(edgeInput.source);
  const relation = normalizeEntityName(edgeInput.relation);
  const target = normalizeEntityName(edgeInput.target);
  if (source.length === 0 || relation.length === 0 || target.length === 0) {
    return targetEdges;
  }

  const now = resolveTimestamp(edgeInput.now);
  const exclusive = edgeInput.exclusive === true;
  const hasExplicitWeight =
    typeof edgeInput.weight === 'number' && Number.isFinite(edgeInput.weight);
  const incomingWeight = hasExplicitWeight
    ? clamp(edgeInput.weight, FIELD_BOUNDS.weight.min, FIELD_BOUNDS.weight.max, DEFAULT_NEW_EDGE_WEIGHT)
    : DEFAULT_NEW_EDGE_WEIGHT;
  const incomingMemoryId =
    typeof edgeInput.memoryId === 'string' && edgeInput.memoryId.trim().length > 0
      ? edgeInput.memoryId.trim()
      : null;

  /** @type {GraphEdge | null} */
  let exactActiveEdge = null;
  /** @type {GraphEdge[]} */
  const conflictingActiveEdges = [];

  for (let i = 0; i < targetEdges.length; i += 1) {
    const rawEdge = targetEdges[i];
    if (!isRecord(rawEdge)) {
      continue;
    }
    const edgeStatus =
      typeof rawEdge.status === 'string' ? rawEdge.status.trim() : EDGE_STATUSES.ACTIVE;
    if (edgeStatus !== EDGE_STATUSES.ACTIVE) {
      continue;
    }

    const eSource = normalizeEntityName(rawEdge.source);
    const eRelation = normalizeEntityName(rawEdge.relation);
    const eTarget = normalizeEntityName(rawEdge.target);

    if (eSource === source && eRelation === relation) {
      if (eTarget === target) {
        exactActiveEdge = /** @type {GraphEdge} */ (rawEdge);
        break;
      }
      if (exclusive) {
        conflictingActiveEdges.push(/** @type {GraphEdge} */ (rawEdge));
      }
    }
  }

  if (exactActiveEdge !== null) {
    const baseWeight = clamp(
      exactActiveEdge.weight,
      FIELD_BOUNDS.weight.min,
      FIELD_BOUNDS.weight.max,
      0.5,
    );
    const boostedWeight = clamp(
      Math.max(baseWeight + SAME_EDGE_WEIGHT_BOOST, hasExplicitWeight ? incomingWeight : 0),
      FIELD_BOUNDS.weight.min,
      FIELD_BOUNDS.weight.max,
      baseWeight,
    );
    exactActiveEdge.source = source;
    exactActiveEdge.relation = relation;
    exactActiveEdge.target = target;
    exactActiveEdge.weight = cleanFloat(boostedWeight);
    exactActiveEdge.updatedAt = Math.max(
      typeof exactActiveEdge.createdAt === 'number' && Number.isFinite(exactActiveEdge.createdAt)
        ? exactActiveEdge.createdAt
        : now,
      now,
    );
    if (incomingMemoryId !== null) {
      exactActiveEdge.memoryId = incomingMemoryId;
    }
    return targetEdges;
  }

  if (exclusive && conflictingActiveEdges.length > 0) {
    for (const oldEdge of conflictingActiveEdges) {
      oldEdge.status = EDGE_STATUSES.OUTDATED;
      oldEdge.updatedAt = Math.max(
        typeof oldEdge.createdAt === 'number' && Number.isFinite(oldEdge.createdAt)
          ? oldEdge.createdAt
          : now,
        now,
      );
    }
  }

  const newEdge = createGraphEdge(
    {
      source,
      relation,
      target,
      status: EDGE_STATUSES.ACTIVE,
      weight: cleanFloat(incomingWeight),
      memoryId: incomingMemoryId,
      createdAt: now,
      updatedAt: now,
    },
    { now },
  );
  targetEdges.push(newEdge);

  return targetEdges;
}

/**
 * 合并记忆激活分：保留高分并在多条关联边共同指向同一记忆时给予温和累积强化。
 * @param {Map<string, number>} memoryMap
 * @param {string | null} memoryId
 * @param {number} activation
 */
function recordMemoryActivation(memoryMap, memoryId, activation) {
  if (typeof memoryId !== 'string' || memoryId.length === 0) {
    return;
  }
  const safeScore = cleanFloat(clamp(activation, 0, 1, 0));
  if (safeScore <= 0) {
    return;
  }
  const prev = memoryMap.get(memoryId);
  if (prev === undefined) {
    memoryMap.set(memoryId, safeScore);
  } else {
    const merged = clamp(
      Math.max(prev, safeScore) + 0.15 * Math.min(prev, safeScore),
      0,
      1,
      Math.max(prev, safeScore),
    );
    memoryMap.set(memoryId, cleanFloat(merged));
  }
}

/**
 * 沿活跃时序图谱的无向邻接表执行 1~N 跳扩散激活（带路径防环）。
 * - 仅遍历 `status === 'active'` 的活跃边，自动跳过已废止的 `outdated` 历史边。
 * - 支持中文精确子串、紧凑有序子序列（如 "下雨" 命中 "外面突然下大雨了"）与关键词匹配。
 * - 返回完整激活节点、关联情景记忆得分 Map 及可追溯的多跳联想路径 `trace`。
 *
 * @param {unknown} edges - 图谱边数组（通常为 `state.graph_edges`）
 * @param {unknown} queryText - 当前查询或用户输入文本
 * @param {SpreadActivationOptions} [options] - 扩散超参数
 * @returns {SpreadActivationResult}
 */
export function spreadActivation(edges, queryText, options = {}) {
  const safeOptions = isRecord(options) ? options : {};
  const maxHops = Math.round(
    clamp(safeOptions.maxHops, 0, 6, DEFAULT_SPREAD_OPTIONS.maxHops),
  );
  const hopDecay = clamp(
    safeOptions.hopDecay,
    0.05,
    0.99,
    DEFAULT_SPREAD_OPTIONS.hopDecay,
  );
  const minActivation = clamp(
    safeOptions.minActivation,
    0.01,
    1,
    DEFAULT_SPREAD_OPTIONS.minActivation,
  );
  const minSeedScore = clamp(
    safeOptions.minSeedScore,
    0.1,
    1,
    DEFAULT_SPREAD_OPTIONS.minSeedScore,
  );

  const normalizedQuery = normalizeEntityName(queryText);
  /** @type {string[]} */
  const normalizedKeywords = Array.isArray(safeOptions.keywords)
    ? safeOptions.keywords
        .map((kw) => normalizeEntityName(kw))
        .filter((kw) => kw.length > 0)
    : [];

  /** @type {Map<string, number>} */
  const activatedNodes = new Map();
  /** @type {Map<string, number>} */
  const activatedMemoryIds = new Map();
  /** @type {ActivationTraceStep[]} */
  const trace = [];
  /** @type {Array<{ node: string, score: number }>} */
  const seedNodes = [];

  if (
    !Array.isArray(edges) ||
    edges.length === 0 ||
    (normalizedQuery.length === 0 && normalizedKeywords.length === 0)
  ) {
    return { seedNodes, activatedNodes, activatedMemoryIds, trace };
  }

  // 1. 仅使用 active 边构建无向邻接表
  /** @type {Map<string, Array<{ neighbor: string, relation: string, weight: number, edgeId: string, memoryId: string | null }>>} */
  const adjacency = new Map();
  /** @type {Set<string>} */
  const activeNodeSet = new Set();

  for (const rawEdge of edges) {
    if (!isRecord(rawEdge)) {
      continue;
    }
    const edge = normalizeGraphEdge(rawEdge);
    if (edge.status !== EDGE_STATUSES.ACTIVE) {
      continue;
    }
    const src = normalizeEntityName(edge.source);
    const rel = normalizeEntityName(edge.relation);
    const dst = normalizeEntityName(edge.target);
    if (src.length === 0 || rel.length === 0 || dst.length === 0) {
      continue;
    }

    activeNodeSet.add(src);
    activeNodeSet.add(dst);

    if (!adjacency.has(src)) {
      adjacency.set(src, []);
    }
    if (!adjacency.has(dst)) {
      adjacency.set(dst, []);
    }

    adjacency.get(src).push({
      neighbor: dst,
      relation: rel,
      weight: edge.weight,
      edgeId: edge.id,
      memoryId: edge.memoryId,
    });
    if (src !== dst) {
      adjacency.get(dst).push({
        neighbor: src,
        relation: rel,
        weight: edge.weight,
        edgeId: edge.id,
        memoryId: edge.memoryId,
      });
    }
  }

  if (activeNodeSet.size === 0) {
    return { seedNodes, activatedNodes, activatedMemoryIds, trace };
  }

  // 2. 匹配初始种子节点
  /** @type {Array<{ node: string, hop: number, activation: number, path: string[], visited: Set<string> }>} */
  const queue = [];

  for (const node of activeNodeSet) {
    const score = scoreSeedNodeMatch(node, normalizedQuery, normalizedKeywords);
    if (score >= minSeedScore && score >= minActivation) {
      seedNodes.push({ node, score });
      activatedNodes.set(node, score);
      queue.push({
        node,
        hop: 0,
        activation: score,
        path: [node],
        visited: new Set([node]),
      });
    }
  }

  seedNodes.sort((a, b) => b.score - a.score);
  queue.sort((a, b) => b.activation - a.activation);

  if (queue.length === 0) {
    return { seedNodes, activatedNodes, activatedMemoryIds, trace };
  }

  // 若 maxHops === 0，仍收集直接挂接在种子节点上的边记忆
  if (maxHops === 0) {
    for (const seed of seedNodes) {
      const incident = adjacency.get(seed.node) || [];
      for (const link of incident) {
        const weightFactor = 0.65 + 0.35 * link.weight;
        const score = cleanFloat(clamp(seed.score * weightFactor, 0, 1, 0));
        if (score >= minActivation) {
          recordMemoryActivation(activatedMemoryIds, link.memoryId, score);
        }
      }
    }
    return { seedNodes, activatedNodes, activatedMemoryIds, trace };
  }

  // 3. 广度优先多跳扩散（每条路径自带 visited 集合防环，避免重复无效扩张）
  /** @type {Set<string>} */
  const expandedStepKeys = new Set();

  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;

    if (current.hop >= maxHops) {
      continue;
    }

    const neighbors = adjacency.get(current.node) || [];
    for (const link of neighbors) {
      if (current.visited.has(link.neighbor)) {
        continue;
      }

      // 边权重采用温和调制因子 [0.65, 1.0]，确保默认权重 0.5 的关系在 2 跳内依然具备有效穿透力
      const weightFactor = 0.65 + 0.35 * link.weight;
      const nextActivation = cleanFloat(
        clamp(current.activation * hopDecay * weightFactor, 0, 1, 0),
      );

      if (nextActivation < minActivation) {
        continue;
      }

      const nextHop = current.hop + 1;
      const nextPath = [...current.path, link.relation, link.neighbor];
      const stepKey = `${nextHop}:${current.node}->${link.edgeId}->${link.neighbor}`;
      if (expandedStepKeys.has(stepKey)) {
        continue;
      }
      expandedStepKeys.add(stepKey);

      trace.push({
        hop: nextHop,
        from: current.node,
        relation: link.relation,
        to: link.neighbor,
        edgeId: link.edgeId,
        memoryId: link.memoryId,
        activation: nextActivation,
        path: nextPath,
      });

      recordMemoryActivation(activatedMemoryIds, link.memoryId, nextActivation);

      const prevNodeScore = activatedNodes.get(link.neighbor) ?? 0;
      if (nextActivation > prevNodeScore) {
        activatedNodes.set(link.neighbor, nextActivation);
      }

      if (nextHop < maxHops) {
        const nextVisited = new Set(current.visited);
        nextVisited.add(link.neighbor);
        queue.push({
          node: link.neighbor,
          hop: nextHop,
          activation: nextActivation,
          path: nextPath,
          visited: nextVisited,
        });
      }
    }
  }

  // 按激活强度降序整理轨迹，便于调试与提示词解释
  trace.sort((a, b) => b.activation - a.activation || a.hop - b.hop);

  return {
    seedNodes,
    activatedNodes,
    activatedMemoryIds,
    trace,
  };
}
