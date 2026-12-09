import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EDGE_STATUSES,
  createDefaultState,
  createEpisodicMemory,
} from '../core/schema.js';
import {
  normalizeEntityName,
  spreadActivation,
  upsertEdge,
} from '../core/graphStore.js';
import {
  STRENGTH_BOUNDS,
  computeEffectiveHalfLifeDays,
  computeMemoryStrength,
  findMemoriesNeedingFuzz,
  reinforceMemory,
} from '../core/decayEngine.js';
import {
  buildFallbackFuzzySummary,
  computeMoodCongruence,
  cosineSimilarity,
  lexicalSimilarity,
  retrieveMemories,
} from '../core/retriever.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const MS_PER_DAY = 86400000;

describe('Phase 2: 架构红线守卫', () => {
  it('graphStore.js / decayEngine.js / retriever.js 严禁引用宿主全局对象及占位符标记', () => {
    for (const relPath of [
      'core/graphStore.js',
      'core/decayEngine.js',
      'core/retriever.js',
    ]) {
      const source = readFileSync(resolve(ROOT_DIR, relPath), 'utf8');
      expect(source).not.toMatch(
        /\b(window|document|indexedDB|IndexedDB|localStorage|SillyTavern)\b/,
      );
      expect(source).not.toMatch(/\/\/\s*(TODO|FIXME|simplified|implement later)/i);
    }
  });
});

describe('Phase 2: 时序知识图谱（core/graphStore.js）', () => {
  it('upsertEdge 应规范化实体名、强化重复边、互斥废止旧状态边且避免图遍历激活过时边', () => {
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0);
    const t1 = t0 + 3600000;
    const t2 = t1 + 3600000;
    const edges = [];

    // 写入与空白/大小写规范化
    upsertEdge(edges, {
      source: '  User ',
      relation: ' Lives_In ',
      target: '  Tokyo ',
      memoryId: 'mem_old_city',
      weight: 0.6,
      now: t0,
      exclusive: true,
    });
    expect(edges).toHaveLength(1);
    expect(edges[0].source).toBe('user');
    expect(edges[0].relation).toBe('lives_in');
    expect(edges[0].target).toBe('tokyo');
    expect(edges[0].status).toBe(EDGE_STATUSES.ACTIVE);

    // 写入完全相同三元组：不新增边，刷新 updatedAt 并小幅增强 weight
    upsertEdge(edges, {
      source: 'USER',
      relation: 'lives_in',
      target: 'tokyo',
      now: t1,
    });
    expect(edges).toHaveLength(1);
    expect(edges[0].weight).toBeGreaterThan(0.6);
    expect(edges[0].updatedAt).toBe(t1);

    // exclusive 互斥更新：旧 target 置为 outdated，新 target 成为 active
    upsertEdge(edges, {
      source: 'user',
      relation: 'lives_in',
      target: 'Kyoto',
      memoryId: 'mem_new_city',
      weight: 0.75,
      now: t2,
      exclusive: true,
    });
    expect(edges).toHaveLength(2);
    expect(edges[0].status).toBe(EDGE_STATUSES.OUTDATED);
    expect(edges[0].updatedAt).toBe(t2);
    expect(edges[1].target).toBe('kyoto');
    expect(edges[1].status).toBe(EDGE_STATUSES.ACTIVE);

    // 扩散激活绝不走 outdated 边
    const spread = spreadActivation(edges, '最近在 tokyo 怎么样');
    expect(spread.activatedMemoryIds.has('mem_old_city')).toBe(false);
    expect(normalizeEntityName('  Hello   World ')).toBe('hello world');
  });

  it('关键场景：2 跳图谱扩散应从"外面突然下大雨了"召回"新买的白鞋"记忆并附带完整 trace', async () => {
    const now = Date.UTC(2026, 4, 10, 15, 0, 0);
    const state = createDefaultState({ now });

    state.episodic_memories = [
      createEpisodicMemory(
        {
          id: 'mem_white_shoes',
          summary: '用户前天很开心地新买了一双白鞋',
          keywords: ['白鞋', '新鞋'],
          emotionTag: { valence: 0.3, arousal: 0.45 },
          importance: 0.65,
          strength: 0.95,
          createdAt: now - 1 * MS_PER_DAY,
          lastRecalledAt: now - 1 * MS_PER_DAY,
        },
        { now },
      ),
      createEpisodicMemory(
        {
          id: 'mem_unrelated',
          summary: '上周讨论过公司楼下的拉面馆味道一般',
          keywords: ['拉面', '午餐'],
          emotionTag: { valence: 0.0, arousal: 0.3 },
          importance: 0.5,
          strength: 0.95,
          createdAt: now - 1 * MS_PER_DAY,
          lastRecalledAt: now - 1 * MS_PER_DAY,
        },
        { now },
      ),
    ];

    // 故意仅将 mem_white_shoes 挂在第 2 跳边 (用户, 买了, 白鞋) 上，严格验证 2 跳穿透能力
    upsertEdge(state.graph_edges, {
      source: '用户',
      relation: '买了',
      target: '白鞋',
      memoryId: 'mem_white_shoes',
      weight: 0.85,
      now,
    });
    upsertEdge(state.graph_edges, {
      source: '白鞋',
      relation: '怕',
      target: '下雨',
      memoryId: null,
      weight: 0.85,
      now,
    });

    // 1. 直接验证图谱扩散激活
    const activation = spreadActivation(state.graph_edges, '外面突然下大雨了', {
      maxHops: 2,
      hopDecay: 0.6,
      minActivation: 0.15,
    });

    expect(activation.seedNodes.some((s) => s.node === '下雨')).toBe(true);
    expect(activation.activatedNodes.has('白鞋')).toBe(true);
    expect(activation.activatedNodes.has('用户')).toBe(true);
    expect(activation.activatedMemoryIds.has('mem_white_shoes')).toBe(true);
    expect(activation.activatedMemoryIds.get('mem_white_shoes')).toBeGreaterThanOrEqual(0.15);

    const twoHopTrace = activation.trace.find(
      (step) => step.hop === 2 && step.memoryId === 'mem_white_shoes',
    );
    expect(twoHopTrace).toBeDefined();
    expect(twoHopTrace.path).toEqual(['下雨', '怕', '白鞋', '买了', '用户']);

    // 2. 端到端混合检索验证：零字面重叠的"新买的白鞋"被召回且附带 graphTrace，无关记忆被丢弃
    const retrieval = await retrieveMemories(state, '外面突然下大雨了', { now });
    expect(retrieval.clearMemories.map((m) => m.id)).toContain('mem_white_shoes');
    expect(retrieval.clearMemories.map((m) => m.id)).not.toContain('mem_unrelated');
    expect(retrieval.droppedCount).toBeGreaterThanOrEqual(1);
    expect(retrieval.graphTrace.length).toBeGreaterThanOrEqual(2);
    expect(
      retrieval.graphTrace.some(
        (step) => step.hop === 2 && step.path.join('->') === '下雨->怕->白鞋->买了->用户',
      ),
    ).toBe(true);
  });

  it('带环图谱扩散应具备防环保护，安全收敛不死循环', () => {
    const now = Date.UTC(2026, 4, 10, 12, 0, 0);
    const cyclicEdges = [];
    upsertEdge(cyclicEdges, { source: '节点甲', relation: '关联', target: '节点乙', memoryId: 'm1', now });
    upsertEdge(cyclicEdges, { source: '节点乙', relation: '关联', target: '节点丙', memoryId: 'm2', now });
    upsertEdge(cyclicEdges, { source: '节点丙', relation: '关联', target: '节点甲', memoryId: 'm3', now });

    const res = spreadActivation(cyclicEdges, '关于节点甲的事情', { maxHops: 4 });
    expect(res.activatedNodes.has('节点乙')).toBe(true);
    expect(res.activatedNodes.has('节点丙')).toBe(true);
    // 任意路径都不应出现重复节点环
    for (const step of res.trace) {
      const nodesInPath = step.path.filter((_, idx) => idx % 2 === 0);
      expect(new Set(nodesInPath).size).toBe(nodesInPath.length);
    }
  });
});

describe('Phase 2: 生物遗忘曲线与提取强化（core/decayEngine.js）', () => {
  it('关键场景：14 天后高 arousal=0.9 保持 clearMemories，低 arousal=0.1 衰减进入 fuzzyMemories 并被标记待模糊化', async () => {
    const createdAt = Date.UTC(2026, 4, 1, 12, 0, 0);
    const after14Days = createdAt + 14 * MS_PER_DAY;

    const highArousalMem = createEpisodicMemory(
      {
        id: 'mem_high_arousal',
        summary: '2026年5月1日晚上10点一起在海边烟花下许愿',
        fuzzySummary: '',
        keywords: ['海边', '烟花', '许愿'],
        emotionTag: { valence: 0.25, arousal: 0.9 },
        importance: 0.5,
        strength: 1.0,
        recallCount: 0,
        createdAt,
        lastRecalledAt: createdAt,
      },
      { now: createdAt },
    );

    const lowArousalMem = createEpisodicMemory(
      {
        id: 'mem_low_arousal',
        summary: '2026年5月1日下午3点去海边散步看了烟花海报',
        fuzzySummary: '',
        keywords: ['海边', '烟花', '散步'],
        emotionTag: { valence: 0.25, arousal: 0.1 },
        importance: 0.5,
        strength: 1.0,
        recallCount: 0,
        createdAt,
        lastRecalledAt: createdAt,
      },
      { now: createdAt },
    );

    // 1. 杏仁核情绪唤醒半衰期与强度断言
    expect(computeEffectiveHalfLifeDays(highArousalMem)).toBeGreaterThan(
      computeEffectiveHalfLifeDays(lowArousalMem) * 3,
    );

    const highStrength = computeMemoryStrength(highArousalMem, after14Days);
    const lowStrength = computeMemoryStrength(lowArousalMem, after14Days);
    expect(highStrength).toBeGreaterThanOrEqual(0.5);
    expect(lowStrength).toBeLessThan(0.35);
    expect(lowStrength).toBeGreaterThanOrEqual(STRENGTH_BOUNDS.min);

    // 2. 待模糊化筛选断言
    const needingFuzz = findMemoriesNeedingFuzz([highArousalMem, lowArousalMem], after14Days, 0.35);
    expect(needingFuzz.map((m) => m.id)).toEqual(['mem_low_arousal']);

    // 3. 混合检索三档门控断言
    const state = createDefaultState({ now: after14Days });
    state.mood.valence = 0.25;
    state.mood.arousal = 0.5;
    state.episodic_memories = [highArousalMem, lowArousalMem];

    const retrieval = await retrieveMemories(state, '上次在海边看烟花那件事', {
      now: after14Days,
    });

    expect(retrieval.clearMemories.map((m) => m.id)).toContain('mem_high_arousal');
    expect(retrieval.clearMemories.map((m) => m.id)).not.toContain('mem_low_arousal');
    expect(retrieval.fuzzyMemories.map((m) => m.id)).toContain('mem_low_arousal');

    // 当 fuzzySummary 为空时自动生成去除了具体日期/数字的模糊版
    const fuzzyItem = retrieval.fuzzyMemories.find((m) => m.id === 'mem_low_arousal');
    expect(fuzzyItem.displayText).toMatch(/^隐约记得/);
    expect(fuzzyItem.displayText).not.toMatch(/2026|5月1日|3点/);
  });

  it('reinforceMemory 应递增 recallCount、更新 lastRecalledAt、回升强度并拉长后续半衰期', () => {
    const t0 = Date.UTC(2026, 4, 1, 8, 0, 0);
    const t7 = t0 + 7 * MS_PER_DAY;
    const t21 = t7 + 14 * MS_PER_DAY;

    const original = createEpisodicMemory(
      {
        id: 'mem_rehearse',
        summary: '约定周末去植物园',
        emotionTag: { valence: 0.3, arousal: 0.15 },
        importance: 0.5,
        strength: 1.0,
        recallCount: 0,
        createdAt: t0,
        lastRecalledAt: t0,
      },
      { now: t0 },
    );

    const decayedBefore = computeMemoryStrength(original, t7);
    const reinforced = reinforceMemory(original, t7);

    expect(original.recallCount).toBe(0); // 不修改原对象
    expect(reinforced.recallCount).toBe(1);
    expect(reinforced.lastRecalledAt).toBe(t7);
    expect(reinforced.strength).toBeGreaterThan(decayedBefore);
    expect(computeEffectiveHalfLifeDays(reinforced)).toBeGreaterThan(
      computeEffectiveHalfLifeDays(original),
    );
    expect(computeMemoryStrength(reinforced, t21)).toBeGreaterThan(
      computeMemoryStrength(original, t21),
    );
  });
});

describe('Phase 2: 心境一致检索、双通道相似度与 Reranker 降级（core/retriever.js）', () => {
  it('关键场景：心境一致检索（valence=-0.8）时，低落相关记忆得分显著高于同等字面相似度的开心记忆', async () => {
    const now = Date.UTC(2026, 4, 10, 22, 0, 0);
    const state = createDefaultState({ now });
    state.mood.valence = -0.8;
    state.mood.arousal = 0.4;

    // 两条记忆与查询词面相似度完全一致，仅 emotionTag 极性相反
    const sharedText = '那天深夜坐在窗边聊天聊到很晚';
    const sharedKeywords = ['深夜', '窗边', '聊天'];

    const sadMem = createEpisodicMemory(
      {
        id: 'mem_sad_comfort',
        summary: sharedText,
        keywords: sharedKeywords,
        emotionTag: { valence: -0.78, arousal: 0.42 },
        importance: 0.6,
        strength: 0.9,
        createdAt: now - 2 * MS_PER_DAY,
        lastRecalledAt: now - 2 * MS_PER_DAY,
      },
      { now },
    );

    const happyMem = createEpisodicMemory(
      {
        id: 'mem_happy_chat',
        summary: sharedText,
        keywords: sharedKeywords,
        emotionTag: { valence: 0.85, arousal: 0.72 },
        importance: 0.6,
        strength: 0.9,
        createdAt: now - 2 * MS_PER_DAY,
        lastRecalledAt: now - 2 * MS_PER_DAY,
      },
      { now },
    );

    state.episodic_memories = [happyMem, sadMem]; // 故意把开心记忆放在前面

    const retrieval = await retrieveMemories(state, '深夜坐在窗边聊天', { now });
    const sadDebug = retrieval.debugScores.find((d) => d.id === 'mem_sad_comfort');
    const happyDebug = retrieval.debugScores.find((d) => d.id === 'mem_happy_chat');

    expect(sadDebug.scores.localRelevance).toBeCloseTo(happyDebug.scores.localRelevance, 6);
    expect(sadDebug.scores.moodCongruence).toBeGreaterThan(happyDebug.scores.moodCongruence + 0.5);
    expect(sadDebug.scores.totalScore).toBeGreaterThan(happyDebug.scores.totalScore + 0.06);
    expect(retrieval.debugScores[0].id).toBe('mem_sad_comfort');
    expect(retrieval.clearMemories[0].id).toBe('mem_sad_comfort');
    expect(computeMoodCongruence(state.mood, sadMem.emotionTag)).toBeGreaterThan(0.9);
  });

  it('关键场景：报错的 rerankFn 应静默降级至本地得分不崩溃；正常的 rerankFn 应按精排分数重排序', async () => {
    const now = Date.UTC(2026, 4, 10, 18, 0, 0);
    const state = createDefaultState({ now });

    const memA = createEpisodicMemory(
      {
        id: 'mem_a',
        summary: '聊起过在书店买到一本绝版画册',
        keywords: ['书店', '画册'],
        emotionTag: { valence: 0.2, arousal: 0.4 },
        strength: 0.9,
        createdAt: now - 1 * MS_PER_DAY,
        lastRecalledAt: now - 1 * MS_PER_DAY,
      },
      { now },
    );
    const memB = createEpisodicMemory(
      {
        id: 'mem_b',
        summary: '聊起过那次在老街偶遇一只橘猫',
        keywords: ['老街', '橘猫'],
        emotionTag: { valence: 0.2, arousal: 0.4 },
        strength: 0.9,
        createdAt: now - 1 * MS_PER_DAY,
        lastRecalledAt: now - 1 * MS_PER_DAY,
      },
      { now },
    );
    state.episodic_memories = [memA, memB];

    // 1. 纯本地基准结果（mem_a 词面命中 "书店画册" 排第一）
    const baseline = await retrieveMemories(state, '上次在书店买的画册', { now });
    expect(baseline.clearMemories[0].id).toBe('mem_a');

    // 2. 异步抛错的 rerankFn：不崩且与本地结果完全一致
    const failingRerank = async () => {
      throw new Error('SiliconFlow 503 Service Unavailable');
    };
    const fallbackResult = await retrieveMemories(state, '上次在书店买的画册', {
      now,
      rerankFn: failingRerank,
    });
    expect(fallbackResult.clearMemories.map((m) => m.id)).toEqual(
      baseline.clearMemories.map((m) => m.id),
    );
    expect(fallbackResult.debugScores[0].scores.usedRerank).toBe(false);

    // 3. 正常返回 SiliconFlow 风格 { results: [{ index, relevance_score }] } 的 rerankFn：重排生效
    const healthyRerank = async (_query, docs) => ({
      results: docs.map((doc, index) => ({
        index,
        relevance_score: doc.id === 'mem_b' ? 0.98 : 0.12,
      })),
    });
    const rerankedResult = await retrieveMemories(state, '上次在书店买的画册', {
      now,
      rerankFn: healthyRerank,
    });
    expect(rerankedResult.debugScores[0].id).toBe('mem_b');
    expect(rerankedResult.debugScores[0].scores.usedRerank).toBe(true);
    expect(rerankedResult.clearMemories[0].id).toBe('mem_b');
  });

  it('双通道向量余弦相似度、本地词法相似度、降级模糊摘要与 topK 上限应稳定工作', async () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBe(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBe(-1);
    expect(cosineSimilarity([1, NaN], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);

    expect(lexicalSimilarity('今天去喝拿铁咖啡', '今天去喝拿铁咖啡')).toBe(1);
    expect(lexicalSimilarity('周末去爬山看日出', '上次去爬山看了很美的日出', ['爬山'])).toBeGreaterThan(0.5);
    expect(lexicalSimilarity('apple pie recipe', 'apple pie baking recipe')).toBeGreaterThan(0.5);
    expect(lexicalSimilarity('天气不错', '完全不相关的数学公式')).toBeLessThan(0.2);

    const blurred = buildFallbackFuzzySummary('2026-05-10 下午14:30花了128元买了3本书');
    expect(blurred).toMatch(/^隐约记得/);
    expect(blurred).not.toMatch(/2026|14:30|128|3/);

    // 向量优先通道 + topK=5 截断验证
    const now = Date.UTC(2026, 4, 10, 12, 0, 0);
    const state = createDefaultState({ now });
    state.episodic_memories = Array.from({ length: 8 }, (_, idx) =>
      createEpisodicMemory(
        {
          id: `vec_mem_${idx}`,
          summary: `完全不同的文本描述编号_${idx}`,
          embedding: idx < 6 ? [1, 0, 0] : [0, 1, 0],
          strength: 0.95,
          createdAt: now - idx * 3600000,
          lastRecalledAt: now - idx * 3600000,
        },
        { now },
      ),
    );

    const res = await retrieveMemories(state, 'semantic query', {
      now,
      queryEmbedding: [1, 0, 0],
      topK: 5,
    });
    expect(res.clearMemories.length + res.fuzzyMemories.length).toBeLessThanOrEqual(5);
    expect(res.clearMemories).toHaveLength(5);
    expect(res.clearMemories.every((m) => m.scoreBreakdown.usedVector)).toBe(true);
    expect(res.droppedCount).toBe(3); // 1 条被 topK 截断 + 2 条正交向量低分丢弃
  });
});
