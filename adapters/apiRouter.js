/**
 * @fileoverview HumanMind 多渠道自定义 API 路由中心（Providers + 4 功能槽位）。
 *
 * 支持硅基流动（SiliconFlow）及任意 OpenAI 兼容自定义接口：
 * - 快捷预设：createSiliconFlowPreset()（预填 https://api.siliconflow.cn/v1）
 * - 超时控制与精准中文诊断：fetchWithTimeout / diagnoseApiError
 * - 四大认知槽位：callEmbedding / callRerank / callFastExtract / callDeepConsolidate
 * - 一键连通性探针：testSlotConnection
 *
 * 原则：所有外部网络调用均捕获异常并附带清晰中文诊断，绝不向主聊天流程抛出未捕获异常。
 */

import {
  ROUTING_SLOTS,
  clamp,
  createProvider,
  normalizeSettings,
} from '../core/schema.js';

/**
 * 硅基流动（SiliconFlow）常用参考模型清单（供设置面板提示与快捷填写）。
 * - Embedding 推荐：`BAAI/bge-m3`、`BAAI/bge-large-zh-v1.5`
 * - Reranker 推荐：`BAAI/bge-reranker-v2-m3`
 * - Fast Extractor 推荐：`Qwen/Qwen2.5-7B-Instruct`、`Qwen/Qwen3-8B`
 * - Deep Consolidator 推荐：`Qwen/Qwen2.5-14B-Instruct`、`deepseek-ai/DeepSeek-V3`
 * @readonly
 */
export const SILICONFLOW_RECOMMENDED_MODELS = Object.freeze({
  [ROUTING_SLOTS.QUICK_EVALUATOR]: Object.freeze([
    'Qwen/Qwen2.5-7B-Instruct',
    'Qwen/Qwen3-8B',
    'THUDM/glm-4-9b-chat',
  ]),
  [ROUTING_SLOTS.EMBEDDING]: Object.freeze([
    'BAAI/bge-m3',
    'BAAI/bge-large-zh-v1.5',
    'Pro/BAAI/bge-m3',
  ]),
  [ROUTING_SLOTS.RERANKER]: Object.freeze([
    'BAAI/bge-reranker-v2-m3',
    'Pro/BAAI/bge-reranker-v2-m3',
  ]),
  [ROUTING_SLOTS.FAST_EXTRACTOR]: Object.freeze([
    'Qwen/Qwen2.5-7B-Instruct',
    'Qwen/Qwen3-8B',
    'THUDM/glm-4-9b-chat',
  ]),
  [ROUTING_SLOTS.DEEP_CONSOLIDATOR]: Object.freeze([
    'Qwen/Qwen2.5-14B-Instruct',
    'deepseek-ai/DeepSeek-V3',
  ]),
});

const VALID_SLOT_NAMES = new Set(Object.values(ROUTING_SLOTS));
const TEXT_BACKEND_SLOTS = new Set([
  ROUTING_SLOTS.QUICK_EVALUATOR,
  ROUTING_SLOTS.FAST_EXTRACTOR,
  ROUTING_SLOTS.DEEP_CONSOLIDATOR,
]);
const TRANSIENT_RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MIN_RUNTIME_TIMEOUT_MS = 10;
const MAX_RUNTIME_TIMEOUT_MS = 300000;

/**
 * @typedef {import('../core/schema.js').ApiProvider} ApiProvider
 * @typedef {import('../core/schema.js').HumanMindSettings} HumanMindSettings
 * @typedef {import('../core/schema.js').RoutingSlotName} RoutingSlotName
 *
 * @typedef {Object} ApiCallOptions
 * @property {typeof fetch} [fetchImpl] - 可选自定义 fetch 实现（便于单测 mock 或代理注入）
 * @property {number} [timeoutMs] - 可选覆盖该次调用超时时间（ms）
 * @property {AbortSignal} [signal] - 可选外部取消信号
 * @property {boolean} [ignoreEnabled=false] - 是否忽略槽位 enabled 开关（供一键测试探针使用）
 * @property {boolean} [useJsonMode=true] - 聊天抽取接口是否优先尝试 response_format json_object
 * @property {number} [temperature] - 可选覆盖采样温度
 * @property {number} [maxTokens] - 可选限制最大输出 token（如探针请求）
 *
 * @typedef {Object} EmbeddingCallResult
 * @property {boolean} ok
 * @property {number[] | null} vector
 * @property {string} [model]
 * @property {unknown} [usage]
 * @property {string | null} error
 *
 * @typedef {Object} RerankItem
 * @property {number} index
 * @property {number} relevance_score
 * @property {string} [id]
 *
 * @typedef {Object} RerankCallResult
 * @property {boolean} ok
 * @property {RerankItem[]} results
 * @property {string} [model]
 * @property {string | null} error
 *
 * @typedef {Object} ChatSlotCallResult
 * @property {boolean} ok
 * @property {string} content
 * @property {string} [model]
 * @property {unknown} [usage]
 * @property {boolean} [reusedFastExtractor]
 * @property {boolean} [usedJsonFallback]
 * @property {string | null} error
 *
 * @typedef {Object} SlotTestResult
 * @property {boolean} ok
 * @property {number} latencyMs
 * @property {string} message
 */

/**
 * 判断输入是否为普通键值对象。
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 创建硅基流动（SiliconFlow）快捷渠道预设。
 * 常用参考模型：
 * - Embedding：`BAAI/bge-m3`
 * - Reranker：`BAAI/bge-reranker-v2-m3`
 * - 轻量抽取：`Qwen/Qwen2.5-7B-Instruct`
 *
 * @param {Partial<ApiProvider>} [overrides]
 * @returns {ApiProvider}
 */
export function createSiliconFlowPreset(overrides = {}) {
  const safeOverrides = isPlainObject(overrides) ? overrides : {};
  return createProvider({
    id: 'provider_siliconflow',
    name: '硅基流动 (SiliconFlow · 向量/精排专用)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    extraHeaders: {},
    ...safeOverrides,
  });
}

/**
 * 创建「通用主力 API」快捷渠道预设（专职除向量/精排之外的所有任务：
 * 快速情绪评估、每轮异步抽取、睡眠深度巩固、新角色世界书自动建档）。
 *
 * @param {Partial<ApiProvider>} [overrides]
 * @returns {ApiProvider}
 */
export function createGeneralBackendPreset(overrides = {}) {
  const safeOverrides = isPlainObject(overrides) ? overrides : {};
  return createProvider({
    id: 'provider_general_llm',
    name: '通用主力 API（记忆/情绪/建档）',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    extraHeaders: {},
    ...safeOverrides,
  });
}

/**
 * 一键将硅基流动配置为向量（Embedding）与精排（Reranker）专用渠道，
 * 不覆盖其他文本推理槽位（纯函数，返回新 settings 与对应 provider）。
 *
 * @param {unknown} rawSettings
 * @param {Partial<ApiProvider>} [providerOverrides]
 * @returns {{ settings: HumanMindSettings, provider: ApiProvider }}
 */
export function applySiliconFlowVectorPreset(rawSettings, providerOverrides = {}) {
  const next = normalizeSettings(rawSettings);
  let sf = next.providers.find(
    (p) =>
      p.id === 'provider_siliconflow' ||
      p.baseUrl.toLowerCase().includes('siliconflow.cn'),
  );
  if (!sf) {
    sf = createSiliconFlowPreset(providerOverrides);
    next.providers.push(sf);
  }

  // 自动将硅基流动绑定到 Embedding 与 Reranker 槽位并预填推荐模型
  if (!next.routing.embedding.providerId) {
    next.routing.embedding.providerId = sf.id;
  }
  if (!next.routing.embedding.model) {
    next.routing.embedding.model = 'BAAI/bge-m3';
  }
  if (!next.routing.reranker.providerId) {
    next.routing.reranker.providerId = sf.id;
  }
  if (!next.routing.reranker.model) {
    next.routing.reranker.model = 'BAAI/bge-reranker-v2-m3';
  }

  return { settings: normalizeSettings(next), provider: sf };
}

/**
 * 一键将「另一个通用主力 API」配置为全局默认后台文本后端，
 * 负责快速情绪评估、每轮记忆抽取、睡眠深度巩固与新角色世界书建档（纯函数）。
 *
 * @param {unknown} rawSettings
 * @param {{ provider?: Partial<ApiProvider>, defaultModel?: string }} [options]
 * @returns {{ settings: HumanMindSettings, provider: ApiProvider }}
 */
export function applyGeneralBackendPreset(rawSettings, options = {}) {
  const safeOpts = isPlainObject(options) ? options : {};
  const next = normalizeSettings(rawSettings);
  let general = next.providers.find((p) => p.id === 'provider_general_llm');
  if (!general) {
    general = createGeneralBackendPreset(
      isPlainObject(safeOpts.provider) ? safeOpts.provider : {},
    );
    next.providers.push(general);
  }

  next.defaultTextBackend.providerId = general.id;
  if (typeof safeOpts.defaultModel === 'string' && safeOpts.defaultModel.trim().length > 0) {
    next.defaultTextBackend.model = safeOpts.defaultModel.trim();
  } else if (!next.defaultTextBackend.model) {
    next.defaultTextBackend.model = 'gpt-4o-mini';
  }

  // 清空文本槽位对硅基流动的误绑（如果之前未独立填模型，则自动继承新的通用主力 API）
  for (const slotName of [
    ROUTING_SLOTS.QUICK_EVALUATOR,
    ROUTING_SLOTS.FAST_EXTRACTOR,
    ROUTING_SLOTS.DEEP_CONSOLIDATOR,
  ]) {
    if (next.routing[slotName].providerId === 'provider_siliconflow') {
      next.routing[slotName].providerId = '';
    }
  }

  return { settings: normalizeSettings(next), provider: general };
}

/**
 * 从响应正文尝试提取简短的错误详情文本。
 * @param {unknown} bodyText
 * @returns {string}
 */
function extractBodyDetail(bodyText) {
  if (typeof bodyText !== 'string') {
    return '';
  }
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return '';
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed)) {
      if (isPlainObject(parsed.error) && typeof parsed.error.message === 'string') {
        return parsed.error.message.trim().slice(0, 140);
      }
      if (typeof parsed.message === 'string') {
        return parsed.message.trim().slice(0, 140);
      }
      if (typeof parsed.detail === 'string') {
        return parsed.detail.trim().slice(0, 140);
      }
    }
  } catch {
    // 非 JSON 正文，截取前段纯文本
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 140);
}

/**
 * 精准中文 API 错误诊断器。
 * 区分 401/403、404、429、超时 AbortError 与网络/CORS 拦截 TypeError，输出可读中文排查建议。
 *
 * @param {unknown} err - 捕获的异常对象（若有）
 * @param {{ status?: number, statusText?: string, ok?: boolean } | null | undefined} [response] - HTTP 响应对象（若有）
 * @param {string} [bodyText=''] - 响应体文本（若有）
 * @returns {string} 清晰的中文诊断信息
 */
export function diagnoseApiError(err, response = null, bodyText = '') {
  const detail = extractBodyDetail(bodyText);
  const detailSuffix = detail.length > 0 ? `；服务端返回：${detail}` : '';

  if (response && typeof response.status === 'number' && response.status >= 400) {
    const status = response.status;
    if (status === 401 || status === 403) {
      return `HTTP ${status}（API Key 无效或额度不足${detailSuffix}）`;
    }
    if (status === 404) {
      return `HTTP 404（Base URL 路径错误或模型名不存在${detailSuffix}）`;
    }
    if (status === 429) {
      return `HTTP 429（请求限流，请稍后重试或降低并发频率${detailSuffix}）`;
    }
    if (status === 400 || status === 422) {
      return `HTTP ${status}（请求参数或模型格式不被该渠道支持${detailSuffix}）`;
    }
    if (status >= 500) {
      return `HTTP ${status}（上游 API 服务端暂时异常，请稍后重试${detailSuffix}）`;
    }
    return `HTTP ${status}（接口请求失败${detailSuffix}）`;
  }

  const errName =
    err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
  const errMsg =
    err && typeof err === 'object' && 'message' in err
      ? String(err.message)
      : err !== null && err !== undefined
        ? String(err)
        : '';

  if (
    errName === 'AbortError' ||
    errName === 'TimeoutError' ||
    /abort|timed?\s*out|timeout/i.test(errMsg)
  ) {
    return 'AbortError（请求超时，请检查网络连通性、模型响应速度或适当调大超时时间）';
  }

  if (
    err instanceof TypeError ||
    errName === 'TypeError' ||
    /failed to fetch|fetch failed|networkerror|load failed|cors/i.test(errMsg)
  ) {
    return 'TypeError: Failed to fetch（网络连接失败或浏览器 CORS 跨域拦截，建议检查代理/跨域反代设置）';
  }

  return errMsg.length > 0
    ? `请求异常（${errMsg}）`
    : '请求发生未知异常，请检查网络与渠道配置';
}

/**
 * 构造标准 AbortError 实例。
 * @param {string} message
 * @returns {Error}
 */
function createAbortError(message) {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * 带 AbortController 超时控制的通用 fetch 封装（兼容自定义 fetchImpl 注入）。
 *
 * @param {string} url - 请求目标地址
 * @param {RequestInit} [options={}] - fetch 请求选项
 * @param {number} [timeoutMs=20000] - 超时毫秒数
 * @param {typeof fetch} [fetchImpl] - 可选自定义 fetch 函数
 * @returns {Promise<Response>}
 */
export async function fetchWithTimeout(
  url,
  options = {},
  timeoutMs = 20000,
  fetchImpl = undefined,
) {
  const activeFetch =
    typeof fetchImpl === 'function'
      ? fetchImpl
      : typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : null;

  if (activeFetch === null) {
    throw new TypeError('Failed to fetch: current runtime has no fetch implementation');
  }

  const safeTimeout = Math.round(
    clamp(timeoutMs, MIN_RUNTIME_TIMEOUT_MS, MAX_RUNTIME_TIMEOUT_MS, 20000),
  );
  const safeOptions = isPlainObject(options) ? options : {};
  const externalSignal = safeOptions.signal;

  const controller = new AbortController();
  let timerId = null;
  let onExternalAbort = null;

  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const abortErr = createAbortError(`Request timed out after ${safeTimeout}ms`);
      try {
        controller.abort(abortErr);
      } catch {
        controller.abort();
      }
      reject(abortErr);
    }, safeTimeout);
  });

  if (externalSignal && typeof externalSignal.addEventListener === 'function') {
    if (externalSignal.aborted) {
      clearTimeout(timerId);
      throw createAbortError('Request aborted by caller signal');
    }
    onExternalAbort = () => {
      const abortErr = createAbortError('Request aborted by caller signal');
      try {
        controller.abort(abortErr);
      } catch {
        controller.abort();
      }
    };
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const fetchPromise = Promise.resolve().then(() =>
      activeFetch(url, {
        ...safeOptions,
        signal: controller.signal,
      }),
    );
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    if (
      externalSignal &&
      onExternalAbort &&
      typeof externalSignal.removeEventListener === 'function'
    ) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * 解析指定槽位的有效渠道、模型与超时配置；自动处理 deepConsolidator 复用 fastExtractor。
 *
 * @param {unknown} rawSettings
 * @param {RoutingSlotName} slotName
 * @param {ApiCallOptions} [options={}]
 * @returns {{
 *   ok: boolean,
 *   slotName: string,
 *   provider?: ApiProvider,
 *   model?: string,
 *   timeoutMs?: number,
 *   reusedFastExtractor?: boolean,
 *   error?: string,
 * }}
 */
export function resolveSlotTarget(rawSettings, slotName, options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  if (!VALID_SLOT_NAMES.has(slotName)) {
    return {
      ok: false,
      slotName: String(slotName),
      error: `未知的功能槽位：${String(slotName)}`,
    };
  }

  const settings = normalizeSettings(rawSettings);
  const slotConfig = settings.routing[slotName];
  const ignoreEnabled = safeOptions.ignoreEnabled === true;

  if (!ignoreEnabled && !slotConfig.enabled) {
    return {
      ok: false,
      slotName,
      error: `槽位 ${slotName} 未启用`,
    };
  }

  let effectiveProviderId = slotConfig.providerId;
  let effectiveModel = slotConfig.model;
  let reusedFastExtractor = false;
  let inheritedDefaultBackend = false;

  if (
    slotName === ROUTING_SLOTS.DEEP_CONSOLIDATOR &&
    settings.routing.deepConsolidator.reuseFastExtractor === true
  ) {
    effectiveProviderId = settings.routing.fastExtractor.providerId;
    effectiveModel = settings.routing.fastExtractor.model;
    reusedFastExtractor = true;
  }

  // 文本后台槽位若未单独填写渠道或模型，自动继承全局默认后台 API（defaultTextBackend）
  if (TEXT_BACKEND_SLOTS.has(slotName) && settings.defaultTextBackend) {
    if (!effectiveProviderId && settings.defaultTextBackend.providerId) {
      effectiveProviderId = settings.defaultTextBackend.providerId;
      inheritedDefaultBackend = true;
    }
    if (!effectiveModel && settings.defaultTextBackend.model) {
      effectiveModel = settings.defaultTextBackend.model;
      inheritedDefaultBackend = true;
    }
  }

  const provider = settings.providers.find((p) => p.id === effectiveProviderId) || null;
  if (provider === null) {
    return {
      ok: false,
      slotName,
      reusedFastExtractor,
      inheritedDefaultBackend,
      error: reusedFastExtractor
        ? '深度巩固已勾选复用快速提取槽位，但快速提取与全局默认后台均未绑定有效渠道（Provider）'
        : `槽位 ${slotName} 未绑定有效渠道（Provider），亦未配置全局默认后台 API`,
    };
  }

  if (provider.baseUrl.length === 0) {
    return {
      ok: false,
      slotName,
      reusedFastExtractor,
      inheritedDefaultBackend,
      error: `渠道「${provider.name || provider.id}」未填写 Base URL`,
    };
  }

  if (effectiveModel.length === 0) {
    return {
      ok: false,
      slotName,
      reusedFastExtractor,
      inheritedDefaultBackend,
      error: `槽位 ${slotName} 未填写模型名称（model），亦未配置全局默认后台模型`,
    };
  }

  const runtimeTimeout =
    typeof safeOptions.timeoutMs === 'number' && Number.isFinite(safeOptions.timeoutMs)
      ? Math.round(clamp(safeOptions.timeoutMs, MIN_RUNTIME_TIMEOUT_MS, MAX_RUNTIME_TIMEOUT_MS, slotConfig.timeoutMs))
      : slotConfig.timeoutMs;

  return {
    ok: true,
    slotName,
    provider,
    model: effectiveModel,
    timeoutMs: runtimeTimeout,
    reusedFastExtractor,
    inheritedDefaultBackend,
  };
}

/**
 * 组装发送至 OpenAI 兼容接口的 HTTP 请求头。
 * @param {ApiProvider} provider
 * @returns {Record<string, string>}
 */
function buildRequestHeaders(provider) {
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
  };
  if (provider.apiKey.length > 0) {
    headers.Authorization = `Bearer ${provider.apiKey}`;
  }
  if (isPlainObject(provider.extraHeaders)) {
    for (const [key, val] of Object.entries(provider.extraHeaders)) {
      if (key.length > 0 && typeof val === 'string' && val.length > 0) {
        headers[key] = val;
      }
    }
  }
  return headers;
}

/**
 * 执行一次 JSON POST 请求并统一处理 HTTP 状态与网络异常诊断。
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {Record<string, unknown>} payload
 * @param {number} timeoutMs
 * @param {ApiCallOptions} options
 * @returns {Promise<{ ok: true, data: any, status: number } | { ok: false, status: number, bodyText: string, error: string }>}
 */
async function postJsonOnce(url, headers, payload, timeoutMs, options) {
  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: options.signal,
      },
      timeoutMs,
      options.fetchImpl,
    );

    const bodyText = typeof response.text === 'function' ? await response.text() : '';

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        bodyText,
        error: diagnoseApiError(null, response, bodyText),
      };
    }

    try {
      const data = bodyText.trim().length > 0 ? JSON.parse(bodyText) : {};
      return { ok: true, data, status: response.status };
    } catch (parseErr) {
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      return {
        ok: false,
        status: response.status,
        bodyText,
        error: `接口返回了无法解析的非 JSON 内容（${msg}）`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      bodyText: '',
      error: diagnoseApiError(err, null, ''),
    };
  }
}

/**
 * 执行 JSON POST 请求；对后台长超时请求在遇 429/502/503/504 时自动短退避重试 1 次。
 */
async function postJson(url, headers, payload, timeoutMs, options) {
  const first = await postJsonOnce(url, headers, payload, timeoutMs, options);
  const canRetry =
    !first.ok &&
    options.retryOnTransient !== false &&
    timeoutMs >= 4000 &&
    TRANSIENT_RETRY_STATUSES.has(first.status);

  if (!canRetry) {
    return first;
  }

  await new Promise((resolve) => setTimeout(resolve, 250));
  return postJsonOnce(url, headers, payload, timeoutMs, options);
}

/* ============================================================================
 * 四大认知功能槽位调用接口
 * ============================================================================ */

/**
 * 槽位 1：向量嵌入接口 `POST {baseUrl}/embeddings`。
 * 未启用、配置缺失或请求失败时一律返回 `{ ok: false, vector: null, error }`，
 * 供上层无感降级到本地 Bigram 词法检索。
 *
 * @param {unknown} settings - HumanMindSettings
 * @param {unknown} text - 待向量化文本
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<EmbeddingCallResult>}
 */
export async function callEmbedding(settings, text, options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  const inputText = typeof text === 'string' ? text.trim() : '';
  if (inputText.length === 0) {
    return { ok: false, vector: null, error: '待向量化文本为空' };
  }

  const resolved = resolveSlotTarget(settings, ROUTING_SLOTS.EMBEDDING, safeOptions);
  if (!resolved.ok || !resolved.provider || !resolved.model) {
    return {
      ok: false,
      vector: null,
      error: resolved.error || 'Embedding 槽位不可用',
    };
  }

  const baseUrl = resolved.provider.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/embeddings`;
  const headers = buildRequestHeaders(resolved.provider);
  const res = await postJson(
    url,
    headers,
    {
      model: resolved.model,
      input: inputText,
    },
    resolved.timeoutMs || 15000,
    safeOptions,
  );

  if (!res.ok) {
    return {
      ok: false,
      vector: null,
      model: resolved.model,
      error: res.error,
    };
  }

  const firstItem =
    isPlainObject(res.data) && Array.isArray(res.data.data) ? res.data.data[0] : null;
  const rawVector =
    isPlainObject(firstItem) && Array.isArray(firstItem.embedding)
      ? firstItem.embedding
      : null;

  if (
    rawVector === null ||
    rawVector.length === 0 ||
    !rawVector.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    return {
      ok: false,
      vector: null,
      model: resolved.model,
      error: 'Embedding 接口响应缺少有效的数值向量数组（data[0].embedding）',
    };
  }

  return {
    ok: true,
    vector: rawVector.slice(),
    model: resolved.model,
    usage: isPlainObject(res.data) ? res.data.usage : undefined,
    error: null,
  };
}

/**
 * 槽位 2：语义精排接口 `POST {baseUrl}/rerank`。
 * 兼容硅基流动 / Jina / Cohere 的 `{ model, query, documents, top_n }` 请求体
 * 及 `results[].{ index, relevance_score }` 响应格式。
 *
 * @param {unknown} settings - HumanMindSettings
 * @param {unknown} query - 查询文本
 * @param {Array<string | { id?: string, text?: string, summary?: string }>} documents - 候选文档列表
 * @param {number | ApiCallOptions} [topN] - 返回条数上限（可省略直接传 options）
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<RerankCallResult>}
 */
export async function callRerank(settings, query, documents, topN = undefined, options = {}) {
  const safeOptions = isPlainObject(topN)
    ? topN
    : isPlainObject(options)
      ? options
      : {};
  const queryText = typeof query === 'string' ? query.trim() : '';

  if (queryText.length === 0 || !Array.isArray(documents) || documents.length === 0) {
    return {
      ok: false,
      results: [],
      error: '精排查询文本或候选文档列表为空',
    };
  }

  const resolved = resolveSlotTarget(settings, ROUTING_SLOTS.RERANKER, safeOptions);
  if (!resolved.ok || !resolved.provider || !resolved.model) {
    return {
      ok: false,
      results: [],
      error: resolved.error || 'Reranker 槽位不可用',
    };
  }

  /** @type {string[]} */
  const docStrings = [];
  /** @type {Array<string | undefined>} */
  const docIds = [];

  for (const item of documents) {
    if (typeof item === 'string') {
      docStrings.push(item);
      docIds.push(undefined);
    } else if (isPlainObject(item)) {
      const text =
        typeof item.text === 'string'
          ? item.text
          : typeof item.summary === 'string'
            ? item.summary
            : '';
      docStrings.push(text);
      docIds.push(typeof item.id === 'string' ? item.id : undefined);
    } else {
      docStrings.push('');
      docIds.push(undefined);
    }
  }

  const numericTopN = typeof topN === 'number' && Number.isFinite(topN) ? topN : docStrings.length;
  const safeTopN = Math.round(clamp(numericTopN, 1, docStrings.length, docStrings.length));

  const baseUrl = resolved.provider.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/rerank`;
  const headers = buildRequestHeaders(resolved.provider);
  const res = await postJson(
    url,
    headers,
    {
      model: resolved.model,
      query: queryText,
      documents: docStrings,
      top_n: safeTopN,
    },
    resolved.timeoutMs || 15000,
    safeOptions,
  );

  if (!res.ok) {
    return {
      ok: false,
      results: [],
      model: resolved.model,
      error: res.error,
    };
  }

  const rawResults =
    isPlainObject(res.data) && Array.isArray(res.data.results)
      ? res.data.results
      : isPlainObject(res.data) && Array.isArray(res.data.data)
        ? res.data.data
        : Array.isArray(res.data)
          ? res.data
          : null;

  if (rawResults === null) {
    return {
      ok: false,
      results: [],
      model: resolved.model,
      error: 'Rerank 接口响应缺少有效的 results 数组',
    };
  }

  /** @type {RerankItem[]} */
  const parsedResults = [];
  for (const entry of rawResults) {
    if (!isPlainObject(entry)) {
      continue;
    }
    const idx = entry.index;
    const score =
      typeof entry.relevance_score === 'number'
        ? entry.relevance_score
        : typeof entry.score === 'number'
          ? entry.score
          : null;
    if (
      typeof idx !== 'number' ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= docStrings.length ||
      score === null ||
      !Number.isFinite(score)
    ) {
      continue;
    }
    /** @type {RerankItem} */
    const item = {
      index: idx,
      relevance_score: score,
    };
    if (docIds[idx] !== undefined) {
      item.id = docIds[idx];
    }
    parsedResults.push(item);
  }

  if (parsedResults.length === 0) {
    return {
      ok: false,
      results: [],
      model: resolved.model,
      error: 'Rerank 接口未返回任何有效精排分数条目',
    };
  }

  parsedResults.sort((a, b) => b.relevance_score - a.relevance_score);

  return {
    ok: true,
    results: parsedResults.slice(0, safeTopN),
    model: resolved.model,
    error: null,
  };
}

/**
 * 创建可直接传入 `core/retriever.js` `retrieveMemories(..., { rerankFn })` 的精排回调函数。
 * 断网、超时或槽位未启用时返回 `null`，让检索引擎平滑回退到本地得分。
 *
 * @param {unknown} settings
 * @param {ApiCallOptions} [options={}]
 * @returns {(queryText: string, candidateDocs: Array<{ id: string, text: string }>) => Promise<{ results: RerankItem[] } | null>}
 */
export function createRetrieverRerankFn(settings, options = {}) {
  return async (queryText, candidateDocs) => {
    const res = await callRerank(
      settings,
      queryText,
      candidateDocs,
      candidateDocs.length,
      options,
    );
    if (!res.ok) {
      return null;
    }
    return { results: res.results };
  };
}

/**
 * 从 OpenAI 兼容 Chat Completions 响应中安全提取助手文本内容。
 * @param {unknown} data
 * @returns {string | null}
 */
function extractChatContent(data) {
  if (!isPlainObject(data) || !Array.isArray(data.choices) || data.choices.length === 0) {
    return null;
  }
  const firstChoice = data.choices[0];
  if (!isPlainObject(firstChoice)) {
    return null;
  }
  const message = firstChoice.message;
  if (isPlainObject(message)) {
    if (typeof message.content === 'string') {
      return message.content;
    }
    if (Array.isArray(message.content)) {
      const joined = message.content
        .map((part) => (isPlainObject(part) && typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim();
      return joined.length > 0 ? joined : null;
    }
  }
  if (typeof firstChoice.text === 'string') {
    return firstChoice.text;
  }
  return null;
}

/**
 * 通用 Chat Completions 槽位执行器，支持 `response_format: { type: 'json_object' }`
 * 并在渠道返回 HTTP 400/422 不支持 JSON 模式时自动回退普通文本模式重试一次。
 *
 * @param {unknown} settings
 * @param {RoutingSlotName} slotName
 * @param {unknown} messages
 * @param {number} defaultTemperature
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<ChatSlotCallResult>}
 */
async function callChatSlot(settings, slotName, messages, defaultTemperature, options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  const normalizedMessages = Array.isArray(messages)
    ? messages
    : isPlainObject(messages) && Array.isArray(messages.messages)
      ? messages.messages
      : null;
  if (!normalizedMessages || normalizedMessages.length === 0) {
    return { ok: false, content: '', error: '聊天消息数组 messages 不能为空' };
  }

  const resolved = resolveSlotTarget(settings, slotName, safeOptions);
  if (!resolved.ok || !resolved.provider || !resolved.model) {
    return {
      ok: false,
      content: '',
      reusedFastExtractor: resolved.reusedFastExtractor,
      error: resolved.error || `槽位 ${slotName} 不可用`,
    };
  }

  const baseUrl = resolved.provider.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/chat/completions`;
  const headers = buildRequestHeaders(resolved.provider);
  const temperature = clamp(safeOptions.temperature, 0, 2, defaultTemperature);
  const useJsonMode = safeOptions.useJsonMode !== false;

  /** @type {Record<string, unknown>} */
  const baseBody = {
    model: resolved.model,
    messages: normalizedMessages,
    temperature,
  };
  if (typeof safeOptions.maxTokens === 'number' && Number.isFinite(safeOptions.maxTokens)) {
    baseBody.max_tokens = Math.max(1, Math.round(safeOptions.maxTokens));
  }

  const firstBody = useJsonMode
    ? { ...baseBody, response_format: { type: 'json_object' } }
    : baseBody;

  let res = await postJson(
    url,
    headers,
    firstBody,
    resolved.timeoutMs || 20000,
    safeOptions,
  );
  let usedJsonFallback = false;

  // 若启用了 response_format 且渠道报 400/422，自动移除 response_format 回退普通模式重试
  if (!res.ok && useJsonMode && (res.status === 400 || res.status === 422)) {
    usedJsonFallback = true;
    res = await postJson(
      url,
      headers,
      baseBody,
      resolved.timeoutMs || 20000,
      safeOptions,
    );
  }

  if (!res.ok) {
    return {
      ok: false,
      content: '',
      model: resolved.model,
      reusedFastExtractor: resolved.reusedFastExtractor,
      usedJsonFallback,
      error: res.error,
    };
  }

  const content = extractChatContent(res.data);
  if (content === null) {
    return {
      ok: false,
      content: '',
      model: resolved.model,
      reusedFastExtractor: resolved.reusedFastExtractor,
      usedJsonFallback,
      error: 'Chat Completions 接口响应缺少有效的 choices[0].message.content',
    };
  }

  return {
    ok: true,
    content,
    model: resolved.model,
    usage: isPlainObject(res.data) ? res.data.usage : undefined,
    reusedFastExtractor: resolved.reusedFastExtractor,
    usedJsonFallback,
    error: null,
  };
}

/**
 * 槽位 0：生成前极速情绪与姿态语义评估 `POST {baseUrl}/chat/completions`（短超时、低温 0.1、零阻塞降级）。
 *
 * @param {unknown} settings
 * @param {Array<{ role: string, content: string }>} messages
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<ChatSlotCallResult>}
 */
export async function callQuickEval(settings, messages, options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  return callChatSlot(settings, ROUTING_SLOTS.QUICK_EVALUATOR, messages, 0.1, {
    maxTokens: 240,
    retryOnTransient: false,
    ...safeOptions,
  });
}

/**
 * 槽位 3：每轮轻量抽取接口 `POST {baseUrl}/chat/completions`（默认 temperature: 0.2）。
 *
 * @param {unknown} settings
 * @param {Array<{ role: string, content: string }>} messages
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<ChatSlotCallResult>}
 */
export async function callFastExtract(settings, messages, options = {}) {
  return callChatSlot(settings, ROUTING_SLOTS.FAST_EXTRACTOR, messages, 0.2, options);
}

/**
 * 槽位 4：睡眠期深度巩固接口 `POST {baseUrl}/chat/completions`。
 * 若 `routing.deepConsolidator.reuseFastExtractor === true`，自动复用 `fastExtractor` 的渠道与模型。
 *
 * @param {unknown} settings
 * @param {Array<{ role: string, content: string }>} messages
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<ChatSlotCallResult>}
 */
export async function callDeepConsolidate(settings, messages, options = {}) {
  return callChatSlot(settings, ROUTING_SLOTS.DEEP_CONSOLIDATOR, messages, 0.25, options);
}

/**
 * 新角色卡/世界书自动建档接口 `POST {baseUrl}/chat/completions`：
 * 优先走「全局默认后台文本 API（通用主力 API）」，若未设置则依次回退 `fastExtractor` / `deepConsolidator`，
 * 绝不占用硅基流动向量/精排槽位。
 *
 * @param {unknown} settings
 * @param {Array<{ role: string, content: string }>} messages
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<ChatSlotCallResult>}
 */
export async function callCharacterBootstrap(settings, messages, options = {}) {
  const safeSettings = normalizeSettings(settings);
  const safeOptions = isPlainObject(options) ? options : {};

  // 若配置了全局默认后台文本 API，优先用该渠道执行建档（即使 fastExtractor 开关暂未打开也可用）
  const hasDefaultBackend =
    Boolean(safeSettings.defaultTextBackend.providerId) &&
    Boolean(safeSettings.defaultTextBackend.model);
  if (hasDefaultBackend) {
    const bootstrapSettings = normalizeSettings({
      ...safeSettings,
      routing: {
        ...safeSettings.routing,
        fastExtractor: {
          ...safeSettings.routing.fastExtractor,
          enabled: true,
          providerId: safeSettings.defaultTextBackend.providerId,
          model: safeSettings.defaultTextBackend.model,
          timeoutMs: Math.max(25000, safeSettings.routing.fastExtractor.timeoutMs),
        },
      },
    });
    return callChatSlot(bootstrapSettings, ROUTING_SLOTS.FAST_EXTRACTOR, messages, 0.2, {
      ...safeOptions,
      ignoreEnabled: true,
    });
  }

  // 回退：优先 fastExtractor，其次 deepConsolidator
  if (safeSettings.routing.fastExtractor.providerId && safeSettings.routing.fastExtractor.model) {
    return callChatSlot(safeSettings, ROUTING_SLOTS.FAST_EXTRACTOR, messages, 0.2, {
      ...safeOptions,
      ignoreEnabled: true,
    });
  }
  if (
    safeSettings.routing.deepConsolidator.providerId &&
    safeSettings.routing.deepConsolidator.model
  ) {
    return callChatSlot(safeSettings, ROUTING_SLOTS.DEEP_CONSOLIDATOR, messages, 0.2, {
      ...safeOptions,
      ignoreEnabled: true,
    });
  }

  return {
    ok: false,
    content: '',
    error: '未配置通用主力 API（全局默认后台文本 API 或异步抽取模型），将自动降级为本地规则建档',
  };
}

/**
 * 针对 4 个功能槽位分别发送最小开销探针请求，供设置面板“一键测试”按钮使用。
 * 始终返回 `{ ok, latencyMs, message }`，绝不抛出未捕获异常。
 *
 * @param {unknown} settings - HumanMindSettings
 * @param {RoutingSlotName} slotName - 槽位名（embedding / reranker / fastExtractor / deepConsolidator）
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<SlotTestResult>}
 */
export async function testSlotConnection(settings, slotName, options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  const probeOptions = {
    ...safeOptions,
    ignoreEnabled: safeOptions.ignoreEnabled !== false,
  };

  if (!VALID_SLOT_NAMES.has(slotName)) {
    return {
      ok: false,
      latencyMs: 0,
      message: `未知槽位「${String(slotName)}」，无法执行连接测试`,
    };
  }

  const startMs = Date.now();

  if (slotName === ROUTING_SLOTS.EMBEDDING) {
    const res = await callEmbedding(settings, 'HumanMind ping', probeOptions);
    const latencyMs = Math.max(0, Date.now() - startMs);
    if (!res.ok || !res.vector) {
      return {
        ok: false,
        latencyMs,
        message: res.error || 'Embedding 连接测试失败',
      };
    }
    return {
      ok: true,
      latencyMs,
      message: `连接成功（模型 ${res.model}，向量维度 ${res.vector.length}，耗时 ${latencyMs}ms）`,
    };
  }

  if (slotName === ROUTING_SLOTS.RERANKER) {
    const res = await callRerank(
      settings,
      'HumanMind ping',
      ['HumanMind pong'],
      1,
      probeOptions,
    );
    const latencyMs = Math.max(0, Date.now() - startMs);
    if (!res.ok) {
      return {
        ok: false,
        latencyMs,
        message: res.error || 'Reranker 连接测试失败',
      };
    }
    return {
      ok: true,
      latencyMs,
      message: `连接成功（模型 ${res.model}，返回 ${res.results.length} 条重排结果，耗时 ${latencyMs}ms）`,
    };
  }

  const probeMessages = [
    { role: 'system', content: 'Respond strictly with valid JSON.' },
    { role: 'user', content: 'Return {"ok":true}' },
  ];
  const chatOptions = {
    ...probeOptions,
    maxTokens: 16,
  };

  const res =
    slotName === ROUTING_SLOTS.QUICK_EVALUATOR
      ? await callQuickEval(settings, probeMessages, chatOptions)
      : slotName === ROUTING_SLOTS.FAST_EXTRACTOR
        ? await callFastExtract(settings, probeMessages, chatOptions)
        : await callDeepConsolidate(settings, probeMessages, chatOptions);

  const latencyMs = Math.max(0, Date.now() - startMs);
  if (!res.ok) {
    return {
      ok: false,
      latencyMs,
      message: res.error || `${slotName} 连接测试失败`,
    };
  }

  const reuseTag = res.reusedFastExtractor ? '，已复用快速提取渠道' : '';
  const fallbackTag = res.usedJsonFallback ? '，已自动兼容普通模式' : '';
  return {
    ok: true,
    latencyMs,
    message: `连接成功（模型 ${res.model}${reuseTag}${fallbackTag}，耗时 ${latencyMs}ms）`,
  };
}

/**
 * 自动索引指定渠道的可用模型列表（标准 OpenAI 兼容 `GET {baseUrl}/models`，
 * 同时兼容 `{ data: [{ id }] }`、`{ models: [{ id|name }] }` 及字符串数组变体）。
 *
 * @param {unknown} settings - HumanMindSettings
 * @param {string} [providerIdOverride] - 指定渠道 ID；留空时默认索引「全局默认后台文本 API（通用主力 API）」
 * @param {ApiCallOptions} [options={}]
 * @returns {Promise<{ ok: boolean, models: string[], latencyMs: number, message: string, error: string | null }>}
 */
export async function fetchProviderModels(settings, providerIdOverride = '', options = {}) {
  const safeSettings = normalizeSettings(settings);
  const safeOptions = isPlainObject(options) ? options : {};
  const targetProviderId =
    typeof providerIdOverride === 'string' && providerIdOverride.trim().length > 0
      ? providerIdOverride.trim()
      : safeSettings.defaultTextBackend.providerId;

  if (!targetProviderId) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      message: '请先在「全局默认后台文本 API」中选择一个主力渠道',
      error: '未选择渠道',
    };
  }

  const provider = safeSettings.providers.find((p) => p.id === targetProviderId) || null;
  if (!provider) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      message: `未找到渠道「${targetProviderId}」，请检查 API 渠道池配置`,
      error: '渠道不存在',
    };
  }
  if (!provider.baseUrl) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      message: `渠道「${provider.name}」尚未填写 Base URL`,
      error: 'Base URL 为空',
    };
  }

  const baseUrl = provider.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/models`;
  const headers = buildRequestHeaders(provider);
  delete headers['Content-Type'];
  const timeoutMs = clamp(safeOptions.timeoutMs, MIN_RUNTIME_TIMEOUT_MS, MAX_RUNTIME_TIMEOUT_MS, 12000);
  const startMs = Date.now();

  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers,
        signal: safeOptions.signal,
      },
      timeoutMs,
      safeOptions.fetchImpl,
    );
    const latencyMs = Math.max(0, Date.now() - startMs);
    const bodyText = typeof response.text === 'function' ? await response.text() : '';

    if (!response.ok) {
      const diag = diagnoseApiError(null, response, bodyText);
      return {
        ok: false,
        models: [],
        latencyMs,
        message: diag,
        error: diag,
      };
    }

    let parsed;
    try {
      parsed = bodyText.trim().length > 0 ? JSON.parse(bodyText) : {};
    } catch (parseErr) {
      const msg = `模型列表接口返回了非 JSON 内容（${parseErr instanceof Error ? parseErr.message : String(parseErr)}）`;
      return { ok: false, models: [], latencyMs, message: msg, error: msg };
    }

    const rawList = Array.isArray(parsed)
      ? parsed
      : isPlainObject(parsed) && Array.isArray(parsed.data)
        ? parsed.data
        : isPlainObject(parsed) && Array.isArray(parsed.models)
          ? parsed.models
          : [];

    /** @type {Set<string>} */
    const modelSet = new Set();
    for (const entry of rawList) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        modelSet.add(entry.trim());
      } else if (isPlainObject(entry)) {
        const id =
          typeof entry.id === 'string' && entry.id.trim().length > 0
            ? entry.id.trim()
            : typeof entry.name === 'string' && entry.name.trim().length > 0
              ? entry.name.trim()
              : '';
        if (id.length > 0) {
          modelSet.add(id);
        }
      }
    }

    const models = Array.from(modelSet).sort((a, b) => a.localeCompare(b));
    if (models.length === 0) {
      const emptyMsg = '接口请求成功，但未返回任何可用模型名（data[] 为空），请手动输入模型名称';
      return { ok: false, models: [], latencyMs, message: emptyMsg, error: emptyMsg };
    }

    return {
      ok: true,
      models,
      latencyMs,
      message: `已自动索引到 ${models.length} 个可用模型（耗时 ${latencyMs}ms）`,
      error: null,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startMs);
    const diag = diagnoseApiError(err, null, '');
    return {
      ok: false,
      models: [],
      latencyMs,
      message: diag,
      error: diag,
    };
  }
}
