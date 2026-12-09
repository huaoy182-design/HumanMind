import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FACT_STATUSES,
  RELATIONSHIP_STAGES,
  SUPPRESSED_STATUSES,
  createDefaultState,
  createEpisodicMemory,
  createFact,
  createSuppressedMemory,
} from '../core/schema.js';
import { evaluateSuppressedMemories } from '../core/emotionEngine.js';
import { computeInteractionStance } from '../core/dynamicsEngine.js';
import { buildInjectionPrompt } from '../core/promptBuilder.js';
import {
  MAX_CONSOLIDATION_TRAIT_STEP,
  MAX_FAST_INTIMACY_DELTA,
  applyFastExtraction,
  applySleepConsolidation,
  buildFastExtractPrompt,
  buildSleepConsolidationPrompt,
  deriveRelationshipStage,
  safeParseJson,
} from '../core/consolidator.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

describe('Phase 3: 架构红线守卫', () => {
  it('promptBuilder.js 与 consolidator.js 严禁引用宿主全局、直接发网络请求或包含占位符', () => {
    for (const relPath of ['core/promptBuilder.js', 'core/consolidator.js']) {
      const source = readFileSync(resolve(ROOT_DIR, relPath), 'utf8');
      expect(source).not.toMatch(
        /\b(window|document|indexedDB|IndexedDB|localStorage|SillyTavern|fetch|XMLHttpRequest)\b/,
      );
      expect(source).not.toMatch(/\/\/\s*(TODO|FIXME|simplified|implement later)/i);
    }
  });
});

describe('Phase 3: 强容错 JSON 解析器（safeParseJson）', () => {
  it('应正确剥离 <think> 思考块、提取 Markdown 代码块、清理注释与尾逗号且不破坏字符串内斜杠', () => {
    const dirtyOutput = `
<think>
先草拟一下结构 {"draft": true, "wrong": 123}
注意不要把思考过程泄露出去。
</think>
好的，以下是整理好的结果：
\`\`\`json
{
  // 用户事实增量
  "userFactsDelta": [
    { "key": "状态", "value": "已入职工作", },
  ],
  /* 带 URL 的字符串不应被注释清洗器破坏 */
  "note": "https://example.com/a//b",
  "intimacyDelta": 0.02,
}
\`\`\`
希望这对你有帮助！
`;

    const parsed = safeParseJson(dirtyOutput);
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toEqual({
      userFactsDelta: [{ key: '状态', value: '已入职工作' }],
      note: 'https://example.com/a//b',
      intimacyDelta: 0.02,
    });
  });

  it('应支持无代码块包裹的散文混排 JSON，并在遇到彻底乱码或空输入时安全返回 { ok: false } 不抛异常', () => {
    const proseWrapped = '解析结果如下：{"episodicEvent": {"shouldSave": true,},} 以上。';
    const okRes = safeParseJson(proseWrapped);
    expect(okRes.ok).toBe(true);
    expect(okRes.data).toEqual({ episodicEvent: { shouldSave: true } });

    for (const bad of [
      '彻底乱码 ### @@@ 不是任何 JSON ！！！',
      '<think>只有思考没有输出</think>',
      '{ "broken": [1, 2, ',
      '',
      '   ',
      null,
      undefined,
      12345,
    ]) {
      const res = safeParseJson(bad);
      expect(res.ok).toBe(false);
      expect(typeof res.error).toBe('string');
      expect(res.error.length).toBeGreaterThan(0);
    }
  });
});

describe('Phase 3: 信念修正与 promptBuilder 过滤/保密/预算控制', () => {
  it('信念修正：旧 fact "状态: 准备考研" 被 "状态: 已入职工作" 替代后变为 outdated，且 promptBuilder 绝不输出 outdated 条目', () => {
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0);
    const t1 = Date.UTC(2026, 4, 10, 20, 0, 0);
    const state = createDefaultState({ now: t0 });
    state.user_model.facts = [
      createFact(
        {
          id: 'fact_kaoyan',
          key: '状态',
          value: '准备考研',
          status: FACT_STATUSES.ACTIVE,
          confidence: 0.9,
        },
        { now: t0 },
      ),
    ];
    state.self_model.facts = [
      createFact(
        {
          id: 'fact_self_sleep',
          key: '作息',
          value: '习惯十一点睡',
          status: FACT_STATUSES.ACTIVE,
        },
        { now: t0 },
      ),
    ];

    // 验证快速抽取 Prompt 返回标准 OpenAI messages 数组并包含防打脸与 observedSignals 指令
    const extractPrompt = buildFastExtractPrompt(state, [
      { role: 'user', content: '我已经放弃考研，这周正式入职新公司上班啦！' },
      { role: 'assistant', content: '恭喜入职！我最近改掉了熬夜习惯，每天尽量十点半睡，周末还答应陪你吃顿庆祝餐。' },
    ]);
    expect(Array.isArray(extractPrompt)).toBe(true);
    expect(extractPrompt).toHaveLength(2);
    expect(extractPrompt[0].role).toBe('system');
    expect(extractPrompt[1].role).toBe('user');
    expect(extractPrompt[0].content).toContain('selfFactsDelta');
    expect(extractPrompt[0].content).toContain('observedSignals');
    expect(extractPrompt[1].content).toContain('准备考研');

    const snapshot = JSON.stringify(state);
    const updated = applyFastExtraction(
      state,
      {
        userFactsDelta: [{ key: '状态', value: '已入职工作' }],
        selfFactsDelta: [
          { key: '作息', value: '每天尽量十点半睡', replaceKey: '作息' },
          { key: '承诺', value: '周末一起吃入职庆祝餐' },
        ],
        moodDelta: { valenceDelta: 0.4, arousalDelta: 0.2 },
        observedSignals: { userWarmth: 0.82, userCaution: 0.15, friction: 0.05, encouragement: 0.7 },
        episodicEvent: {
          shouldSave: true,
          summary: '用户顺利入职新公司，约定周末一起吃庆祝餐',
          keywords: ['入职', '庆祝餐'],
          importance: 0.75,
          emotionTag: { valence: 0.65, arousal: 0.6 },
        },
        graphTriples: [
          { source: '用户', relation: '状态', target: '已入职工作', exclusive: true },
        ],
        intimacyDelta: 0.5, // 刻意超限，应被钳制至 +0.03
      },
      t1,
    );

    // 不可变性校验
    expect(JSON.stringify(state)).toBe(snapshot);

    // 信念修正断言
    const oldUserFact = updated.user_model.facts.find((f) => f.id === 'fact_kaoyan');
    const newUserFact = updated.user_model.facts.find(
      (f) => f.key === '状态' && f.status === FACT_STATUSES.ACTIVE,
    );
    expect(oldUserFact.status).toBe(FACT_STATUSES.OUTDATED);
    expect(newUserFact).toBeDefined();
    expect(newUserFact.value).toBe('已入职工作');
    expect(oldUserFact.replacedBy).toBe(newUserFact.id);

    // AI 自我防打脸事实同步更新
    const oldSelfFact = updated.self_model.facts.find((f) => f.id === 'fact_self_sleep');
    expect(oldSelfFact.status).toBe(FACT_STATUSES.OUTDATED);
    expect(
      updated.self_model.facts.some(
        (f) => f.status === FACT_STATUSES.ACTIVE && f.value === '周末一起吃入职庆祝餐',
      ),
    ).toBe(true);

    // 亲密度单轮增量严格钳制在 ±0.03 内
    expect(updated.relationship.intimacy).toBeCloseTo(MAX_FAST_INTIMACY_DELTA, 6);
    expect(updated.relationship.stage).toBe(RELATIONSHIP_STAGES.STRANGER);
    expect(updated.episodic_memories).toHaveLength(1);
    expect(updated.graph_edges).toHaveLength(1);
    expect(updated.graph_edges[0].memoryId).toBe(updated.episodic_memories[0].id);
    expect(updated.lastSignals).toEqual({
      userWarmth: 0.82,
      userCaution: 0.15,
      friction: 0.05,
      encouragement: 0.7,
      emotionalSupply: 0,
    });

    // 阶段阈值全覆盖验证
    expect(deriveRelationshipStage(0.1)).toBe(RELATIONSHIP_STAGES.STRANGER);
    expect(deriveRelationshipStage(0.25)).toBe(RELATIONSHIP_STAGES.ACQUAINTANCE);
    expect(deriveRelationshipStage(0.55)).toBe(RELATIONSHIP_STAGES.AMBIGUOUS);
    expect(deriveRelationshipStage(0.8)).toBe(RELATIONSHIP_STAGES.INTIMATE);

    // promptBuilder 严禁输出 outdated 条目
    const prompt = buildInjectionPrompt({
      state: updated,
      queryText: '最近工作状态怎么样',
      maxChars: 900,
    });
    expect(prompt).toContain('[牢记不穿帮的设定]');
    expect(prompt).toContain('已入职工作');
    expect(prompt).toContain('周末一起吃入职庆祝餐');
    expect(prompt).not.toContain('准备考研');
    expect(prompt).not.toContain('习惯十一点睡');
  });

  it('锁定记忆保密性与严格字符预算：stillLocked 绝不泄露，超长记忆下总长度严格 <= maxChars 且保留高优先级块', () => {
    const dayDate = new Date(2026, 4, 10, 14, 0, 0);
    const state = createDefaultState({ now: dayDate.getTime() });
    state.relationship.intimacy = 0.72;
    state.self_model.traits = { warmth: 0.35, reactivity: 0.6, dominance: 0.5, guard: 0.7 };
    state.self_model.facts = [
      createFact({ key: '底线', value: '绝不敷衍答应过的事' }, { now: dayDate.getTime() }),
    ];
    state.suppressed_memories = [
      createSuppressedMemory(
        {
          id: 'locked_secret',
          content: '绝对不能说漏嘴的秘密暗恋日记',
          minIntimacy: 0.65,
          requiredLowInhibition: 0.35,
          status: SUPPRESSED_STATUSES.SUPPRESSED,
        },
        { now: dayDate.getTime() },
      ),
    ];

    // 1. 白天评估：locked_secret 处于 stillLocked，绝不能进入主提示词
    const dayReport = evaluateSuppressedMemories(state, dayDate);
    expect(dayReport.stillLocked).toHaveLength(1);
    expect(dayReport.unlocked).toHaveLength(0);

    const stance = computeInteractionStance(state, { userCaution: 0.75, userWarmth: 0.2 }, dayReport);
    const retrievalResult = {
      clearMemories: [
        {
          id: 'c1',
          summary: '上周一起冒雨在便利店屋檐下分了一杯热奶茶，还聊起小时候养猫的趣事。',
          displayText: '上周一起冒雨在便利店屋檐下分了一杯热奶茶，还聊起小时候养猫的趣事。',
        },
        {
          id: 'c2',
          summary: '前天晚上顺路带了对方最喜欢的抹茶大福放在玄关桌上。',
          displayText: '前天晚上顺路带了对方最喜欢的抹茶大福放在玄关桌上。',
        },
      ],
      fuzzyMemories: [
        {
          id: 'f1',
          summary: '2026年3月5日下午3点在书店买了一本厚画册',
          fuzzySummary: '隐约记得那阵子在书店翻过一本挺厚重的画册',
          displayText: '隐约记得那阵子在书店翻过一本挺厚重的画册',
        },
      ],
    };

    const normalPrompt = buildInjectionPrompt({
      state,
      emotionReport: dayReport,
      stance,
      retrievalResult,
      maxChars: 900,
    });

    expect(normalPrompt).not.toContain('绝对不能说漏嘴的秘密暗恋日记');
    expect(normalPrompt).not.toContain('[心底压抑的念头]');
    expect(normalPrompt).toContain('[当前内在状态]');
    expect(normalPrompt).toContain('[互动分寸与自知]');
    expect(normalPrompt).toContain('[牢记不穿帮的设定]');
    expect(normalPrompt).toContain('[清晰记忆]');
    expect(normalPrompt).toContain('[模糊记忆]');
    expect(normalPrompt).toContain('不要装作记得一清二楚');
    expect(normalPrompt.length).toBeLessThanOrEqual(900);

    // 2. 解锁态 + 事后余波 + 超长记忆极端预算裁剪测试
    const unlockedReport = {
      ...dayReport,
      inhibitionThreshold: 0.25,
      breakdown: { ...dayReport.breakdown, isLateNight: true },
      unlocked: [
        createSuppressedMemory(
          { id: 'u1', content: '其实一直很怕你会突然疏远' },
          { now: dayDate.getTime() },
        ),
      ],
      stillLocked: [state.suppressed_memories[0]],
      aftermathHints: ['先前吐露过一次心声，如今略带一点不好意思的克制余波。'],
    };

    const giantRetrieval = {
      clearMemories: Array.from({ length: 10 }, (_, idx) => ({
        id: `huge_clear_${idx}`,
        displayText: `这是一条非常冗长的清晰记忆片段编号${idx}，记录了大量日常琐碎细节与对话经过，用来验证预算裁剪。`.repeat(3),
      })),
      fuzzyMemories: Array.from({ length: 10 }, (_, idx) => ({
        id: `huge_fuzzy_${idx}`,
        displayText: `隐约记得很久之前发生过一件很模糊的往事编号${idx}，细节已经记不太清了。`.repeat(3),
      })),
    };

    const tightMaxChars = 280;
    const tightPrompt = buildInjectionPrompt({
      state,
      emotionReport: unlockedReport,
      stance,
      retrievalResult: giantRetrieval,
      maxChars: tightMaxChars,
    });

    expect(tightPrompt.length).toBeLessThanOrEqual(tightMaxChars);
    expect(tightPrompt).not.toContain('绝对不能说漏嘴的秘密暗恋日记');
    // 高优先级块必须保留在预算内，低优先级模糊记忆先被裁剪
    expect(tightPrompt).toContain('[当前内在状态]');
    expect(tightPrompt).toContain('[心底压抑的念头]');
    expect(tightPrompt).toContain('其实一直很怕你会突然疏远');
    expect(tightPrompt).not.toContain('[模糊记忆]');
  });
});

describe('Phase 3: 冷场/睡眠期深度巩固（buildSleepConsolidationPrompt & applySleepConsolidation）', () => {
  it('应正确回填 fuzzySummary 并设 isFuzzed=true，去重合并相处规则，并将双向 traits 微调严格钳制在 ±0.05 内', () => {
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0);
    const tSleep = Date.UTC(2026, 4, 15, 3, 0, 0);
    const state = createDefaultState({ now: t0 });
    state.self_model.traits = {
      warmth: 0.5,
      reactivity: 0.6,
      dominance: 0.4,
      guard: 0.98,
    };
    state.user_model.traits = {
      warmth: 0.2,
      reactivity: 0.5,
      dominance: 0.5,
      guard: 0.02,
    };
    state.relationship.interactionRules = ['对方疲惫时先安抚不讲大道理'];
    state.episodic_memories = [
      createEpisodicMemory(
        {
          id: 'mem_old_1',
          summary: '2026年5月1日下午3点花了88元一起逛旧书摊',
          fuzzySummary: '',
          strength: 0.2,
          isFuzzed: false,
        },
        { now: t0 },
      ),
      createEpisodicMemory(
        {
          id: 'mem_fresh_2',
          summary: '昨晚聊了很久关于未来旅行的打算',
          fuzzySummary: '',
          strength: 0.9,
          isFuzzed: false,
        },
        { now: tSleep - 3600000 },
      ),
    ];

    const sleepPrompt = buildSleepConsolidationPrompt(
      state,
      [state.episodic_memories[0]],
      [state.episodic_memories[1]],
    );
    expect(Array.isArray(sleepPrompt)).toBe(true);
    expect(sleepPrompt).toHaveLength(2);
    expect(sleepPrompt[0].role).toBe('system');
    expect(sleepPrompt[1].role).toBe('user');
    expect(sleepPrompt[0].content).toContain('±0.05');
    expect(sleepPrompt[1].content).toContain('mem_old_1');

    const snapshot = JSON.stringify(state);
    // 模拟 LLM 给出离谱超限的 trait 偏移（+0.8 / -0.9）与重复规则
    const dirtyLlmText = `
<think>整理旧记忆并微调特质</think>
\`\`\`json
{
  "fuzzedMemories": [
    { "id": "mem_old_1", "fuzzySummary": "隐约记得那阵子一起逛过旧书摊，氛围挺轻松的", },
  ],
  "newInteractionRules": [
    "对方疲惫时先安抚不讲大道理",
    "回复简短时不必急着追问，给对方留一点缓冲空间",
    "提起过往约定时语气保持轻松自然",
  ],
  "selfTraitAdjustments": {
    "warmth": 0.8,
    "reactivity": -0.9,
    "dominance": 0.03,
    "guard": 0.2,
  },
  "userTraitAdjustments": {
    "warmth": 0.4,
    "reactivity": -0.5,
    "dominanceDelta": 0.02,
    "guard": -0.5,
  },
  "selfAwarenessUpdate": "慢慢学会在情绪上来前先停顿两秒",
}
\`\`\`
`;

    const parsed = safeParseJson(dirtyLlmText);
    expect(parsed.ok).toBe(true);

    const consolidated = applySleepConsolidation(state, parsed, tSleep);

    // 原 state 保持不可变
    expect(JSON.stringify(state)).toBe(snapshot);

    // 1. 模糊摘要回填与 isFuzzed 置位
    const fuzzedMem = consolidated.episodic_memories.find((m) => m.id === 'mem_old_1');
    const freshMem = consolidated.episodic_memories.find((m) => m.id === 'mem_fresh_2');
    expect(fuzzedMem.isFuzzed).toBe(true);
    expect(fuzzedMem.fuzzySummary).toBe('隐约记得那阵子一起逛过旧书摊，氛围挺轻松的');
    expect(freshMem.isFuzzed).toBe(false);

    // 2. 互动规则去重合并
    expect(consolidated.relationship.interactionRules).toEqual([
      '对方疲惫时先安抚不讲大道理',
      '回复简短时不必急着追问，给对方留一点缓冲空间',
      '提起过往约定时语气保持轻松自然',
    ]);

    // 3. 双向 traits 单次微调严格钳制在 ±0.05 且不越界 [0, 1]
    expect(consolidated.self_model.traits.warmth).toBeCloseTo(
      0.5 + MAX_CONSOLIDATION_TRAIT_STEP,
      6,
    );
    expect(consolidated.self_model.traits.reactivity).toBeCloseTo(
      0.6 - MAX_CONSOLIDATION_TRAIT_STEP,
      6,
    );
    expect(consolidated.self_model.traits.dominance).toBeCloseTo(0.43, 6);
    expect(consolidated.self_model.traits.guard).toBe(1); // 0.98 + 0.05 -> 裁剪至 1.0

    expect(consolidated.user_model.traits.warmth).toBeCloseTo(
      0.2 + MAX_CONSOLIDATION_TRAIT_STEP,
      6,
    );
    expect(consolidated.user_model.traits.reactivity).toBeCloseTo(
      0.5 - MAX_CONSOLIDATION_TRAIT_STEP,
      6,
    );
    expect(consolidated.user_model.traits.dominance).toBeCloseTo(0.52, 6);
    expect(consolidated.user_model.traits.guard).toBe(0); // 0.02 - 0.05 -> 裁剪至 0.0

    // 4. 自我认知与巩固时间戳更新
    expect(consolidated.self_model.selfAwareness).toBe('慢慢学会在情绪上来前先停顿两秒');
    expect(consolidated.meta.lastConsolidatedAt).toBe(tSleep);
  });
});
