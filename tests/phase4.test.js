import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ROUTING_SLOTS,
  SCHEMA_VERSION,
  createDefaultSettings,
  createDefaultState,
  createEpisodicMemory,
  createFact,
  createProvider,
} from '../core/schema.js';
import { retrieveMemories } from '../core/retriever.js';
import {
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  buildSessionKey,
  clearMemoryBackend,
  exportSessionSnapshot,
  getBackendKind,
  getSessionState,
  getSettings,
  importSessionSnapshot,
  listSessions,
  resetSessionState,
  saveSessionState,
  saveSettings,
} from '../adapters/storageIdb.js';
import {
  SILICONFLOW_RECOMMENDED_MODELS,
  callDeepConsolidate,
  callEmbedding,
  callFastExtract,
  callRerank,
  createRetrieverRerankFn,
  createSiliconFlowPreset,
  diagnoseApiError,
  testSlotConnection,
} from '../adapters/apiRouter.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

/**
 * 构造兼容 fetch Response 的轻量测试响应对象。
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

describe('Phase 4: 代码质量守卫', () => {
  it('adapters/storageIdb.js 与 adapters/apiRouter.js 不得存在占位符或 TODO 标记', () => {
    for (const relPath of ['adapters/storageIdb.js', 'adapters/apiRouter.js']) {
      const source = readFileSync(resolve(ROOT_DIR, relPath), 'utf8');
      expect(source).not.toMatch(/\/\/\s*(TODO|FIXME|simplified|implement later)/i);
    }
  });
});

describe('Phase 4: IndexedDB 适配层与内存回退模式（adapters/storageIdb.js）', () => {
  beforeEach(() => {
    clearMemoryBackend();
  });

  it('在无 indexedDB 的 Node 环境应自动回退内存 Map 后端并实现严格多会话隔离', async () => {
    expect(await getBackendKind()).toBe('memory');

    const keyA1 = buildSessionKey('char_alice', 'chat_01');
    const keyA2 = buildSessionKey('char_alice', 'chat_02');
    const keyB1 = buildSessionKey('char_bob', 'chat_01');

    const stateA1 = await getSessionState(keyA1);
    stateA1.relationship.intimacy = 0.72;
    stateA1.self_model.facts.push(createFact({ key: '宠物', value: '橘猫' }));
    await saveSessionState(keyA1, stateA1);

    const stateA2 = await getSessionState(keyA2);
    stateA2.relationship.intimacy = 0.25;
    await saveSessionState(keyA2, stateA2);

    const stateB1 = await getSessionState(keyB1);
    stateB1.relationship.intimacy = 0.9;
    await saveSessionState(keyB1, stateB1);

    // 读取并校验会话之间完全隔离且不受外部引用污染
    const loadedA1 = await getSessionState(keyA1);
    const loadedA2 = await getSessionState(keyA2);
    const loadedB1 = await getSessionState(keyB1);

    expect(loadedA1.characterId).toBe('char_alice');
    expect(loadedA1.chatId).toBe('chat_01');
    expect(loadedA1.relationship.intimacy).toBe(0.72);
    expect(loadedA1.self_model.facts[0].value).toBe('橘猫');

    expect(loadedA2.relationship.intimacy).toBe(0.25);
    expect(loadedA2.self_model.facts).toHaveLength(0);

    expect(loadedB1.characterId).toBe('char_bob');
    expect(loadedB1.relationship.intimacy).toBe(0.9);

    // 修改读取出的副本不影响持久化数据
    loadedA1.relationship.intimacy = 0.01;
    expect((await getSessionState(keyA1)).relationship.intimacy).toBe(0.72);

    // listSessions 返回所有已保存会话
    const sessions = await listSessions();
    expect(sessions).toHaveLength(3);
    expect(sessions.map((s) => s.sessionKey).sort()).toEqual([keyA1, keyA2, keyB1].sort());

    // resetSessionState 仅重置目标会话，不影响其余会话
    const resetRes = await resetSessionState(keyA1);
    expect(resetRes.relationship.intimacy).toBe(0);
    expect((await getSessionState(keyA1)).self_model.facts).toHaveLength(0);
    expect((await getSessionState(keyB1)).relationship.intimacy).toBe(0.9);
    expect(await listSessions()).toHaveLength(2);
  });

  it('应正确持久化并归一化全局设置', async () => {
    const defaultSettings = await getSettings();
    expect(defaultSettings.providers).toEqual([]);

    const sfPreset = createSiliconFlowPreset({ apiKey: 'sk-sf-demo' });
    const saved = await saveSettings({
      providers: [sfPreset],
      routing: {
        embedding: {
          enabled: true,
          providerId: sfPreset.id,
          model: 'BAAI/bge-m3',
          timeoutMs: 12000,
        },
      },
      behavior: { maxPromptChars: 1200 },
    });

    expect(saved.providers[0].baseUrl).toBe('https://api.siliconflow.cn/v1');
    const reloaded = await getSettings();
    expect(reloaded.providers[0].apiKey).toBe('sk-sf-demo');
    expect(reloaded.routing.embedding.model).toBe('BAAI/bge-m3');
    expect(reloaded.behavior.maxPromptChars).toBe(1200);
  });

  it('快照导出导入应携带版本与时间戳，并严格拦截损坏 JSON 与非法结构', async () => {
    const srcKey = buildSessionKey('char_01', 'chat_old');
    const dstKey = buildSessionKey('char_01', 'chat_restored');

    const state = createDefaultState();
    state.relationship.intimacy = 0.68;
    state.user_model.facts.push(createFact({ key: '咖啡偏好', value: '燕麦拿铁' }));
    await saveSessionState(srcKey, state);

    const snapshotJson = await exportSessionSnapshot(srcKey);
    const parsedSnap = JSON.parse(snapshotJson);
    expect(parsedSnap.format).toBe(SNAPSHOT_FORMAT);
    expect(parsedSnap.snapshotVersion).toBe(SNAPSHOT_VERSION);
    expect(parsedSnap.schemaVersion).toBe(SCHEMA_VERSION);
    expect(typeof parsedSnap.exportedAt).toBe('number');
    expect(parsedSnap.sessionKey).toBe(srcKey);

    // 正常导入到目标会话并更新会话作用域元数据
    const importOk = await importSessionSnapshot(dstKey, snapshotJson);
    expect(importOk.ok).toBe(true);
    if (importOk.ok) {
      expect(importOk.state.characterId).toBe('char_01');
      expect(importOk.state.chatId).toBe('chat_restored');
      expect(importOk.state.relationship.intimacy).toBe(0.68);
      expect(importOk.state.user_model.facts[0].value).toBe('燕麦拿铁');
    }

    // 拦截各种损坏与非法输入（绝不抛错）
    const badInputs = [
      '{ "broken": [1, 2,',
      '',
      '[]',
      '"hello"',
      JSON.stringify({ unrelated: true }),
      JSON.stringify({ format: 'OtherFormat', snapshotVersion: 1, state: {} }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, snapshotVersion: 99, state: {} }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, snapshotVersion: 1, state: 'invalid' }),
    ];
    for (const bad of badInputs) {
      const res = await importSessionSnapshot(dstKey, bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('Phase 4: 多渠道 API 路由中心（adapters/apiRouter.js）', () => {
  function buildSiliconFlowSettings() {
    const sf = createSiliconFlowPreset({
      id: 'sf_main',
      apiKey: 'sk-siliconflow-secret',
      extraHeaders: { 'X-Client-App': 'HumanMind-Test' },
    });
    const alt = createProvider({
      id: 'custom_deep',
      name: 'Deep Channel',
      baseUrl: 'https://deep.example.com/v1/',
      apiKey: 'sk-deep-secret',
    });

    return createDefaultSettings({
      providers: [sf, alt],
      routing: {
        quickEvaluator: {
          enabled: true,
          providerId: 'sf_main',
          model: 'Qwen/Qwen2.5-7B-Instruct',
          timeoutMs: 2500,
        },
        embedding: {
          enabled: true,
          providerId: 'sf_main',
          model: 'BAAI/bge-m3',
          timeoutMs: 10000,
        },
        reranker: {
          enabled: true,
          providerId: 'sf_main',
          model: 'BAAI/bge-reranker-v2-m3',
          timeoutMs: 10000,
        },
        fastExtractor: {
          enabled: true,
          providerId: 'sf_main',
          model: 'Qwen/Qwen2.5-7B-Instruct',
          timeoutMs: 15000,
        },
        deepConsolidator: {
          enabled: true,
          providerId: '',
          model: '',
          timeoutMs: 30000,
          reuseFastExtractor: true,
        },
      },
    });
  }

  it('硅基流动快捷预设应包含标准地址与常用参考模型', () => {
    const preset = createSiliconFlowPreset();
    expect(preset.name).toContain('硅基流动 (SiliconFlow');
    expect(preset.baseUrl).toBe('https://api.siliconflow.cn/v1');
    expect(preset.apiKey).toBe('');
    expect(SILICONFLOW_RECOMMENDED_MODELS.embedding).toContain('BAAI/bge-m3');
    expect(SILICONFLOW_RECOMMENDED_MODELS.reranker).toContain('BAAI/bge-reranker-v2-m3');
  });

  it('callEmbedding 与 callRerank 应正确拼接硅基流动 URL、请求头、请求体并解析响应', async () => {
    const settings = buildSiliconFlowSettings();
    /** @type {Array<{ url: string, init: any }>} */
    const captured = [];

    const mockFetch = async (url, init) => {
      captured.push({ url, init });
      if (url.endsWith('/embeddings')) {
        return makeMockResponse(200, {
          data: [{ index: 0, embedding: [0.12, -0.34, 0.56] }],
          usage: { total_tokens: 5 },
        });
      }
      if (url.endsWith('/rerank')) {
        return makeMockResponse(200, {
          results: [
            { index: 1, relevance_score: 0.94 },
            { index: 0, relevance_score: 0.21 },
          ],
        });
      }
      return makeMockResponse(404, { error: { message: 'Not Found' } });
    };

    const embRes = await callEmbedding(settings, '今天下雨了', { fetchImpl: mockFetch });
    expect(embRes.ok).toBe(true);
    expect(embRes.vector).toEqual([0.12, -0.34, 0.56]);
    expect(captured[0].url).toBe('https://api.siliconflow.cn/v1/embeddings');
    expect(captured[0].init.headers.Authorization).toBe('Bearer sk-siliconflow-secret');
    expect(captured[0].init.headers['X-Client-App']).toBe('HumanMind-Test');
    expect(JSON.parse(captured[0].init.body)).toEqual({
      model: 'BAAI/bge-m3',
      input: '今天下雨了',
    });

    const rerankRes = await callRerank(
      settings,
      '白鞋怕淋湿',
      ['上周吃了拉面', '新买了一双白鞋'],
      2,
      { fetchImpl: mockFetch },
    );
    expect(rerankRes.ok).toBe(true);
    expect(rerankRes.results).toEqual([
      { index: 1, relevance_score: 0.94 },
      { index: 0, relevance_score: 0.21 },
    ]);
    expect(captured[1].url).toBe('https://api.siliconflow.cn/v1/rerank');
    expect(JSON.parse(captured[1].init.body)).toEqual({
      model: 'BAAI/bge-reranker-v2-m3',
      query: '白鞋怕淋湿',
      documents: ['上周吃了拉面', '新买了一双白鞋'],
      top_n: 2,
    });

    // 槽位未启用时安全返回 { ok: false } 供上层降级
    const disabledSettings = buildSiliconFlowSettings();
    disabledSettings.routing.embedding.enabled = false;
    const disabledRes = await callEmbedding(disabledSettings, 'hello', { fetchImpl: mockFetch });
    expect(disabledRes.ok).toBe(false);
    expect(disabledRes.vector).toBeNull();
  });

  it('deepConsolidator 勾选 reuseFastExtractor 时应复用 fastExtractor 配置，且聊天槽位支持 response_format 自动回退', async () => {
    const settings = buildSiliconFlowSettings();
    /** @type {Array<{ url: string, body: any, auth: string }>} */
    const calls = [];

    const fallbackFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body, auth: init.headers.Authorization });
      // 模拟渠道不支持 response_format，首次返回 400，去掉 response_format 后成功
      if (body.response_format) {
        return makeMockResponse(400, {
          error: { message: 'response_format json_object is not supported' },
        });
      }
      return makeMockResponse(200, {
        choices: [{ message: { content: '{"ok":true}' } }],
      });
    };

    const deepRes = await callDeepConsolidate(
      settings,
      [{ role: 'user', content: 'consolidate' }],
      { fetchImpl: fallbackFetch },
    );
    expect(deepRes.ok).toBe(true);
    expect(deepRes.reusedFastExtractor).toBe(true);
    expect(deepRes.usedJsonFallback).toBe(true);
    expect(deepRes.model).toBe('Qwen/Qwen2.5-7B-Instruct');
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('https://api.siliconflow.cn/v1/chat/completions');
    expect(calls[0].body.response_format).toEqual({ type: 'json_object' });
    expect(calls[1].body.response_format).toBeUndefined();

    // 关闭 reuseFastExtractor 后应使用独立渠道与模型
    settings.routing.deepConsolidator.reuseFastExtractor = false;
    settings.routing.deepConsolidator.providerId = 'custom_deep';
    settings.routing.deepConsolidator.model = 'deepseek-v3';
    const dedicatedCalls = [];
    const dedicatedFetch = async (url, init) => {
      dedicatedCalls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      return makeMockResponse(200, {
        choices: [{ message: { content: '{"done":true}' } }],
      });
    };
    const dedicatedRes = await callDeepConsolidate(
      settings,
      [{ role: 'user', content: 'deep' }],
      { fetchImpl: dedicatedFetch },
    );
    expect(dedicatedRes.ok).toBe(true);
    expect(dedicatedRes.reusedFastExtractor).toBe(false);
    expect(dedicatedCalls[0].url).toBe('https://deep.example.com/v1/chat/completions');
    expect(dedicatedCalls[0].auth).toBe('Bearer sk-deep-secret');
    expect(dedicatedCalls[0].body.model).toBe('deepseek-v3');
  });

  it('面对 401、404、429、超时与 CORS TypeError 时应返回精准中文诊断且绝不抛未捕获异常', async () => {
    const settings = buildSiliconFlowSettings();
    const msgs = [{ role: 'user', content: 'extract' }];

    // 401
    const res401 = await callFastExtract(settings, msgs, {
      fetchImpl: async () => makeMockResponse(401, { error: { message: 'Invalid token' } }),
    });
    expect(res401.ok).toBe(false);
    expect(res401.error).toContain('HTTP 401');
    expect(res401.error).toContain('API Key 无效或额度不足');

    // 404
    const res404 = await callFastExtract(settings, msgs, {
      fetchImpl: async () => makeMockResponse(404, 'Not Found'),
    });
    expect(res404.ok).toBe(false);
    expect(res404.error).toContain('HTTP 404');
    expect(res404.error).toContain('Base URL 路径错误或模型名不存在');

    // 429 诊断直接校验
    const diag429 = diagnoseApiError(null, { status: 429 }, 'rate limit');
    expect(diag429).toContain('HTTP 429');
    expect(diag429).toContain('请求限流');

    // 超时 AbortError（模拟挂起的请求，30ms 超时触发）
    const hangingFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    const resTimeout = await callEmbedding(settings, 'hello', {
      fetchImpl: hangingFetch,
      timeoutMs: 30,
    });
    expect(resTimeout.ok).toBe(false);
    expect(resTimeout.error).toContain('AbortError');
    expect(resTimeout.error).toContain('请求超时');

    // CORS / 网络错误 TypeError: Failed to fetch
    const corsFetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    const resCors = await callRerank(settings, 'q', ['doc1'], 1, {
      fetchImpl: corsFetch,
    });
    expect(resCors.ok).toBe(false);
    expect(resCors.error).toContain('TypeError: Failed to fetch');
    expect(resCors.error).toContain('CORS');

    // 一键测试探针覆盖 4 槽位
    const healthyProbeFetch = async (url) => {
      if (url.endsWith('/embeddings')) {
        return makeMockResponse(200, { data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] });
      }
      if (url.endsWith('/rerank')) {
        return makeMockResponse(200, { results: [{ index: 0, relevance_score: 0.99 }] });
      }
      return makeMockResponse(200, { choices: [{ message: { content: '{"ok":true}' } }] });
    };
    for (const slot of Object.values(ROUTING_SLOTS)) {
      const probe = await testSlotConnection(settings, slot, { fetchImpl: healthyProbeFetch });
      expect(probe.ok).toBe(true);
      expect(probe.latencyMs).toBeGreaterThanOrEqual(0);
      expect(probe.message).toContain('连接成功');
    }
  });

  it('端到端联调：callRerank 接入 core/retriever.js，正常时按精排重排、断网时平滑降级本地结果', async () => {
    const now = Date.UTC(2026, 4, 10, 19, 0, 0);
    const settings = buildSiliconFlowSettings();
    const state = createDefaultState({ now });

    state.episodic_memories = [
      createEpisodicMemory(
        {
          id: 'mem_literal',
          summary: '聊起过在地铁站口买了一杯冰美式咖啡',
          keywords: ['咖啡', '冰美式'],
          emotionTag: { valence: 0.1, arousal: 0.4 },
          strength: 0.95,
          createdAt: now - 86400000,
          lastRecalledAt: now - 86400000,
        },
        { now },
      ),
      createEpisodicMemory(
        {
          id: 'mem_semantic',
          summary: '上次加班熬夜时对方贴心送来提神饮品',
          keywords: ['加班', '熬夜', '提神'],
          emotionTag: { valence: 0.2, arousal: 0.5 },
          strength: 0.95,
          createdAt: now - 86400000,
          lastRecalledAt: now - 86400000,
        },
        { now },
      ),
    ];

    // 1. 纯本地基准（字面命中 "咖啡" 排第一）
    const localBaseline = await retrieveMemories(state, '今晚熬夜好困想喝杯咖啡', { now });
    expect(localBaseline.clearMemories[0].id).toBe('mem_literal');

    // 2. 正常 SiliconFlow Reranker：把语义更贴合的 mem_semantic 排到第 1
    const rerankFetchOk = async (_url, init) => {
      const body = JSON.parse(init.body);
      const results = body.documents.map((doc, index) => ({
        index,
        relevance_score: doc.includes('熬夜') ? 0.96 : 0.18,
      }));
      return makeMockResponse(200, { results });
    };
    const rerankFnOk = createRetrieverRerankFn(settings, { fetchImpl: rerankFetchOk });
    const reranked = await retrieveMemories(state, '今晚熬夜好困想喝杯咖啡', {
      now,
      rerankFn: rerankFnOk,
    });
    expect(reranked.clearMemories[0].id).toBe('mem_semantic');
    expect(reranked.clearMemories[0].scoreBreakdown.usedRerank).toBe(true);

    // 3. 断网 / CORS 失败：绝不崩溃，且平滑降级至与本地一致的结果
    const rerankFnOffline = createRetrieverRerankFn(settings, {
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const degraded = await retrieveMemories(state, '今晚熬夜好困想喝杯咖啡', {
      now,
      rerankFn: rerankFnOffline,
    });
    expect(degraded.clearMemories.map((m) => m.id)).toEqual(
      localBaseline.clearMemories.map((m) => m.id),
    );
    expect(degraded.clearMemories[0].scoreBreakdown.usedRerank).toBe(false);
  });
});
