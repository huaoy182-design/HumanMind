import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ENERGY_BASELINE,
  DEFAULT_SIGNALS,
  DEFAULT_SLEEP_SCHEDULE,
  DEFAULT_VULNERABILITY_BASELINE,
  EDGE_STATUSES,
  FACT_STATUSES,
  FIELD_BOUNDS,
  RELATIONSHIP_STAGES,
  ROUTING_SLOTS,
  SCHEMA_VERSION,
  SUPPRESSED_STATUSES,
  TRAIT_AXES,
  clamp,
  createDefaultSettings,
  createDefaultState,
  createEmotionTag,
  createEpisodicMemory,
  createFact,
  createGraphEdge,
  createId,
  createMood,
  createPersonaModel,
  createProvider,
  createRelationship,
  createRoutingSlot,
  createSelfModel,
  createSignals,
  createSuppressedMemory,
  createTraits,
  createTriggers,
  normalizeSettings,
  normalizeSignals,
  normalizeState,
  normalizeStringArray,
} from '../core/schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

describe('Phase 0: 项目规范与红线守卫', () => {
  it('manifest.json 应符合 SillyTavern 扩展规范与版本约定', () => {
    const manifestPath = resolve(ROOT_DIR, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

    expect(manifest).toEqual({
      display_name: 'HumanMind 类人记忆与情绪引擎',
      loading_order: 10,
      requires: [],
      optional: [],
      js: 'index.js',
      css: 'style.css',
      author: expect.any(String),
      version: '0.3.0',
      generate_interceptor: 'humanMindIntercept',
    });
    expect(manifest.author.trim().length).toBeGreaterThan(0);
  });

  it('core/schema.js 严禁引用浏览器/SillyTavern 全局对象且无偷工减料标记', () => {
    const schemaSource = readFileSync(resolve(ROOT_DIR, 'core/schema.js'), 'utf8');

    expect(schemaSource).not.toMatch(/\b(window|document|indexedDB|IndexedDB|localStorage|SillyTavern)\b/);
    expect(schemaSource).not.toMatch(/\/\/\s*(TODO|FIXME|simplified|implement later)/i);
  });
});

describe('Phase 0: 基础工具函数 clamp / createId / normalizeStringArray', () => {
  it('clamp 应正确处理正常值、越界值、反向边界、无穷值与非法输入', () => {
    expect(clamp(0.4, 0, 1)).toBe(0.4);
    expect(clamp(-2, 0, 1)).toBe(0);
    expect(clamp(3.5, 0, 1)).toBe(1);
    expect(clamp('0.75', 0, 1)).toBe(0.75);
    expect(clamp('99', -1, 1)).toBe(1);
    expect(clamp(Infinity, -1, 1)).toBe(1);
    expect(clamp(-Infinity, -1, 1)).toBe(-1);
    expect(clamp(-0, -1, 1)).toBe(0);
    expect(Object.is(clamp(-0, -1, 1), 0)).toBe(true);

    // 反向边界自动纠偏
    expect(clamp(5, 10, 2)).toBe(5);
    expect(clamp(12, 10, 2)).toBe(10);
    expect(clamp(0, 10, 2)).toBe(2);

    // 非法输入不隐式转 0，应回退到合法裁剪后的 fallback
    expect(clamp(NaN, 0, 1, 0.5)).toBe(0.5);
    expect(clamp(null, 0, 1, 0.5)).toBe(0.5);
    expect(clamp(undefined, 0, 1, 0.5)).toBe(0.5);
    expect(clamp('', 0, 1, 0.5)).toBe(0.5);
    expect(clamp('   ', 0, 1, 0.5)).toBe(0.5);
    expect(clamp('abc', 0, 1, 0.5)).toBe(0.5);
    expect(clamp(false, 0, 1, 0.5)).toBe(0.5);
    expect(clamp(true, 0, 1, 0.5)).toBe(0.5);
    expect(clamp({}, 0, 1, 0.5)).toBe(0.5);
    expect(clamp([], 0, 1, 0.5)).toBe(0.5);

    // 越界 fallback 也必须被裁剪到区间内
    expect(clamp(NaN, 0, 1, 5)).toBe(1);
    expect(clamp(NaN, 10, 20)).toBe(10);
  });

  it('createId 应生成带安全前缀的唯一标识', () => {
    const ids = new Set(Array.from({ length: 50 }, () => createId('mem')));
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(id.startsWith('mem_')).toBe(true);
    }
    expect(createId('  bad!@#  ').startsWith('bad_')).toBe(true);
    expect(createId('').startsWith('hm_')).toBe(true);
  });

  it('normalizeStringArray 应去除空白、非法项与重复项并保持顺序', () => {
    expect(normalizeStringArray(['  a ', 'b', '', '   ', 'a', 123, null, 'c '])).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(normalizeStringArray('not-an-array')).toEqual([]);
  });
});

describe('Phase 0: 默认状态与默认配置生成（v3 6维连续正交空间契约）', () => {
  it('createDefaultState 应生成完整且彼此隔离的 6 维正交连续状态结构', () => {
    const fixedNow = 1735689600000;
    const stateA = createDefaultState({
      now: fixedNow,
      characterId: 'char_01',
      chatId: 'chat_01',
    });
    const stateB = createDefaultState({ now: fixedNow });

    expect(stateA.schemaVersion).toBe(SCHEMA_VERSION);
    expect(stateA.characterId).toBe('char_01');
    expect(stateA.chatId).toBe('chat_01');
    expect(TRAIT_AXES).toEqual([
      'warmth',
      'reactivity',
      'dominance',
      'guard',
      'empathy',
      'expressiveness',
    ]);

    // 双向 6 维正交人格模型 + 静态锚点与二阶认知校验
    expect(stateA.self_model).toEqual({
      facts: [],
      traits: {
        warmth: 0.5,
        reactivity: 0.5,
        dominance: 0.5,
        guard: 0.5,
        empathy: 0.5,
        expressiveness: 0.5,
      },
      customTraits: [],
      triggers: {
        landmines: [],
        soothers: [],
      },
      selfAwareness: '',
      approachIntent: 0,
      profile: {
        coreValues: [],
        speechStyle: '',
        sleepSchedule: { ...DEFAULT_SLEEP_SCHEDULE },
      },
      mirrorCognition: {
        perceivedSelfByUser: '',
        observedUserAdaptations: [],
      },
    });

    expect(stateA.user_model).toEqual({
      facts: [],
      traits: {
        warmth: 0.5,
        reactivity: 0.5,
        dominance: 0.5,
        guard: 0.5,
        empathy: 0.5,
        expressiveness: 0.5,
      },
      customTraits: [],
      triggers: {
        landmines: [],
        soothers: [],
      },
    });
    expect('selfAwareness' in stateA.user_model).toBe(false);
    expect('approachIntent' in stateA.user_model).toBe(false);
    expect('goalTowardUser' in stateA.self_model).toBe(false);

    // 其余顶层状态与 lastSignals / signalStats
    expect(stateA.episodic_memories).toEqual([]);
    expect(stateA.graph_edges).toEqual([]);
    expect(stateA.suppressed_memories).toEqual([]);
    expect(stateA.relationship).toEqual({
      stage: RELATIONSHIP_STAGES.STRANGER,
      intimacy: 0,
      interactionRules: [],
    });
    expect(stateA.mood).toEqual({
      valence: 0,
      arousal: 0.3,
      vulnerability: DEFAULT_VULNERABILITY_BASELINE,
      anger: 0,
      energy: DEFAULT_ENERGY_BASELINE,
      baselineValence: 0,
      baselineArousal: 0.3,
      baselineAnger: 0,
      lastUpdatedAt: fixedNow,
      lastInhibitionThreshold: 0.7,
    });
    expect(stateA.lastSignals).toEqual({
      userWarmth: DEFAULT_SIGNALS.userWarmth,
      userCaution: DEFAULT_SIGNALS.userCaution,
      friction: DEFAULT_SIGNALS.friction,
      encouragement: DEFAULT_SIGNALS.encouragement,
      emotionalSupply: DEFAULT_SIGNALS.emotionalSupply,
    });
    expect(stateA.signalStats).toEqual({
      sampleCount: 0,
      emaWarmth: DEFAULT_SIGNALS.userWarmth,
      emaCaution: DEFAULT_SIGNALS.userCaution,
      emaFriction: DEFAULT_SIGNALS.friction,
      emaEncouragement: DEFAULT_SIGNALS.encouragement,
      emaSupply: DEFAULT_SIGNALS.emotionalSupply,
    });
    expect(stateA.meta).toEqual({
      createdAt: fixedNow,
      updatedAt: fixedNow,
      lastConsolidatedAt: null,
      bootstrappedAt: null,
      bootstrapSource: '',
      turnCount: 0,
    });

    // 确保多次创建无引用共享
    stateA.self_model.customTraits.push('observant');
    stateA.relationship.interactionRules.push('keep promises');
    stateA.lastSignals.friction = 0.9;
    expect(stateB.self_model.customTraits).toEqual([]);
    expect(stateB.relationship.interactionRules).toEqual([]);
    expect(stateB.lastSignals.friction).toBe(0.1);
  });

  it('createDefaultSettings 应生成完整的多渠道 API 与行为默认配置', () => {
    const settings = createDefaultSettings();

    expect(settings).toEqual({
      schemaVersion: SCHEMA_VERSION,
      providers: [],
      defaultTextBackend: {
        providerId: '',
        model: '',
      },
      routing: {
        quickEvaluator: {
          enabled: false,
          providerId: '',
          model: '',
          timeoutMs: 2500,
        },
        embedding: {
          enabled: false,
          providerId: '',
          model: '',
          timeoutMs: 15000,
        },
        reranker: {
          enabled: false,
          providerId: '',
          model: '',
          timeoutMs: 15000,
        },
        fastExtractor: {
          enabled: false,
          providerId: '',
          model: '',
          timeoutMs: 20000,
        },
        deepConsolidator: {
          enabled: false,
          providerId: '',
          model: '',
          timeoutMs: 45000,
          reuseFastExtractor: true,
        },
      },
      behavior: {
        enabled: true,
        maxPromptChars: 2400,
        idleConsolidationMinutes: 30,
        enableTimeOverride: false,
        simulatedTimeMs: null,
        autoExtractOnMessage: true,
        autoConsolidateOnIdle: true,
        autoBootstrapFromWorldInfo: true,
        showFloatingButton: true,
        maxRetrievedMemories: 6,
        debugLogging: false,
      },
    });
  });

  it('各实体工厂函数应产出符合边界约束的对象', () => {
    const now = 1735689600000;
    const fact = createFact({ key: 'favorite_drink', value: 'oolong tea', confidence: 1.5 }, { now });
    expect(fact.status).toBe(FACT_STATUSES.ACTIVE);
    expect(fact.confidence).toBe(1);
    expect(fact.replacedBy).toBeNull();

    const traits = createTraits({ warmth: -1, dominance: 2, reactivity: 0.7, guard: 0.25 });
    for (const axis of TRAIT_AXES) {
      expect(traits[axis]).toBeGreaterThanOrEqual(FIELD_BOUNDS.trait.min);
      expect(traits[axis]).toBeLessThanOrEqual(FIELD_BOUNDS.trait.max);
    }
    expect(traits).toEqual({
      warmth: 0,
      reactivity: 0.7,
      dominance: 1,
      guard: 0.25,
      empathy: 0.5,
      expressiveness: 0.5,
    });

    const triggers = createTriggers({ landmines: ['betrayal', 'betrayal'], soothers: ['  tea '] });
    expect(triggers).toEqual({ landmines: ['betrayal'], soothers: ['tea'] });

    const selfModel = createSelfModel({ approachIntent: 2.5 }, { now });
    expect(selfModel.approachIntent).toBe(1);

    const userModel = createPersonaModel({ customTraits: ['direct'] }, { now });
    expect(userModel.customTraits).toEqual(['direct']);

    const signals = createSignals({ userWarmth: 2, userCaution: -1, friction: '0.45', emotionalSupply: 3 });
    expect(signals).toEqual({
      userWarmth: 1,
      userCaution: 0,
      friction: 0.45,
      encouragement: DEFAULT_SIGNALS.encouragement,
      emotionalSupply: 1,
    });
    expect(normalizeSignals(null)).toEqual(DEFAULT_SIGNALS);

    const tag = createEmotionTag({ valence: -9, arousal: 9 });
    expect(tag).toEqual({ valence: -1, arousal: 1 });

    const mem = createEpisodicMemory({ summary: 'met in rain', embedding: [0.1, -0.2] }, { now });
    expect(mem.strength).toBe(1);
    expect(mem.embedding).toEqual([0.1, -0.2]);

    const edge = createGraphEdge({ source: 'user', relation: 'likes', target: 'coffee', weight: 2 }, { now });
    expect(edge.status).toBe(EDGE_STATUSES.ACTIVE);
    expect(edge.weight).toBe(1);

    const rel = createRelationship({ stage: RELATIONSHIP_STAGES.AMBIGUOUS, intimacy: 0.72 });
    expect(rel).toEqual({ stage: 'ambiguous', intimacy: 0.72, interactionRules: [] });

    const mood = createMood({ valence: 0.6, vulnerability: 0.4 }, { now });
    expect(mood.valence).toBe(0.6);
    expect(mood.vulnerability).toBe(0.4);

    const sup = createSuppressedMemory({ content: 'unsaid worry', status: SUPPRESSED_STATUSES.COOLDOWN }, { now });
    expect(sup.status).toBe('cooldown');

    const prov = createProvider({ name: 'Local', baseUrl: 'http://localhost:11434/v1///' });
    expect(prov.baseUrl).toBe('http://localhost:11434/v1');

    const slot = createRoutingSlot(ROUTING_SLOTS.DEEP_CONSOLIDATOR, { timeoutMs: 100 });
    expect(slot.timeoutMs).toBe(FIELD_BOUNDS.timeoutMs.min);
    expect('reuseFastExtractor' in slot).toBe(true);
  });
});

describe('Phase 0: normalizeState 缺失修复、越界裁剪与旧版兼容迁移', () => {
  const fixedNow = 1735700000000;

  it('面对 null / undefined / 原始值 / 数组等非法根节点应安全恢复默认状态', () => {
    for (const broken of [null, undefined, 'broken', 42, true, [], new Date()]) {
      const normalized = normalizeState(broken, { now: fixedNow });
      expect(normalized.schemaVersion).toBe(SCHEMA_VERSION);
      expect(normalized.mood.lastUpdatedAt).toBe(fixedNow);
      expect(normalized.episodic_memories).toEqual([]);
      expect(normalized.self_model.approachIntent).toBe(0);
      expect(normalized.lastSignals).toEqual(DEFAULT_SIGNALS);
    }
  });

  it('应将旧版 v1 字段（aloofness / irritability / caution / goalTowardUser）平滑迁移至连续空间', () => {
    const v1State = {
      schemaVersion: 1,
      self_model: {
        traits: {
          aloofness: 0.85,
          irritability: 0.75,
          proactivity: 0.4,
          caution: 0.9,
        },
        goalTowardUser: 'approaching_warm',
        selfAwareness: 'old profile',
      },
      user_model: {
        traits: {
          aloofness: -0.3, // 越界旧字段：先裁剪为 0，再映射 warmth = 1
          irritability: 2.2, // 越界旧字段：裁剪为 1
          caution: 0.2,
        },
      },
    };

    const migrated = normalizeState(v1State, { now: fixedNow });

    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated.self_model.traits).toEqual({
      warmth: 0.15,
      reactivity: 0.75,
      dominance: 0.5,
      guard: 0.9,
      empathy: 0.5,
      expressiveness: 0.5,
    });
    expect(migrated.self_model.approachIntent).toBe(0.7);
    expect('goalTowardUser' in migrated.self_model).toBe(false);

    expect(migrated.user_model.traits).toEqual({
      warmth: 1,
      reactivity: 1,
      dominance: 0.5,
      guard: 0.2,
      empathy: 0.5,
      expressiveness: 0.5,
    });

    // 验证 defensiveness 兼容映射到 guard
    expect(
      normalizeState({ self_model: { traits: { defensiveness: 0.88 } } }).self_model.traits.guard,
    ).toBe(0.88);

    // 验证其余 goalTowardUser 枚举迁移及新字段优先权
    expect(
      normalizeState({ self_model: { goalTowardUser: 'maintaining_distance' } }).self_model.approachIntent,
    ).toBe(-0.7);
    expect(
      normalizeState({ self_model: { goalTowardUser: 'appeasing' } }).self_model.approachIntent,
    ).toBe(0.35);
    expect(
      normalizeState({
        self_model: {
          traits: { warmth: 0.8, aloofness: 0.9, reactivity: 0.2, irritability: 0.9, guard: 0.1, caution: 0.9 },
          approachIntent: -0.4,
          goalTowardUser: 'approaching_warm',
        },
      }).self_model,
    ).toMatchObject({
      traits: { warmth: 0.8, reactivity: 0.2, dominance: 0.5, guard: 0.1 },
      approachIntent: -0.4,
    });
  });

  it('应裁剪所有越界数值、回退非法枚举并修复异常时间戳与坏向量', () => {
    const raw = {
      schemaVersion: 0,
      self_model: {
        facts: [
          null,
          'garbage',
          {
            id: 'dup_fact',
            key: '  occupation ',
            value: 42,
            status: 'invalid_status',
            confidence: 9.9,
            createdAt: fixedNow - 1000,
            updatedAt: fixedNow - 5000,
            replacedBy: 'fact_new',
          },
          {
            id: 'dup_fact',
            key: 'city',
            value: 'Kyoto',
            status: 'active',
            confidence: -3,
            createdAt: -100,
            updatedAt: 'not-a-date',
          },
        ],
        traits: {
          warmth: -0.5,
          reactivity: 2.4,
          dominance: '0.85',
          guard: NaN,
          customTraits: ['legacy-nested-trait'],
        },
        customTraits: ['calm', '  calm  ', 123],
        triggers: {
          landmines: ['ignored', '', 'ignored'],
          soothers: 'not-an-array',
        },
        selfAwareness: '  reflective  ',
        approachIntent: -5,
      },
      user_model: {
        traits: { warmth: Infinity, reactivity: -Infinity },
      },
      episodic_memories: [
        123,
        {
          id: 'mem_1',
          summary: 'shared umbrella',
          fuzzySummary: 'some rainy evening',
          keywords: ['rain', 'rain', ' umbrella '],
          embedding: [0.1, NaN, 0.3],
          emotionTag: { valence: 3.2, arousal: -2 },
          importance: 5,
          strength: -1,
          recallCount: -7,
          createdAt: '2025-01-01T00:00:00.000Z',
          lastRecalledAt: 100,
          isFuzzed: 'true',
        },
        {
          id: 'mem_1',
          summary: 'valid vector memory',
          embedding: [0.25, -0.5, 0.75],
          recallCount: 3.9,
          isFuzzed: true,
        },
      ],
      graph_edges: [
        undefined,
        {
          id: 'e1',
          source: ' User ',
          relation: ' trusts ',
          target: ' Assistant ',
          status: 'broken',
          weight: 99,
          memoryId: '  mem_1  ',
          createdAt: fixedNow,
          updatedAt: fixedNow - 10,
        },
      ],
      relationship: {
        stage: 'married_invalid',
        intimacy: 1.8,
        interactionRules: ['  be honest ', 'be honest', null],
      },
      mood: {
        valence: -10,
        arousal: 5,
        vulnerability: -0.4,
        baselineValence: 2.5,
        baselineArousal: -1,
        lastUpdatedAt: 'invalid',
        lastInhibitionThreshold: 1.4,
      },
      suppressed_memories: [
        {
          id: 'sup_1',
          content: '  afraid of abandonment ',
          minIntimacy: -0.2,
          requiredLowInhibition: 2.2,
          status: 'unknown',
          createdAt: fixedNow,
          expressedAt: fixedNow - 500,
        },
      ],
      lastSignals: {
        userWarmth: 3.5,
        userCaution: -2,
        friction: '0.65',
        encouragement: NaN,
      },
      meta: {
        createdAt: fixedNow,
        updatedAt: fixedNow - 1000,
        lastConsolidatedAt: fixedNow - 2000,
        turnCount: -12,
      },
    };

    const snapshotBefore = JSON.stringify(raw);
    const state = normalizeState(raw, { now: fixedNow });

    // 确认绝不修改原始输入
    expect(JSON.stringify(raw)).toBe(snapshotBefore);
    expect(state.schemaVersion).toBe(SCHEMA_VERSION);

    // self_model 修复校验
    expect(state.self_model.facts).toHaveLength(2);
    expect(state.self_model.facts[0]).toEqual({
      id: 'dup_fact',
      key: 'occupation',
      value: '42',
      status: FACT_STATUSES.OUTDATED,
      confidence: 1,
      createdAt: fixedNow - 1000,
      updatedAt: fixedNow - 1000,
      replacedBy: 'fact_new',
    });
    expect(state.self_model.facts[1].id).not.toBe('dup_fact');
    expect(state.self_model.facts[1].confidence).toBe(0);
    expect(state.self_model.facts[1].createdAt).toBe(fixedNow);
    expect(state.self_model.facts[1].updatedAt).toBe(fixedNow);

    expect(state.self_model.traits).toEqual({
      warmth: 0,
      reactivity: 1,
      dominance: 0.85,
      guard: 0.5,
      empathy: 0.5,
      expressiveness: 0.5,
    });
    expect(state.self_model.customTraits).toEqual(['calm', 'legacy-nested-trait']);
    expect(state.self_model.triggers).toEqual({
      landmines: ['ignored'],
      soothers: [],
    });
    expect(state.self_model.selfAwareness).toBe('reflective');
    expect(state.self_model.approachIntent).toBe(-1);

    // user_model 裁剪校验
    expect(state.user_model.traits).toEqual({
      warmth: 1,
      reactivity: 0,
      dominance: 0.5,
      guard: 0.5,
      empathy: 0.5,
      expressiveness: 0.5,
    });

    // lastSignals 裁剪校验
    expect(state.lastSignals).toEqual({
      userWarmth: 1,
      userCaution: 0,
      friction: 0.65,
      encouragement: DEFAULT_SIGNALS.encouragement,
      emotionalSupply: DEFAULT_SIGNALS.emotionalSupply,
    });

    // episodic_memories 修复校验
    expect(state.episodic_memories).toHaveLength(2);
    const isoMs = Date.parse('2025-01-01T00:00:00.000Z');
    expect(state.episodic_memories[0]).toEqual({
      id: 'mem_1',
      summary: 'shared umbrella',
      fuzzySummary: 'some rainy evening',
      keywords: ['rain', 'umbrella'],
      embedding: null,
      emotionTag: { valence: 1, arousal: 0 },
      importance: 1,
      strength: 0,
      recallCount: 0,
      createdAt: isoMs,
      lastRecalledAt: isoMs,
      isFuzzed: false,
    });
    expect(state.episodic_memories[1].id).not.toBe('mem_1');
    expect(state.episodic_memories[1].embedding).toEqual([0.25, -0.5, 0.75]);
    expect(state.episodic_memories[1].embedding).not.toBe(raw.episodic_memories[2].embedding);
    expect(state.episodic_memories[1].recallCount).toBe(3);
    expect(state.episodic_memories[1].isFuzzed).toBe(true);

    // graph_edges / relationship / mood / suppressed / meta 修复校验
    expect(state.graph_edges).toEqual([
      {
        id: 'e1',
        source: 'User',
        relation: 'trusts',
        target: 'Assistant',
        status: EDGE_STATUSES.ACTIVE,
        weight: 1,
        memoryId: 'mem_1',
        createdAt: fixedNow,
        updatedAt: fixedNow,
      },
    ]);
    expect(state.relationship).toEqual({
      stage: RELATIONSHIP_STAGES.STRANGER,
      intimacy: 1,
      interactionRules: ['be honest'],
    });
    expect(state.mood).toEqual({
      valence: -1,
      arousal: 1,
      vulnerability: 0,
      anger: 0,
      energy: DEFAULT_ENERGY_BASELINE,
      baselineValence: 1,
      baselineArousal: 0,
      baselineAnger: 0,
      lastUpdatedAt: fixedNow,
      lastInhibitionThreshold: 1,
    });
    expect(state.suppressed_memories).toEqual([
      {
        id: 'sup_1',
        content: 'afraid of abandonment',
        minIntimacy: 0,
        requiredLowInhibition: 1,
        status: SUPPRESSED_STATUSES.SUPPRESSED,
        createdAt: fixedNow,
        expressedAt: fixedNow,
      },
    ]);
    expect(state.meta).toEqual({
      createdAt: fixedNow,
      updatedAt: fixedNow,
      lastConsolidatedAt: fixedNow,
      bootstrappedAt: null,
      bootstrapSource: '',
      turnCount: 0,
    });
  });

  it('应支持 camelCase 顶层别名向规范键名的平滑迁移', () => {
    const legacy = {
      selfModel: { selfAwareness: 'migrated', goalTowardUser: 'appeasing' },
      userModel: { customTraits: ['curious'] },
      episodicMemories: [{ summary: 'first chat' }],
      graphEdges: [{ source: 'A', relation: 'knows', target: 'B' }],
      suppressedMemories: [{ content: 'hidden thought' }],
      last_signals: { userWarmth: 0.9, friction: 0.05 },
    };

    const state = normalizeState(legacy, { now: fixedNow });
    expect(state.self_model.selfAwareness).toBe('migrated');
    expect(state.self_model.approachIntent).toBe(0.35);
    expect(state.user_model.customTraits).toEqual(['curious']);
    expect(state.episodic_memories).toHaveLength(1);
    expect(state.graph_edges).toHaveLength(1);
    expect(state.suppressed_memories).toHaveLength(1);
    expect(state.lastSignals.userWarmth).toBe(0.9);
    expect(state.lastSignals.friction).toBe(0.05);
  });
});

describe('Phase 0: normalizeSettings 校验与安全防御', () => {
  it('应修复损坏或越界的多渠道与行为配置，并过滤不安全请求头', () => {
    const evilHeaders = JSON.parse(
      '{"X-Custom": " ok ", "__proto__": "polluted", "Bad\\r\\nHeader": "x", "X-Num": 7, "X-Empty": "  "}',
    );
    const rawSettings = {
      providers: [
        'invalid',
        {
          id: 'p1',
          name: '  OpenAI Compatible  ',
          baseUrl: ' https://api.example.com/v1/// ',
          apiKey: '  sk-test  ',
          extraHeaders: evilHeaders,
        },
        {
          id: 'p1',
          name: 'Backup',
          baseUrl: 'https://backup.example.com/v1/',
        },
      ],
      routing: {
        embedding: { enabled: true, providerId: 'p1', model: 'text-embedding-3', timeoutMs: -50 },
        reranker: { enabled: 'true', providerId: 123, timeoutMs: 99999999 },
        fastExtractor: { enabled: true, providerId: 'p1', model: 'gpt-mini', timeoutMs: '25000' },
        deepConsolidator: {
          enabled: true,
          providerId: 'p1',
          model: 'gpt-deep',
          timeoutMs: NaN,
          reuseFastExtractor: false,
        },
      },
      behavior: {
        enabled: 'false',
        maxPromptChars: 10,
        idleConsolidationMinutes: 999999,
        enableTimeOverride: true,
        simulatedTimeMs: '2026-01-01T00:00:00Z',
        maxRetrievedMemories: 200,
      },
    };

    const settings = normalizeSettings(rawSettings);

    expect(settings.providers).toHaveLength(2);
    expect(settings.providers[0]).toEqual({
      id: 'p1',
      name: 'OpenAI Compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      extraHeaders: {
        'X-Custom': 'ok',
        'X-Num': '7',
      },
    });
    expect(Object.prototype.hasOwnProperty.call(settings.providers[0].extraHeaders, '__proto__')).toBe(false);
    expect(settings.providers[1].id).not.toBe('p1');
    expect(settings.providers[1].baseUrl).toBe('https://backup.example.com/v1');

    expect(settings.routing.embedding.timeoutMs).toBe(FIELD_BOUNDS.timeoutMs.min);
    expect(settings.routing.reranker).toEqual({
      enabled: false,
      providerId: '',
      model: '',
      timeoutMs: FIELD_BOUNDS.timeoutMs.max,
    });
    expect(settings.routing.fastExtractor.timeoutMs).toBe(25000);
    expect(settings.routing.deepConsolidator).toEqual({
      enabled: true,
      providerId: 'p1',
      model: 'gpt-deep',
      timeoutMs: 45000,
      reuseFastExtractor: false,
    });

    expect(settings.behavior).toEqual({
      enabled: true,
      maxPromptChars: FIELD_BOUNDS.maxPromptChars.min,
      idleConsolidationMinutes: FIELD_BOUNDS.idleConsolidationMinutes.max,
      enableTimeOverride: true,
      simulatedTimeMs: Date.parse('2026-01-01T00:00:00Z'),
      autoExtractOnMessage: true,
      autoConsolidateOnIdle: true,
      autoBootstrapFromWorldInfo: true,
      showFloatingButton: true,
      maxRetrievedMemories: FIELD_BOUNDS.maxRetrievedMemories.max,
      debugLogging: false,
    });
  });
});
