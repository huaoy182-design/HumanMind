import { afterEach, describe, expect, it } from 'vitest';
import {
  ROUTING_SLOTS,
  RELATIONSHIP_STAGES,
  createDefaultSettings,
  createDefaultState,
  createEpisodicMemory,
  createFact,
  createProvider,
  createSuppressedMemory,
} from '../core/schema.js';
import {
  applyTimeDecay,
  calculateInhibitionThreshold,
  derivePreGenMoodDelta,
  isHourInLateNightWindow,
  updateMood,
} from '../core/emotionEngine.js';
import {
  computeInteractionStance,
  modulateIntimacyDelta,
  updateSignalStats,
} from '../core/dynamicsEngine.js';
import { buildInjectionPrompt, estimateTokenCount } from '../core/promptBuilder.js';
import {
  applyFastExtraction,
  applySleepConsolidation,
  buildQuickEvalPrompt,
} from '../core/consolidator.js';
import {
  clearMemoryBackend,
  exportFullBackup,
  getSessionState,
  getSettings,
  importFullBackup,
  listSessions,
  saveSessionState,
  saveSettings,
} from '../adapters/storageIdb.js';
import {
  callFastExtract,
  callQuickEval,
  testSlotConnection,
} from '../adapters/apiRouter.js';
import {
  exportFullDatabaseBackup,
  getRuntimeSnapshot,
  importFullDatabaseBackup,
  initHumanMind,
  resetRuntimeForTests,
  saveAndReloadSettings,
  waitForSessionQueue,
} from '../index.js';

/**
 * 构造标准模拟 Fetch Response。
 * @param {number} status
 * @param {unknown} body
 */
function makeMockResponse(status, body) {
  const rawText = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return rawText;
    },
    async json() {
      return JSON.parse(rawText);
    },
  };
}

describe('v0.3.0 理想版全量能力验收（Phase 7）', () => {
  const originalST = globalThis.SillyTavern;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    resetRuntimeForTests();
    clearMemoryBackend();
    if (originalST === undefined) {
      delete globalThis.SillyTavern;
    } else {
      globalThis.SillyTavern = originalST;
    }
    if (originalFetch === undefined) {
      delete globalThis.fetch;
    } else {
      globalThis.fetch = originalFetch;
    }
  });

  it('1. 独立怒气通道：易怒反刍慢消退、共情心软快消气，且高怒气突破前额叶防线', () => {
    const baseTime = Date.UTC(2026, 6, 1, 14, 0, 0);

    // 易怒且低共情 vs 平和且高共情
    const hotHead = createDefaultState({ now: baseTime });
    hotHead.self_model.traits.reactivity = 0.9;
    hotHead.self_model.traits.empathy = 0.1;

    const gentle = createDefaultState({ now: baseTime });
    gentle.self_model.traits.reactivity = 0.15;
    gentle.self_model.traits.empathy = 0.9;

    const offenseDelta = { valenceDelta: -0.4, arousalDelta: 0.3, angerDelta: 0.45, isOffended: true };
    hotHead.mood = updateMood(hotHead, offenseDelta, { currentDate: baseTime });
    gentle.mood = updateMood(gentle, offenseDelta, { currentDate: baseTime });

    expect(hotHead.mood.anger).toBeGreaterThan(gentle.mood.anger);

    // 同样设怒气为 0.8、脆弱度为 0.2，对比自然衰减与诚恳道歉响应
    hotHead.mood.anger = 0.8;
    gentle.mood.anger = 0.8;
    hotHead.mood.vulnerability = 0.2;
    gentle.mood.vulnerability = 0.2;
    const hotAfter4h = applyTimeDecay(hotHead.mood, 4, hotHead.self_model.traits);
    const gentleAfter4h = applyTimeDecay(gentle.mood, 4, gentle.self_model.traits);
    expect(hotAfter4h.anger).toBeGreaterThan(gentleAfter4h.anger + 0.15);

    // 面对诚恳道歉/示弱：高共情者脆弱度增幅更大、消气更快
    const apologyDelta = { valenceDelta: 0.15, vulnerabilityDelta: 0.25, isApologyOrWeakness: true };
    const hotAfterApology = updateMood(hotHead, apologyDelta, { currentDate: baseTime });
    const gentleAfterApology = updateMood(gentle, apologyDelta, { currentDate: baseTime });
    expect(gentleAfterApology.anger).toBeLessThan(hotAfterApology.anger);
    expect(gentleAfterApology.vulnerability).toBeGreaterThan(hotAfterApology.vulnerability);

    // 怒气突破临界点 (> 0.45) 明显拉低表达抑制阈值
    const calmState = createDefaultState({ now: baseTime });
    calmState.mood.anger = 0.1;
    const furiousState = createDefaultState({ now: baseTime });
    furiousState.mood.anger = 0.9;

    const calmInhib = calculateInhibitionThreshold(calmState, baseTime);
    const furiousInhib = calculateInhibitionThreshold(furiousState, baseTime);
    expect(calmInhib.breakdown.angerDiscount).toBe(0);
    expect(furiousInhib.breakdown.angerDiscount).toBeGreaterThan(0.18);
    expect(furiousInhib.inhibitionThreshold).toBeLessThan(calmInhib.inhibitionThreshold - 0.15);
  });

  it('2. 自定义作息窗口（sleepSchedule）与低精力疲惫折扣（energy）', () => {
    // 夜猫子角色：深夜窗口设为 01:00–07:00
    const nightOwl = createDefaultState();
    nightOwl.self_model.profile.sleepSchedule = {
      lateNightStartHour: 1,
      lateNightEndHour: 7,
    };

    expect(isHourInLateNightWindow(23, nightOwl.self_model.profile.sleepSchedule).isLateNight).toBe(false);
    expect(isHourInLateNightWindow(5, nightOwl.self_model.profile.sleepSchedule).isLateNight).toBe(true);

    const at2330 = new Date(2026, 6, 1, 23, 30, 0);
    const at0530 = new Date(2026, 6, 2, 5, 30, 0);
    const inhib2330 = calculateInhibitionThreshold(nightOwl, at2330);
    const inhib0530 = calculateInhibitionThreshold(nightOwl, at0530);

    expect(inhib2330.breakdown.isLateNight).toBe(false);
    expect(inhib2330.breakdown.sleepWindow).toBe('01:00-07:00');
    expect(inhib0530.breakdown.isLateNight).toBe(true);
    expect(inhib0530.breakdown.circadianDiscount).toBe(0.22);
    expect(inhib0530.inhibitionThreshold).toBeLessThan(inhib2330.inhibitionThreshold - 0.15);

    // 精力疲惫折扣：energy=0.10 比 energy=0.90 抑制防线更低
    const rested = createDefaultState();
    rested.mood.energy = 0.9;
    const exhausted = createDefaultState();
    exhausted.mood.energy = 0.1;

    const dayNoon = new Date(2026, 6, 1, 14, 0, 0);
    const restedInhib = calculateInhibitionThreshold(rested, dayNoon);
    const exhaustedInhib = calculateInhibitionThreshold(exhausted, dayNoon);
    expect(restedInhib.breakdown.energyDiscount).toBe(0);
    expect(exhaustedInhib.breakdown.energyDiscount).toBeGreaterThan(0.05);
    expect(exhaustedInhib.inhibitionThreshold).toBeLessThan(restedInhib.inhibitionThreshold);
  });

  it('3. 6 维表达外露度（口是心非 vs 直率）、静态人设锚点、二阶镜像认知与 Token 估算', () => {
    const tsundere = createDefaultState();
    tsundere.self_model.traits.expressiveness = 0.05;
    tsundere.self_model.traits.guard = 0.85;
    tsundere.self_model.profile.coreValues = ['重承诺', '尊重边界'];
    tsundere.self_model.profile.speechStyle = '简短克制，偶尔嘴硬';
    tsundere.self_model.mirrorCognition = {
      perceivedSelfByUser: '对方觉得我嘴硬心软',
      observedUserAdaptations: ['对方会特意放柔语气迁就我'],
    };

    const candid = createDefaultState();
    candid.self_model.traits.expressiveness = 0.95;
    candid.self_model.traits.guard = 0.15;

    const tsundereStance = computeInteractionStance(tsundere, tsundere.lastSignals);
    const candidStance = computeInteractionStance(candid, candid.lastSignals);

    expect(tsundereStance.stanceVector.directness).toBeLessThan(0.25);
    expect(candidStance.stanceVector.directness).toBeGreaterThan(0.8);

    const prompt = buildInjectionPrompt({
      state: tsundere,
      stance: tsundereStance,
      maxChars: 1400,
    });
    expect(prompt).toContain('口是心非');
    expect(prompt).toContain('重承诺');
    expect(prompt).toContain('简短克制，偶尔嘴硬');
    expect(prompt).toContain('对方觉得我嘴硬心软');
    expect(prompt).toContain('对方会特意放柔语气迁就我');

    // Token 估算验证（空串为 0，中英文混排返回合理正整数）
    expect(estimateTokenCount('')).toBe(0);
    const mixedTokens = estimateTokenCount('[当前内在状态] 情绪偏低落，User warmth is high (0.85).');
    expect(mixedTokens).toBeGreaterThan(10);
    expect(mixedTokens).toBeLessThan(60);
  });

  it('4. 多轮 EMA 姿态追踪、高冷社交阻力调制亲密度与 6 维睡眠巩固', () => {
    const now = Date.UTC(2026, 6, 1, 20, 0, 0);

    // 高冷高防备角色 vs 热情低防备角色，面对普通寒暄（userWarmth=0.45）的亲密度阻力差异
    const aloofSelf = createDefaultState({ now }).self_model;
    aloofSelf.traits.warmth = 0.1;
    aloofSelf.traits.guard = 0.9;

    const warmSelf = createDefaultState({ now }).self_model;
    warmSelf.traits.warmth = 0.85;
    warmSelf.traits.guard = 0.15;

    const lukewarmSignals = {
      userWarmth: 0.45,
      userCaution: 0.35,
      friction: 0.1,
      encouragement: 0.2,
      emotionalSupply: 0.0,
    };
    const ardentSignals = {
      userWarmth: 0.95,
      userCaution: 0.1,
      friction: 0.0,
      encouragement: 0.9,
      emotionalSupply: 0.85,
    };

    const aloofLukewarmGain = modulateIntimacyDelta(0.02, aloofSelf, lukewarmSignals);
    const warmLukewarmGain = modulateIntimacyDelta(0.02, warmSelf, lukewarmSignals);
    const aloofArdentGain = modulateIntimacyDelta(0.02, aloofSelf, ardentSignals);

    expect(aloofLukewarmGain).toBeLessThan(warmLukewarmGain * 0.65);
    expect(aloofArdentGain).toBeGreaterThan(aloofLukewarmGain * 1.4);

    // 多轮 EMA 累积追踪
    let stats = createDefaultState({ now }).signalStats;
    for (let i = 0; i < 4; i += 1) {
      stats = updateSignalStats(stats, ardentSignals, 0.35);
    }
    expect(stats.sampleCount).toBe(4);
    expect(stats.emaWarmth).toBeGreaterThan(0.8);
    expect(stats.emaSupply).toBeGreaterThan(0.6);

    // 快速抽取更新 anger / mirrorCognition / signalStats
    const baseState = createDefaultState({ now });
    baseState.relationship.intimacy = 0.54;
    const afterFast = applyFastExtraction(
      baseState,
      {
        moodDelta: { valenceDelta: -0.2, angerDelta: 0.35, isOffended: true },
        observedSignals: {
          userWarmth: 0.35,
          userCaution: 0.78,
          friction: 0.4,
          encouragement: 0.1,
          emotionalSupply: -0.45,
        },
        mirrorUpdate: {
          perceivedSelfByUser: '对方觉得我今天火气很大',
          observedAdaptation: '对方说话突然变得小心翼翼',
        },
        intimacyDelta: 0.01,
      },
      now,
    );
    expect(afterFast.mood.anger).toBeGreaterThan(0.1);
    expect(afterFast.signalStats.sampleCount).toBe(1);
    expect(afterFast.self_model.mirrorCognition.perceivedSelfByUser).toBe('对方觉得我今天火气很大');
    expect(afterFast.self_model.mirrorCognition.observedUserAdaptations).toContain(
      '对方说话突然变得小心翼翼',
    );

    // 睡眠巩固：6 维 traits 钳制在 ±0.05，支持 mirrorCognitionUpdate 与 intimacyAdjustment 阶段跃迁
    const afterSleep = applySleepConsolidation(
      afterFast,
      {
        selfTraitAdjustments: { empathy: 0.8, expressiveness: -0.9 },
        userTraitAdjustments: { empathy: -0.4 },
        mirrorCognitionUpdate: {
          perceivedSelfByUser: '对方知道我容易炸毛但其实不记仇',
          newAdaptations: ['对方学会了先顺毛再讲道理'],
        },
        intimacyAdjustment: 0.25, // 应被钳制为 +0.05 -> 跨过 0.55 进入 ambiguous
      },
      now + 3600000,
    );
    expect(afterSleep.self_model.traits.empathy).toBeCloseTo(0.55, 6);
    expect(afterSleep.self_model.traits.expressiveness).toBeCloseTo(0.45, 6);
    expect(afterSleep.user_model.traits.empathy).toBeCloseTo(0.45, 6);
    expect(afterSleep.relationship.stage).toBe(RELATIONSHIP_STAGES.AMBIGUOUS);
    expect(afterSleep.self_model.mirrorCognition.observedUserAdaptations).toContain(
      '对方学会了先顺毛再讲道理',
    );
  });

  it('5. 全局默认后台文本 API 继承、第 5 槽位 Quick Evaluator 与 429/503 自动重试', async () => {
    const provider = createProvider({
      id: 'prov_default',
      name: '默认推理渠道',
      baseUrl: 'https://api.example.com/v1/',
      apiKey: 'sk-default-key',
    });

    const settings = createDefaultSettings({
      providers: [provider],
      defaultTextBackend: {
        providerId: 'prov_default',
        model: 'Qwen/Qwen2.5-7B-Instruct',
      },
      routing: {
        quickEvaluator: { enabled: true, providerId: '', model: '', timeoutMs: 2500 },
        fastExtractor: { enabled: true, providerId: '', model: '', timeoutMs: 12000 },
        deepConsolidator: {
          enabled: true,
          providerId: '',
          model: '',
          timeoutMs: 30000,
          reuseFastExtractor: false,
        },
      },
    });

    const capturedModels = [];
    let attemptCount = 0;
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      capturedModels.push(body.model);
      attemptCount += 1;
      if (attemptCount === 1) {
        return makeMockResponse(429, { error: { message: 'Rate limit exceeded' } });
      }
      return makeMockResponse(200, {
        choices: [{ message: { content: '{"observedSignals":{"userWarmth":0.8}}' } }],
      });
    };

    // fastExtractor 留空渠道与模型 -> 继承 defaultTextBackend，并在首次 429 后自动重试一次成功
    const fastRes = await callFastExtract(
      settings,
      [{ role: 'user', content: 'test' }],
      { fetchImpl: mockFetch },
    );
    expect(fastRes.ok).toBe(true);
    expect(attemptCount).toBe(2);
    expect(capturedModels).toEqual(['Qwen/Qwen2.5-7B-Instruct', 'Qwen/Qwen2.5-7B-Instruct']);

    // quickEvaluator 留空渠道与模型 -> 同样继承 defaultTextBackend 并支持探针测试
    const quickMsgs = buildQuickEvalPrompt(createDefaultState(), '今天心情不错呀！', []);
    expect(quickMsgs).toHaveLength(2);
    const quickRes = await callQuickEval(settings, quickMsgs, {
      fetchImpl: async () =>
        makeMockResponse(200, {
          choices: [{ message: { content: '{"observedSignals":{"userWarmth":0.9},"moodDelta":{"valenceDelta":0.2}}' } }],
        }),
    });
    expect(quickRes.ok).toBe(true);

    const probe = await testSlotConnection(settings, ROUTING_SLOTS.QUICK_EVALUATOR, {
      fetchImpl: async () =>
        makeMockResponse(200, { choices: [{ message: { content: '{"ok":true}' } }] }),
    });
    expect(probe.ok).toBe(true);
    expect(probe.message).toContain('连接成功');
  });

  it('6. 生成前当轮即时情绪响应、Quick Evaluator 降级与跨天自动补跑睡眠巩固', async () => {
    const yesterday = new Date(2026, 6, 1, 21, 0, 0);
    const todayNoon = new Date(2026, 6, 2, 13, 0, 0);

    /** @type {Array<{ text: string }>} */
    const injectedLog = [];
    const mockChat = [
      { is_user: true, mes: '你怎么又爽约了！！气死我了！', send_date: todayNoon.getTime() },
    ];

    globalThis.SillyTavern = {
      getContext: () => ({
        characterId: 0,
        characters: [{ name: '林夏', avatar: 'linxia.png' }],
        chatId: 'chat_v030_pregen',
        chat: mockChat,
        extension_prompt_types: { IN_CHAT: 1 },
        extension_prompt_roles: { SYSTEM: 0 },
        setExtensionPrompt: (_id, text) => injectedLog.push({ text }),
        event_types: {},
        eventSource: { on() {}, off() {} },
      }),
    };

    const sessionKey = 'linxia.png::chat_v030_pregen';
    const seed = createDefaultState({
      now: yesterday.getTime(),
      characterId: 'linxia.png',
      chatId: 'chat_v030_pregen',
    });
    seed.self_model.triggers.landmines = ['爽约'];
    seed.self_model.traits.reactivity = 0.85;
    seed.meta.turnCount = 3;
    seed.meta.updatedAt = yesterday.getTime();
    seed.meta.lastConsolidatedAt = yesterday.getTime() - 3600000;
    seed.episodic_memories = [
      createEpisodicMemory(
        {
          id: 'mem_old_yesterday',
          summary: '2026年5月1日聊起买了一支18元的黑色签字笔',
          keywords: ['签字笔'],
          emotionTag: { valence: 0, arousal: 0.1 },
          strength: 0.2,
          createdAt: yesterday.getTime() - 30 * 86400000,
          lastRecalledAt: yesterday.getTime() - 30 * 86400000,
        },
        { now: yesterday.getTime() },
      ),
    ];
    await saveSessionState(sessionKey, seed);

    let sleepConsolidationCalled = 0;
    let quickEvalCalled = 0;
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      const sysPrompt = body.messages?.[0]?.content || '';
      if (sysPrompt.includes('极速语义情绪与互动姿态评估器')) {
        quickEvalCalled += 1;
        // 模拟快速评估接口正常返回，覆盖当轮怒气与摩擦
        return makeMockResponse(200, {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  observedSignals: {
                    userWarmth: 0.12,
                    userCaution: 0.2,
                    friction: 0.88,
                    encouragement: 0.0,
                    emotionalSupply: -0.75,
                  },
                  moodDelta: {
                    valenceDelta: -0.45,
                    arousalDelta: 0.35,
                    angerDelta: 0.55,
                    isOffended: true,
                  },
                }),
              },
            },
          ],
        });
      }
      if (sysPrompt.includes('睡眠期深度巩固器')) {
        sleepConsolidationCalled += 1;
        return makeMockResponse(200, {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  fuzzedMemories: [
                    { id: 'mem_old_yesterday', fuzzySummary: '好像很久以前随口聊过买签字笔的事' },
                  ],
                  newInteractionRules: ['约定好的事尽量不要爽约'],
                }),
              },
            },
          ],
        });
      }
      return makeMockResponse(404, 'not found');
    };

    const prov = createProvider({
      id: 'p_v030',
      name: 'Mock',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-test',
    });

    await initHumanMind();
    await saveAndReloadSettings(
      createDefaultSettings({
        providers: [prov],
        defaultTextBackend: { providerId: 'p_v030', model: 'fast-mini' },
        routing: {
          quickEvaluator: { enabled: true, providerId: '', model: '', timeoutMs: 2000 },
          deepConsolidator: {
            enabled: true,
            providerId: '',
            model: '',
            timeoutMs: 10000,
            reuseFastExtractor: false,
          },
        },
        behavior: {
          enabled: true,
          enableTimeOverride: true,
          simulatedTimeMs: todayNoon.getTime(),
          autoConsolidateOnIdle: true,
        },
      }),
    );

    // 同步确认本地规则也能捕捉踩雷即时怒气偏移
    const localDelta = derivePreGenMoodDelta(
      { userWarmth: 0.1, userCaution: 0.2, friction: 0.85, encouragement: 0, emotionalSupply: -0.7 },
      '你怎么又爽约了！！',
      seed.self_model,
      seed.mood,
    );
    expect(localDelta).not.toBeNull();
    expect(localDelta.isOffended).toBe(true);
    expect(localDelta.angerDelta).toBeGreaterThan(0.3);

    // 触发拦截器：当轮即时更新怒气 + 触发跨天后台睡眠巩固
    await globalThis.humanMindIntercept(mockChat, 4096, () => {}, 'normal');
    await waitForSessionQueue(sessionKey);

    const snap = getRuntimeSnapshot();
    expect(quickEvalCalled).toBe(1);
    expect(snap.lastDebugTrace.usedQuickEvaluator).toBe(true);
    expect(snap.lastDebugTrace.mood.anger).toBeGreaterThan(0.2);
    expect(snap.lastDebugTrace.estimatedTokens).toBeGreaterThan(0);
    expect(injectedLog.length).toBeGreaterThan(0);

    // 验证跨天后台睡眠巩固已被自动触发并落盘
    expect(sleepConsolidationCalled).toBe(1);
    const updatedState = await getSessionState(sessionKey);
    expect(updatedState.episodic_memories[0].isFuzzed).toBe(true);
    expect(updatedState.relationship.interactionRules).toContain('约定好的事尽量不要爽约');

    // 验证第 5 槽位断网时自动无感降级到本地规则估算且绝不阻塞生成
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    const countBeforeOffline = injectedLog.length;
    await globalThis.humanMindIntercept(mockChat, 4096, () => {}, 'normal');
    expect(injectedLog.length).toBe(countBeforeOffline + 1);
    expect(getRuntimeSnapshot().lastDebugTrace.usedQuickEvaluator).toBe(false);
  });

  it('7. 整库全量导出与还原（多角色会话 + 全局 API 配置）及坏包拦截', async () => {
    const s1 = createDefaultState({ characterId: 'char_a', chatId: 'chat_1' });
    s1.self_model.facts.push(createFact({ key: '宠物', value: '养了一只黑猫' }));
    s1.suppressed_memories.push(createSuppressedMemory({ content: '很珍惜你的陪伴' }));

    const s2 = createDefaultState({ characterId: 'char_b', chatId: 'chat_2' });
    s2.relationship.intimacy = 0.85;
    s2.relationship.stage = RELATIONSHIP_STAGES.INTIMATE;

    await saveSessionState('char_a::chat_1', s1);
    await saveSessionState('char_b::chat_2', s2);
    await saveSettings(
      createDefaultSettings({
        providers: [createProvider({ id: 'p_keep', name: '保留渠道', baseUrl: 'https://keep.local/v1', apiKey: 'sk-keep' })],
        defaultTextBackend: { providerId: 'p_keep', model: 'keep-model' },
      }),
    );

    const backupRes = await exportFullDatabaseBackup();
    expect(backupRes.ok).toBe(true);
    const backupJson = backupRes.json;
    const directBackup = JSON.parse(await exportFullBackup());
    expect(JSON.parse(backupJson).sessions).toEqual(directBackup.sessions);
    expect(JSON.parse(backupJson).settings).toEqual(directBackup.settings);

    // 模拟清库（换设备 / 重装浏览器）
    clearMemoryBackend();
    expect(await listSessions()).toHaveLength(0);
    expect((await getSettings()).providers).toHaveLength(0);

    // 整库还原
    const restoreRes = await importFullDatabaseBackup(backupJson);
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.importedSessionCount).toBe(2);

    const restoredS1 = await getSessionState('char_a::chat_1');
    const restoredS2 = await getSessionState('char_b::chat_2');
    const restoredSettings = await getSettings();

    expect(restoredS1.self_model.facts[0].value).toBe('养了一只黑猫');
    expect(restoredS2.relationship.intimacy).toBe(0.85);
    expect(restoredSettings.defaultTextBackend.model).toBe('keep-model');
    expect(restoredSettings.providers[0].name).toBe('保留渠道');

    // 损坏 JSON 与错误格式拦截
    const badJsonRes = await importFullBackup('{broken');
    expect(badJsonRes.ok).toBe(false);
    const wrongFormatRes = await importFullBackup(JSON.stringify({ format: 'OtherApp' }));
    expect(wrongFormatRes.ok).toBe(false);
  });
});
