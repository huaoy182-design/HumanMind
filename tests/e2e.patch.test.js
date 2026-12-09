import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FACT_STATUSES,
  SUPPRESSED_STATUSES,
  createDefaultSettings,
  createDefaultState,
  createEpisodicMemory,
  createFact,
  createSuppressedMemory,
} from '../core/schema.js';
import { updateMood } from '../core/emotionEngine.js';
import {
  buildSessionKey,
  clearMemoryBackend,
  getSessionState,
  saveSessionState,
  saveSettings,
} from '../adapters/storageIdb.js';
import { callRerank, createSiliconFlowPreset } from '../adapters/apiRouter.js';
import {
  exportActiveSession,
  getRuntimeSnapshot,
  importActiveSession,
  initHumanMind,
  resetActiveSession,
  resetRuntimeForTests,
  runManualSleepConsolidation,
  saveAndReloadSettings,
  updateStateFromDebug,
  waitForSessionQueue,
} from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const MS_PER_DAY = 86400000;

/**
 * 构造兼容 fetch Response 的模拟响应对象。
 * @param {number} status
 * @param {unknown} body
 */
function makeMockResponse(status, body) {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: async () => textBody,
    json: async () => JSON.parse(textBody),
  };
}

describe('Phase 0-6 全仓库端到端冒烟与上线前加固验收', () => {
  const originalFetch = globalThis.fetch;
  const originalST = globalThis.SillyTavern;

  beforeEach(() => {
    clearMemoryBackend();
    resetRuntimeForTests();
  });

  afterEach(() => {
    resetRuntimeForTests();
    clearMemoryBackend();
    globalThis.fetch = originalFetch;
    if (originalST === undefined) {
      delete globalThis.SillyTavern;
    } else {
      globalThis.SillyTavern = originalST;
    }
  });

  it('端到端全链路：白天锁定 -> 深夜解锁 -> 脏JSON异步抽取+断网降级 -> 睡眠巩固 -> 快照导出清空还原', async () => {
    const dayDate = new Date(2026, 4, 15, 14, 0, 0); // 白天 14:00
    const nightDate = new Date(2026, 4, 16, 2, 0, 0); // 次日凌晨 02:00
    const charAvatar = 'LinQing.png';
    const chatId = 'chat_e2e_001';
    const sessionKey = buildSessionKey(charAvatar, chatId);

    /** @type {Array<{ key: string, text: string, pos: number, depth: number, role: number }>} */
    const injectedLog = [];
    /** @type {Map<string, Function[]>} */
    const eventListeners = new Map();
    const mockChat = [
      { is_user: true, mes: '今天天气不错，你最近在忙什么呀？', send_date: dayDate.getTime() },
    ];

    globalThis.SillyTavern = {
      getContext() {
        return {
          characterId: 0,
          characters: [{ avatar: charAvatar, name: '林清' }],
          chatId,
          chat: mockChat,
          extension_prompt_types: { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
          extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
          setExtensionPrompt(key, text, pos, depth, _scan, role) {
            injectedLog.push({ key, text, pos, depth, role });
          },
          event_types: {
            APP_READY: 'app_ready',
            MESSAGE_RECEIVED: 'message_received',
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_DELETED: 'message_deleted',
            CHARACTER_DELETED: 'character_deleted',
          },
          eventSource: {
            on(ev, fn) {
              if (!eventListeners.has(ev)) eventListeners.set(ev, []);
              eventListeners.get(ev).push(fn);
            },
            removeListener(ev, fn) {
              const list = eventListeners.get(ev) || [];
              eventListeners.set(
                ev,
                list.filter((item) => item !== fn),
              );
            },
          },
        };
      },
    };

    const emitSTEvent = (eventName) => {
      for (const fn of eventListeners.get(eventName) || []) {
        fn();
      }
    };

    // 预置会话初始状态（含旧 fact、14 天前低唤醒记忆、待解锁隐性心意）
    const initialState = createDefaultState({
      now: dayDate.getTime(),
      characterId: charAvatar,
      chatId,
    });
    initialState.relationship.intimacy = 0.72;
    initialState.relationship.stage = 'ambiguous';
    initialState.self_model.traits = {
      warmth: 0.35,
      reactivity: 0.55,
      dominance: 0.45,
      guard: 0.65,
    };
    initialState.user_model.facts = [
      createFact(
        {
          id: 'fact_status_old',
          key: '状态',
          value: '准备考研',
          status: FACT_STATUSES.ACTIVE,
        },
        { now: dayDate.getTime() - 10 * MS_PER_DAY },
      ),
    ];
    initialState.episodic_memories = [
      createEpisodicMemory(
        {
          id: 'mem_old_cafe',
          summary: '2026年5月1日下午3点花了68元在街角咖啡馆聊了2小时',
          fuzzySummary: '',
          keywords: ['咖啡馆', '聊天'],
          emotionTag: { valence: 0.2, arousal: 0.1 },
          importance: 0.5,
          strength: 1.0,
          createdAt: dayDate.getTime() - 14 * MS_PER_DAY,
          lastRecalledAt: dayDate.getTime() - 14 * MS_PER_DAY,
        },
        { now: dayDate.getTime() - 14 * MS_PER_DAY },
      ),
    ];
    initialState.suppressed_memories = [
      createSuppressedMemory(
        {
          id: 'sup_secret_1',
          content: '其实每次看到你发消息都会偷偷开心很久',
          minIntimacy: 0.65,
          requiredLowInhibition: 0.35,
          status: SUPPRESSED_STATUSES.SUPPRESSED,
        },
        { now: dayDate.getTime() },
      ),
    ];
    await saveSessionState(sessionKey, initialState);

    // 配置硅基流动渠道与 4 槽位（budget=900 字符，开启模拟时间白天 14:00）
    const sf = createSiliconFlowPreset({
      id: 'sf_e2e',
      apiKey: 'sk-e2e-test',
    });
    const settings = createDefaultSettings({
      providers: [sf],
      routing: {
        embedding: { enabled: true, providerId: 'sf_e2e', model: 'BAAI/bge-m3', timeoutMs: 2000 },
        reranker: { enabled: true, providerId: 'sf_e2e', model: 'BAAI/bge-reranker-v2-m3', timeoutMs: 2000 },
        fastExtractor: { enabled: true, providerId: 'sf_e2e', model: 'Qwen/Qwen2.5-7B-Instruct', timeoutMs: 5000 },
        deepConsolidator: { enabled: true, reuseFastExtractor: true, timeoutMs: 5000 },
      },
      behavior: {
        enabled: true,
        maxPromptChars: 900,
        enableTimeOverride: true,
        simulatedTimeMs: dayDate.getTime(),
        autoExtractOnMessage: true,
        autoConsolidateOnIdle: false,
      },
    });
    await saveSettings(settings);

    // 模拟网络状态：Embedding 与 Reranker 断网抛 CORS TypeError，验证全程无感降级不报错；
    // Chat Completions 按请求内容分别返回脏格式 Fast Extraction JSON 与 Sleep Consolidation JSON。
    let chatCallCount = 0;
    globalThis.fetch = async (url, init) => {
      const targetUrl = String(url);
      if (targetUrl.endsWith('/embeddings') || targetUrl.endsWith('/rerank')) {
        throw new TypeError('Failed to fetch');
      }
      if (targetUrl.endsWith('/chat/completions')) {
        chatCallCount += 1;
        const body = JSON.parse(init.body);
        const sysPrompt = body.messages?.[0]?.content || '';

        // 睡眠巩固任务响应（含故意超限的 trait 偏移以验证 ±0.05 钳制）
        if (sysPrompt.includes('睡眠期深度巩固器')) {
          return makeMockResponse(200, {
            choices: [
              {
                message: {
                  content: `<think>整理旧记忆并微调特质</think>
\`\`\`json
{
  "fuzzedMemories": [
    { "id": "mem_old_cafe", "fuzzySummary": "隐约记得那阵子在一家咖啡馆聊过挺久，气氛挺舒服的", },
  ],
  "newInteractionRules": ["对方刚入职较忙时多给予鼓励和体谅",],
  "selfTraitAdjustments": { "warmth": 0.9, "reactivity": -0.8, "dominance": 0.02, "guard": -0.03, },
  "userTraitAdjustments": { "warmth": 0.5, "reactivity": -0.4, "dominance": 0, "guard": 0, },
}
\`\`\``,
                },
              },
            ],
          });
        }

        // 快速抽取任务响应（脏 <think> + 代码块 + 尾逗号 + 信念修正 + observedSignals）
        return makeMockResponse(200, {
          choices: [
            {
              message: {
                content: `<think>草稿 {"draft": true}</think>
以下是抽取结果：
\`\`\`json
{
  "userFactsDelta": [
    { "key": "状态", "value": "已入职工作", "replaceKey": "状态", },
  ],
  "selfFactsDelta": [
    { "key": "承诺", "value": "周末请对方喝热拿铁庆祝入职", },
  ],
  "moodDelta": { "valenceDelta": 0.3, "arousalDelta": 0.15, "vulnerabilityDelta": 0.05, "isEncouragedInLowMood": false, "isOffended": false, },
  "observedSignals": { "userWarmth": 0.86, "userCaution": 0.14, "friction": 0.05, "encouragement": 0.72, },
  "episodicEvent": {
    "shouldSave": true,
    "summary": "用户正式入职新公司，约定周末一起喝热拿铁庆祝",
    "keywords": ["入职", "热拿铁", "庆祝"],
    "importance": 0.8,
    "emotionTag": { "valence": 0.65, "arousal": 0.6 },
  },
  "graphTriples": [
    { "source": "用户", "relation": "状态", "target": "已入职工作", "exclusive": true, },
  ],
  "intimacyDelta": 0.02,
}
\`\`\``,
              },
            },
          ],
        });
      }
      return makeMockResponse(404, 'Not Found');
    };

    // 启动扩展并验证顶层同步挂载的拦截器
    expect(typeof globalThis.humanMindIntercept).toBe('function');
    await initHumanMind();
    expect(eventListeners.has('app_ready')).toBe(true);
    expect(eventListeners.has('message_received')).toBe(true);

    // ========== 步骤 1：白天 14:00 调用 humanMindIntercept，隐性记忆必须锁闭不泄露 ==========
    let abortCalled = false;
    await globalThis.humanMindIntercept(mockChat, 4096, () => {
      abortCalled = true;
    }, 'normal');

    expect(abortCalled).toBe(false);
    expect(injectedLog).toHaveLength(1);
    const dayPrompt = injectedLog[0].text;
    expect(dayPrompt.length).toBeGreaterThan(0);
    expect(dayPrompt.length).toBeLessThanOrEqual(900);
    expect(dayPrompt).toContain('[当前内在状态]');
    expect(dayPrompt).toContain('准备考研');
    expect(dayPrompt).not.toContain('其实每次看到你发消息都会偷偷开心很久');
    expect(dayPrompt).not.toContain('[心底压抑的念头]');

    const daySnap = getRuntimeSnapshot();
    expect(daySnap.lastDebugTrace.usedEmbedding).toBe(false); // 断网自动降级
    expect(daySnap.lastDebugTrace.lockedSuppressed).toHaveLength(1);
    expect(daySnap.lastDebugTrace.unlockedSuppressed).toHaveLength(0);

    // ========== 步骤 2：切换模拟时间至凌晨 02:00 + 低迷被鼓舞，验证隐性记忆解锁注入 ==========
    const nightSettings = getRuntimeSnapshot().settings;
    nightSettings.behavior.enableTimeOverride = true;
    nightSettings.behavior.simulatedTimeMs = nightDate.getTime();
    await saveAndReloadSettings(nightSettings);

    await updateStateFromDebug((draft) => {
      draft.mood.valence = -0.55;
      draft.mood.arousal = 0.42;
      draft.mood.vulnerability = 0.4;
      draft.mood = updateMood(
        draft,
        { valenceDelta: 0.2, arousalDelta: 0.25, vulnerabilityDelta: 0.3, isEncouragedInLowMood: true },
        { currentDate: nightDate },
      );
      return draft;
    });

    mockChat.push({
      is_user: true,
      mes: '别难过啦，不管多晚我都在这陪你聊着呢。',
      send_date: nightDate.getTime(),
    });
    await globalThis.humanMindIntercept(mockChat, 4096, () => {
      abortCalled = true;
    }, 'normal');

    expect(abortCalled).toBe(false);
    const nightPrompt = injectedLog[injectedLog.length - 1].text;
    expect(nightPrompt.length).toBeLessThanOrEqual(900);
    expect(nightPrompt).toContain('[心底压抑的念头]');
    expect(nightPrompt).toContain('其实每次看到你发消息都会偷偷开心很久');

    const afterNightState = await getSessionState(sessionKey);
    expect(afterNightState.suppressed_memories[0].status).toBe(SUPPRESSED_STATUSES.EXPRESSED);
    expect(afterNightState.suppressed_memories[0].expressedAt).toBe(nightDate.getTime());

    // ========== 步骤 3：触发回复后异步抽取队列（脏 JSON + 信念修正 + observedSignals + 断网降级） ==========
    mockChat.push({
      is_user: true,
      mes: '对了，我已经放弃考研，正式入职新公司了！',
      send_date: nightDate.getTime() + 60000,
    });
    mockChat.push({
      is_user: false,
      mes: '太棒了，恭喜你入职！周末我请你喝热拿铁好好庆祝一下。',
      send_date: nightDate.getTime() + 90000,
    });

    emitSTEvent('message_received');
    await waitForSessionQueue(sessionKey);

    const afterExtractState = await getSessionState(sessionKey);
    const oldFact = afterExtractState.user_model.facts.find((f) => f.id === 'fact_status_old');
    const newFact = afterExtractState.user_model.facts.find(
      (f) => f.key === '状态' && f.status === FACT_STATUSES.ACTIVE,
    );
    expect(oldFact.status).toBe(FACT_STATUSES.OUTDATED);
    expect(newFact).toBeDefined();
    expect(newFact.value).toBe('已入职工作');
    expect(oldFact.replacedBy).toBe(newFact.id);
    expect(afterExtractState.lastSignals).toMatchObject({
      userWarmth: 0.86,
      userCaution: 0.14,
      friction: 0.05,
      encouragement: 0.72,
    });
    expect(afterExtractState.lastSignals.emotionalSupply).toBeGreaterThanOrEqual(-1);
    expect(afterExtractState.lastSignals.emotionalSupply).toBeLessThanOrEqual(1);
    expect(afterExtractState.episodic_memories.some((m) => m.summary.includes('热拿铁'))).toBe(true);
    expect(afterExtractState.graph_edges.some((e) => e.target === '已入职工作')).toBe(true);

    // 再次调用拦截器：验证 outdated 事实绝不再进入 Prompt，且断网检索依然不崩
    await globalThis.humanMindIntercept(mockChat, 4096, () => {}, 'normal');
    const postExtractPrompt = injectedLog[injectedLog.length - 1].text;
    expect(postExtractPrompt).toContain('已入职工作');
    expect(postExtractPrompt).not.toContain('准备考研');

    // ========== 步骤 4：执行睡眠巩固 + 导出 -> 清空 -> 导入还原验证 ==========
    const selfWarmthBefore = afterExtractState.self_model.traits.warmth;
    const sleepRes = await runManualSleepConsolidation();
    expect(sleepRes.ok).toBe(true);
    expect(chatCallCount).toBeGreaterThanOrEqual(2);

    const afterSleepState = await getSessionState(sessionKey);
    const fuzzedCafe = afterSleepState.episodic_memories.find((m) => m.id === 'mem_old_cafe');
    expect(fuzzedCafe.isFuzzed).toBe(true);
    expect(fuzzedCafe.fuzzySummary).toContain('咖啡馆');
    expect(afterSleepState.relationship.interactionRules).toContain('对方刚入职较忙时多给予鼓励和体谅');
    // 双向 traits 步长严格钳制在 ±0.05 内
    expect(afterSleepState.self_model.traits.warmth).toBeCloseTo(selfWarmthBefore + 0.05, 6);

    // 导出 -> 清空 -> 导入还原
    const exported = await exportActiveSession();
    expect(exported.ok).toBe(true);
    expect(typeof exported.json).toBe('string');

    const resetRes = await resetActiveSession();
    expect(resetRes.ok).toBe(true);
    expect((await getSessionState(sessionKey)).episodic_memories).toHaveLength(0);
    expect((await getSessionState(sessionKey)).user_model.facts).toHaveLength(0);

    const imported = await importActiveSession(exported.json);
    expect(imported.ok).toBe(true);

    const restored = await getSessionState(sessionKey);
    expect(restored.episodic_memories.find((m) => m.id === 'mem_old_cafe')?.isFuzzed).toBe(true);
    expect(restored.relationship.interactionRules).toContain('对方刚入职较忙时多给予鼓励和体谅');
    expect(
      restored.user_model.facts.some(
        (f) => f.status === FACT_STATUSES.ACTIVE && f.value === '已入职工作',
      ),
    ).toBe(true);
  });

  it('callRerank 应同时兼容 data[] + score 响应变体并自动去除 baseUrl 末尾斜杠', async () => {
    const sf = createSiliconFlowPreset({
      id: 'sf_var',
      baseUrl: 'https://relay.example.com/v1///',
      apiKey: 'sk-var',
    });
    const settings = createDefaultSettings({
      providers: [sf],
      routing: {
        reranker: { enabled: true, providerId: 'sf_var', model: 'bge-reranker', timeoutMs: 5000 },
      },
    });

    let requestedUrl = '';
    const res = await callRerank(settings, '测试查询', ['甲', '乙'], 2, {
      fetchImpl: async (url) => {
        requestedUrl = String(url);
        return makeMockResponse(200, {
          data: [
            { index: 1, score: 0.91 },
            { index: 0, score: 0.25 },
          ],
        });
      },
    });

    expect(requestedUrl).toBe('https://relay.example.com/v1/rerank');
    expect(res.ok).toBe(true);
    expect(res.results).toEqual([
      { index: 1, relevance_score: 0.91 },
      { index: 0, relevance_score: 0.25 },
    ]);
  });

  it('静态守卫：全仓库零运行时 npm 依赖、零非法导入/构建语法、零旧字段残余、零循环依赖且 HTML/JS ID 100% 匹配', () => {
    // 1. package.json 零运行时依赖校验
    const pkg = JSON.parse(readFileSync(resolve(ROOT_DIR, 'package.json'), 'utf8'));
    expect(pkg.dependencies).toBeUndefined();
    expect(Object.keys(pkg.devDependencies || {})).toEqual(['vitest']);

    // 2. 扫描 boot.js、index.js、core/、adapters/、ui/ 下全部生产 .js 文件
    /** @type {string[]} */
    const prodJsFiles = [resolve(ROOT_DIR, 'boot.js'), resolve(ROOT_DIR, 'index.js')];
    for (const sub of ['core', 'adapters', 'ui']) {
      const dir = resolve(ROOT_DIR, sub);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && extname(entry.name) === '.js') {
          prodJsFiles.push(resolve(dir, entry.name));
        }
      }
    }

    const importRegex = /import\s+(?:(?:\*\s+as\s+\w+)|(?:\{[\s\S]*?\})|(?:\w+))\s+from\s+['"]([^'"]+)['"]/g;
    const dynImportRegex = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
    /** @type {Map<string, string[]>} */
    const depGraph = new Map();

    for (const file of prodJsFiles) {
      const rel = relative(ROOT_DIR, file).replace(/\\/g, '/');
      const rawSrc = readFileSync(file, 'utf8');
      const codeOnly = rawSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

      // 禁止 TODO / 占位符 / 构建器语法 / CommonJS require / 酒馆脆弱 script.js 路径
      expect(rawSrc, `${rel} 不得含占位符标记`).not.toMatch(
        /\/\/\s*(TODO|FIXME|simplified|implement later)/i,
      );
      expect(codeOnly, `${rel} 不得含 ?raw / require / script.js`).not.toMatch(
        /\?raw|\brequire\s*\(|script\.js/,
      );

      // 除 core/schema.js 旧版迁移逻辑外，其余生产文件严禁残留旧离散字段
      if (rel !== 'core/schema.js') {
        expect(rawSrc, `${rel} 不得残留旧字段`).not.toMatch(
          /\b(aloofness|irritability|proactivity|goalTowardUser)\b/,
        );
      }

      // core/ 严格零宿主全局引用
      if (rel.startsWith('core/')) {
        expect(rawSrc, `${rel} 严禁引用浏览器或酒馆全局`).not.toMatch(
          /\b(window|document|indexedDB|IndexedDB|localStorage|SillyTavern)\b/,
        );
      }

      // 所有静态与动态 import 必须为相对路径且显式带 .js 后缀并真实存在
      /** @type {string[]} */
      const deps = [];
      for (const m of [...codeOnly.matchAll(importRegex), ...codeOnly.matchAll(dynImportRegex)]) {
        const spec = m[1];
        expect(spec.startsWith('.'), `${rel} 禁止 bare npm import: ${spec}`).toBe(true);
        expect(spec.endsWith('.js'), `${rel} 导入必须显式带 .js 后缀: ${spec}`).toBe(true);
        const target = resolve(dirname(file), spec);
        expect(existsSync(target), `${rel} 导入目标不存在: ${spec}`).toBe(true);
        deps.push(target);
      }
      depGraph.set(file, deps);
    }

    // 3. DFS 循环依赖检测
    const visiting = new Set();
    const visited = new Set();
    const checkCycle = (node) => {
      expect(visiting.has(node), `发现循环依赖: ${relative(ROOT_DIR, node)}`).toBe(false);
      if (visited.has(node)) return;
      visiting.add(node);
      for (const dep of depGraph.get(node) || []) {
        checkCycle(dep);
      }
      visiting.delete(node);
      visited.add(node);
    };
    for (const file of prodJsFiles) {
      checkCycle(file);
    }

    // 4. ui/panel.html 与 ui/panelController.js ID 100% 双向一致
    const panelHtml = readFileSync(resolve(ROOT_DIR, 'ui/panel.html'), 'utf8');
    const panelJs = readFileSync(resolve(ROOT_DIR, 'ui/panelController.js'), 'utf8');
    const htmlIds = new Set([...panelHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const jsIds = new Set([
      ...[...panelJs.matchAll(/\$id\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]),
      ...[...panelJs.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]),
    ]);
    expect([...jsIds].filter((id) => !htmlIds.has(id))).toEqual([]);
    expect([...htmlIds].filter((id) => !jsIds.has(id))).toEqual([]);

    // 5. style.css 全部选择器带 .hm- 命名空间前缀
    const css = readFileSync(resolve(ROOT_DIR, 'style.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@media[^{]*\{/g, '');
    for (const block of css.matchAll(/([^{}]+)\{/g)) {
      const rawSel = block[1].trim();
      if (!rawSel) continue;
      for (const sel of rawSel.split(',').map((s) => s.trim()).filter(Boolean)) {
        expect(sel, `CSS 选择器缺少 .hm- 前缀: ${sel}`).toContain('.hm-');
      }
    }
  });
});
