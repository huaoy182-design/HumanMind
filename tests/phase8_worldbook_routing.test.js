import { afterEach, describe, expect, it } from 'vitest';
import {
  ROUTING_SLOTS,
  createDefaultSettings,
  createDefaultState,
} from '../core/schema.js';
import {
  applyGeneralBackendPreset,
  applySiliconFlowVectorPreset,
  callCharacterBootstrap,
  fetchProviderModels,
} from '../adapters/apiRouter.js';
import { getCharacterWorldBookProfile } from '../adapters/stBridge.js';
import {
  clearMemoryBackend,
  getSessionState,
} from '../adapters/storageIdb.js';
import {
  bootstrapCharacterFromWorldInfo,
  getPersistedSessions,
  getRuntimeSnapshot,
  getSessionStateByKey,
  initHumanMind,
  refreshActiveSession,
  resetRuntimeForTests,
  saveAndReloadSettings,
  updateStateFromDebug,
  waitForSessionQueue,
} from '../index.js';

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

describe('Phase 8: 双 API 分工（硅基流动=向量/精排 + 通用主力 API=其他任务）与新角色世界书自动建档', () => {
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

  it('1. 硅基流动一键预设专职向量/精排，通用主力 API 一键预设接管其余所有文本推理任务', () => {
    const initial = createDefaultSettings();
    const step1 = applySiliconFlowVectorPreset(initial, { apiKey: 'sk-sf-vector' });

    expect(step1.settings.routing.embedding.providerId).toBe('provider_siliconflow');
    expect(step1.settings.routing.embedding.model).toBe('BAAI/bge-m3');
    expect(step1.settings.routing.reranker.providerId).toBe('provider_siliconflow');
    expect(step1.settings.routing.reranker.model).toBe('BAAI/bge-reranker-v2-m3');

    const step2 = applyGeneralBackendPreset(step1.settings, {
      provider: { baseUrl: 'https://general.example.com/v1', apiKey: 'sk-general-llm' },
      defaultModel: 'gemini-2.5-flash',
    });

    // 确认双 API 清晰分工，互不覆盖
    expect(step2.settings.providers).toHaveLength(2);
    expect(step2.settings.routing.embedding.providerId).toBe('provider_siliconflow');
    expect(step2.settings.routing.reranker.providerId).toBe('provider_siliconflow');
    expect(step2.settings.defaultTextBackend).toEqual({
      providerId: 'provider_general_llm',
      model: 'gemini-2.5-flash',
    });
    expect(step2.settings.routing[ROUTING_SLOTS.FAST_EXTRACTOR].providerId).toBe('');
    expect(step2.settings.routing[ROUTING_SLOTS.QUICK_EVALUATOR].providerId).toBe('');
  });

  it('2. stBridge.getCharacterWorldBookProfile 应合并角色卡内置 character_book 与外部绑定世界书并过滤禁用/无关条目', async () => {
    const mockCtx = {
      characterId: 0,
      chatId: 'chat_lore_01',
      characters: [
        {
          name: '沈清秋',
          avatar: 'shen.png',
          description: '表面冷静疏离的古籍修复师。',
          personality: '外冷内热，嘴硬心软。',
          scenario: '深夜古籍馆内。',
          data: {
            character_book: {
              entries: [
                {
                  comment: '隐藏心事',
                  keys: ['沈清秋', '秘密'],
                  content: '沈清秋一直默默珍藏着对方送的旧钢笔，嘴上不说但很在意。',
                  order: 10,
                },
                {
                  comment: '已禁用草稿',
                  disable: true,
                  content: '这条不该被读取。',
                  order: 1,
                },
              ],
            },
            extensions: {
              world: '古籍馆世界观',
            },
          },
        },
      ],
      async loadWorldInfo(worldName) {
        if (worldName !== '古籍馆世界观') return null;
        return {
          entries: {
            '0': {
              comment: '沈清秋的作息与禁忌',
              key: ['沈清秋', '作息'],
              content: '沈清秋是资深夜猫子，凌晨两三点才睡；绝对雷区：随意弄脏古籍、爽约。',
              order: 5,
            },
            '1': {
              comment: '路人甲设定',
              key: ['保安老张'],
              content: '老张每天早上六点开门，和主角无直接交集。',
              order: 20,
            },
            '2': {
              comment: '世界常驻基调',
              constant: true,
              content: '雨夜的旧书馆氛围安静克制。',
              order: 3,
            },
          },
        };
      },
    };

    const profile = await getCharacterWorldBookProfile(mockCtx);
    expect(profile).not.toBeNull();
    expect(profile.characterName).toBe('沈清秋');
    expect(profile.worldNames).toEqual(['古籍馆世界观']);
    // 包含常驻条目 + 命中角色名条目 + 角色内置书条目，排除禁用条目与无关路人条目
    const titles = profile.loreEntries.map((e) => e.title);
    expect(titles).toContain('隐藏心事');
    expect(titles).toContain('沈清秋的作息与禁忌');
    expect(titles).toContain('世界常驻基调');
    expect(titles).not.toContain('已禁用草稿');
    expect(titles).not.toContain('路人甲设定');
    expect(profile.combinedText).toContain('古籍修复师');
    expect(profile.combinedText).toContain('资深夜猫子');
  });

  it('3. 新角色首次出现时自动读取世界书，通过「通用主力 API」自动完善面板且绝不误用硅基流动向量接口', async () => {
    const requestedUrls = [];
    globalThis.fetch = async (url) => {
      requestedUrls.push(String(url));
      return makeMockResponse(200, {
        choices: [
          {
            message: {
              content: JSON.stringify({
                selfTraits: {
                  warmth: 0.2,
                  reactivity: 0.45,
                  dominance: 0.55,
                  guard: 0.85,
                  empathy: 0.72,
                  expressiveness: 0.18,
                },
                approachIntent: 0.25,
                selfAwareness: '知道自己习惯用冷淡掩饰在意',
                mirrorCognition: {
                  perceivedSelfByUser: '对方大概觉得我很难接近',
                  observedUserAdaptations: [],
                },
                profile: {
                  coreValues: ['珍视旧物', '信守承诺'],
                  speechStyle: '克制简短，偶尔嘴硬',
                  sleepSchedule: { lateNightStartHour: 1, lateNightEndHour: 7 },
                },
                triggers: {
                  landmines: ['爽约', '弄脏古籍'],
                  soothers: ['热乌龙茶'],
                },
                selfFacts: [
                  { key: '职业', value: '古籍修复师', confidence: 0.95 },
                  { key: '作息', value: '习惯凌晨两点后入睡', confidence: 0.95 },
                ],
                graphTriples: [
                  { source: '沈清秋', relation: '珍藏', target: '旧钢笔' },
                ],
                initialSuppressed: [
                  {
                    content: '其实一直偷偷留着你送的旧钢笔',
                    minIntimacy: 0.65,
                    requiredLowInhibition: 0.35,
                  },
                ],
                initialMood: { baselineValence: -0.05, baselineArousal: 0.25, baselineAnger: 0 },
              }),
            },
          },
        ],
      });
    };

    const stContext = {
      characterId: 0,
      chatId: 'chat_new_char_01',
      characters: [
        {
          name: '沈清秋',
          avatar: 'shen.png',
          description: '古籍修复师',
          data: {
            extensions: { world: '古籍馆世界观' },
          },
        },
      ],
      chat: [],
      extension_prompt_types: { IN_CHAT: 1 },
      extension_prompt_roles: { SYSTEM: 0 },
      setExtensionPrompt() {},
      event_types: {},
      eventSource: { on() {}, off() {} },
      async loadWorldInfo() {
        return {
          entries: {
            '0': {
              comment: '沈清秋背景',
              key: ['沈清秋'],
              content: '沈清秋是古籍修复师，夜猫子，雷区：爽约，藏着旧钢笔。',
            },
          },
        };
      },
    };
    globalThis.SillyTavern = { getContext: () => stContext };

    // 配置双 API：硅基流动（向量/精排）+ 通用主力 API（其余所有事）
    const sfSetup = applySiliconFlowVectorPreset(createDefaultSettings(), { apiKey: 'sk-sf' });
    const dualSetup = applyGeneralBackendPreset(sfSetup.settings, {
      provider: { baseUrl: 'https://general-brain.local/v1', apiKey: 'sk-general' },
      defaultModel: 'gemini-2.5-flash',
    });
    await saveAndReloadSettings(dualSetup.settings);

    // 模拟新角色首次打开会话 -> 自动读取世界书并完善面板
    await initHumanMind();
    const sessionKey = 'shen.png::chat_new_char_01';
    await waitForSessionQueue(sessionKey);

    // 严格验证调用的是「通用主力 API」，而不是硅基流动！
    expect(requestedUrls).toEqual(['https://general-brain.local/v1/chat/completions']);

    const state = await getSessionState(sessionKey);
    expect(state.meta.bootstrappedAt).not.toBeNull();
    expect(state.meta.bootstrapSource).toBe('llm');
    expect(state.self_model.traits.warmth).toBe(0.2);
    expect(state.self_model.traits.expressiveness).toBe(0.18);
    expect(state.self_model.profile.coreValues).toEqual(['珍视旧物', '信守承诺']);
    expect(state.self_model.profile.speechStyle).toBe('克制简短，偶尔嘴硬');
    expect(state.self_model.profile.sleepSchedule).toEqual({
      lateNightStartHour: 1,
      lateNightEndHour: 7,
    });
    expect(state.self_model.triggers.landmines).toContain('爽约');
    expect(state.self_model.facts.some((f) => f.key === '职业' && f.value === '古籍修复师')).toBe(true);
    expect(state.graph_edges.some((e) => e.target === '旧钢笔')).toBe(true);
    expect(state.suppressed_memories.some((s) => s.content.includes('旧钢笔'))).toBe(true);

    // 再次切换回同一会话：不应重复请求覆写
    await refreshActiveSession();
    await waitForSessionQueue(sessionKey);
    expect(requestedUrls).toHaveLength(1);
    expect(getRuntimeSnapshot().activeState.self_model.profile.speechStyle).toBe('克制简短，偶尔嘴硬');
  });

  it('4. 未配置通用主力 API 时，新角色出现仍自动降级为本地规则解析世界书并完善面板', async () => {
    const stContext = {
      characterId: 0,
      chatId: 'chat_local_fallback',
      characters: [
        {
          name: '顾凛',
          avatar: 'gulin.png',
          description: '习惯熬夜的独立游戏制作人。雷区：催更、剧透。价值观：独立、真诚。语言风格：直白吐槽。',
          data: {
            character_book: {
              entries: [
                {
                  comment: '工作室习惯',
                  keys: ['顾凛'],
                  content: '每天凌晨才睡，喜欢喝冰美式。',
                },
              ],
            },
          },
        },
      ],
      chat: [],
      extension_prompt_types: { IN_CHAT: 1 },
      extension_prompt_roles: { SYSTEM: 0 },
      setExtensionPrompt() {},
      event_types: {},
      eventSource: { on() {}, off() {} },
    };
    globalThis.SillyTavern = { getContext: () => stContext };

    // 仅配置了硅基流动向量 API，没有配置通用主力 API
    const sfOnly = applySiliconFlowVectorPreset(createDefaultSettings(), { apiKey: 'sk-sf' });
    await saveAndReloadSettings(sfOnly.settings);

    const bootstrapCall = await callCharacterBootstrap(sfOnly.settings, [{ role: 'user', content: 'hi' }]);
    expect(bootstrapCall.ok).toBe(false);

    await initHumanMind();
    const sessionKey = 'gulin.png::chat_local_fallback';
    await waitForSessionQueue(sessionKey);

    const state = await getSessionState(sessionKey);
    expect(state.meta.bootstrapSource).toBe('local');
    expect(state.self_model.profile.sleepSchedule).toEqual({
      lateNightStartHour: 1,
      lateNightEndHour: 7,
    });
    expect(state.self_model.triggers.landmines).toContain('催更');
    expect(state.self_model.profile.coreValues).toContain('独立');
    expect(state.self_model.profile.speechStyle).toBe('直白吐槽');
    expect(state.self_model.facts.some((f) => f.key === '工作室习惯')).toBe(true);

    // 手动强制重新建档也正常工作
    const manualRes = await bootstrapCharacterFromWorldInfo({ force: true });
    expect(manualRes.ok).toBe(true);
    expect(manualRes.source).toBe('local');
  });

  it('5. 一角色一独立面板：切换不同角色各自独立建档、互不串联，且悬浮窗可随时按 sessionKey 查看每个角色进度', async () => {
    let activeIdx = 0;
    let activeChat = 'chat_char_a';
    const characters = [
      {
        name: '角色甲',
        avatar: 'char_a.png',
        description: '冷淡寡言的剑客。雷区：背叛。价值观：正义。',
        data: { character_book: { entries: [{ comment: '剑客背景', content: '常年隐居雪山。' }] } },
      },
      {
        name: '角色乙',
        avatar: 'char_b.png',
        description: '热情开朗的咖啡师，习惯早睡。喜好：拿铁。语言风格：俏皮温暖。',
        data: { character_book: { entries: [{ comment: '咖啡馆', content: '在街角经营手冲咖啡馆。' }] } },
      },
    ];

    globalThis.SillyTavern = {
      getContext: () => ({
        characterId: activeIdx,
        chatId: activeChat,
        characters,
        chat: [],
        extension_prompt_types: { IN_CHAT: 1 },
        extension_prompt_roles: { SYSTEM: 0 },
        setExtensionPrompt() {},
        event_types: {},
        eventSource: { on() {}, off() {} },
      }),
    };

    // 打开角色甲
    await initHumanMind();
    await waitForSessionQueue('char_a.png::chat_char_a');

    // 切换到角色乙
    activeIdx = 1;
    activeChat = 'chat_char_b';
    await refreshActiveSession();
    await waitForSessionQueue('char_b.png::chat_char_b');

    const sessions = await getPersistedSessions();
    expect(sessions.map((s) => s.sessionKey).sort()).toEqual([
      'char_a.png::chat_char_a',
      'char_b.png::chat_char_b',
    ]);

    const stateA = await getSessionStateByKey('char_a.png::chat_char_a');
    const stateB = await getSessionStateByKey('char_b.png::chat_char_b');

    expect(stateA.self_model.facts.some((f) => f.key === '剑客背景')).toBe(true);
    expect(stateA.self_model.facts.some((f) => f.key === '咖啡馆')).toBe(false);
    expect(stateA.self_model.triggers.landmines).toContain('背叛');

    expect(stateB.self_model.facts.some((f) => f.key === '咖啡馆')).toBe(true);
    expect(stateB.self_model.facts.some((f) => f.key === '剑客背景')).toBe(false);
    expect(stateB.self_model.profile.speechStyle).toBe('俏皮温暖');
    expect(stateB.self_model.profile.sleepSchedule.lateNightStartHour).toBe(22);

    // 悬浮窗在活跃角色为乙时，切到角色甲并修改其亲密度与性格，绝不串联污染角色乙
    const editARes = await updateStateFromDebug((draft) => {
      draft.relationship.intimacy = 0.78;
      draft.self_model.traits.warmth = 0.12;
    }, 'char_a.png::chat_char_a');
    expect(editARes.ok).toBe(true);
    const updatedA = await getSessionStateByKey('char_a.png::chat_char_a');
    const unchangedB = await getSessionStateByKey('char_b.png::chat_char_b');
    expect(updatedA.relationship.intimacy).toBe(0.78);
    expect(updatedA.self_model.traits.warmth).toBe(0.12);
    expect(unchangedB.relationship.intimacy).toBe(0);
    expect(unchangedB.self_model.traits.warmth).toBe(0.5);
  });

  it('6. 主力 API 自动索引可用模型列表（GET /models 兼容 data[] / models[] 变体及精准中文错误诊断）', async () => {
    const dual = applyGeneralBackendPreset(createDefaultSettings(), {
      provider: { baseUrl: 'https://relay.example.com/v1///', apiKey: 'sk-relay-123' },
      defaultModel: 'gemini-2.5-flash',
    }).settings;

    // 1. 标准 OpenAI { data: [{ id }] } 响应：自动去除 URL 尾斜杠、去重、按字母排序
    let capturedReq = null;
    const resOpenAI = await fetchProviderModels(dual, '', {
      fetchImpl: async (url, init) => {
        capturedReq = { url, init };
        return makeMockResponse(200, {
          object: 'list',
          data: [
            { id: 'gpt-4o-mini' },
            { id: 'deepseek-chat' },
            { id: 'gpt-4o-mini' },
            { id: 'gemini-2.5-flash' },
          ],
        });
      },
    });
    expect(capturedReq.url).toBe('https://relay.example.com/v1/models');
    expect(capturedReq.init.method).toBe('GET');
    expect(capturedReq.init.headers.Authorization).toBe('Bearer sk-relay-123');
    expect(resOpenAI.ok).toBe(true);
    expect(resOpenAI.models).toEqual(['deepseek-chat', 'gemini-2.5-flash', 'gpt-4o-mini']);
    expect(resOpenAI.message).toContain('3 个可用模型');

    // 2. 变体 { models: [{ name }] } 响应兼容
    const resVariant = await fetchProviderModels(dual, '', {
      fetchImpl: async () =>
        makeMockResponse(200, {
          models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.1:8b' }],
        }),
    });
    expect(resVariant.ok).toBe(true);
    expect(resVariant.models).toEqual(['llama3.1:8b', 'qwen2.5:7b']);

    // 3. 401 鉴权失败与 CORS 失败时返回精准中文诊断且绝不抛异常
    const res401 = await fetchProviderModels(dual, '', {
      fetchImpl: async () => makeMockResponse(401, { error: { message: 'Invalid key' } }),
    });
    expect(res401.ok).toBe(false);
    expect(res401.message).toContain('HTTP 401');

    const resCors = await fetchProviderModels(dual, '', {
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(resCors.ok).toBe(false);
    expect(resCors.message).toContain('CORS');
  });
});
