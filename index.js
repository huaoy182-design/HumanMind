/**
 * @fileoverview HumanMind（类人记忆与动态情绪引擎）SillyTavern 扩展主控入口。
 *
 * 核心链路：
 * 1. 全局生成拦截器 `globalThis.humanMindIntercept`：生成前毫秒级同步/短超时计算情绪衰减、
 *    抑制防线、连续人际立场与混合检索，将精简中文心理潜台词注入最新对话前 1 轮深度。
 * 2. 回复完成后异步复盘队列（`onMessageReceived`）：单会话串行异步队列执行 Fast Extraction、
 *    新增情景记忆向量补全，并维护冷场深度巩固计时器。
 * 3. UI 控制器接口与事件总线：向 `ui/panelController.js` 提供运行时快照、手动睡眠巩固、
 *    调试状态覆写与配置热重载。
 *
 * 硬性安全保障：任何内部或外部 API 异常均在顶层捕获并降级，绝不阻塞 SillyTavern 原生聊天。
 */

import {
  SUPPRESSED_STATUSES,
  clamp,
  createDefaultSettings,
  normalizeSettings,
  normalizeState,
} from './core/schema.js';
import {
  applyTimeDecay,
  calculateInhibitionThreshold,
  derivePreGenMoodDelta,
  evaluateSuppressedMemories,
  updateMood,
} from './core/emotionEngine.js';
import {
  computeInteractionStance,
  estimateFallbackSignals,
  updateSignalStats,
} from './core/dynamicsEngine.js';
import {
  findMemoriesNeedingFuzz,
  reinforceMemory,
} from './core/decayEngine.js';
import { retrieveMemories } from './core/retriever.js';
import {
  buildInjectionPrompt,
  estimateTokenCount,
} from './core/promptBuilder.js';
import {
  applyCharacterBootstrap,
  applyFastExtraction,
  applySleepConsolidation,
  buildCharacterBootstrapPrompt,
  buildFastExtractPrompt,
  buildQuickEvalPrompt,
  buildSleepConsolidationPrompt,
  extractLocalBootstrapProfile,
  safeParseJson,
} from './core/consolidator.js';
import {
  exportFullBackup,
  exportSessionSnapshot,
  getSessionState,
  getSettings,
  importFullBackup,
  importSessionSnapshot,
  listSessions,
  resetSessionState,
  saveSessionState,
  saveSettings,
} from './adapters/storageIdb.js';
import {
  callCharacterBootstrap,
  callDeepConsolidate,
  callEmbedding,
  callFastExtract,
  callQuickEval,
  createRetrieverRerankFn,
  fetchProviderModels,
  testSlotConnection,
} from './adapters/apiRouter.js';
import {
  bindSTEvents,
  getCharacterWorldBookProfile,
  getCurrentSessionIdentity,
  getRecentChatMessages,
  getSTContext,
  getSTExtensionSettingsContainer,
  injectSystemPrompt,
} from './adapters/stBridge.js';

const MS_PER_HOUR = 3600000;
const MS_PER_MINUTE = 60000;
const INTERCEPT_REMOTE_TIMEOUT_MS = 2500;
const DEFAULT_INJECTION_DEPTH = 1;
const UI_MOUNT_OBSERVER_TIMEOUT_MS = 15000;
const UI_MOUNT_POLL_INTERVAL_MS = 400;
const PANEL_ASSET_VERSION = '0.4.0';

/**
 * 动态加载带版本缓存穿透的 UI 控制器模块（浏览器 HTTP 环境附加 ?v=0.4.0，Node 单测环境保持原路径）。
 */
async function importVersionedPanelModule() {
  const url = new URL('./ui/panelController.js', import.meta.url);
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    url.searchParams.set('v', PANEL_ASSET_VERSION);
  }
  return import(url.href);
}

/**
 * @typedef {import('./core/schema.js').HumanMindState} HumanMindState
 * @typedef {import('./core/schema.js').HumanMindSettings} HumanMindSettings
 * @typedef {import('./adapters/stBridge.js').STSessionIdentity} STSessionIdentity
 */

/**
 * 扩展全局运行时状态中心。
 */
const runtime = {
  initialized: false,
  settingsLoaded: false,
  panelMounted: false,
  /** @type {Promise<boolean> | null} */
  panelMountPromise: null,
  /** @type {(() => void) | null} */
  stopPanelWatcher: null,
  /** @type {HumanMindSettings} */
  settings: createDefaultSettings(),
  /** @type {STSessionIdentity | null} */
  activeIdentity: null,
  /** @type {string | null} */
  activeSessionKey: null,
  /** @type {HumanMindState | null} */
  activeState: null,
  /** @type {Record<string, any> | null} */
  lastDebugTrace: null,
  statusMessage: 'HumanMind 已就绪',
  /** @type {string | null} */
  lastError: null,
  /** @type {(() => void) | null} */
  unbindEvents: null,
  /** @type {Map<string, Promise<unknown>>} */
  sessionQueues: new Map(),
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  idleTimers: new Map(),
  /** @type {Set<string>} */
  dirtySessionsForSleep: new Set(),
  /** @type {Set<(snapshot: Record<string, any>) => void>} */
  listeners: new Set(),
};

/**
 * 仅在开启 debugLogging 时输出调试信息。
 * @param {string} message
 * @param {unknown} [extra]
 */
function debugLog(message, extra) {
  if (runtime.settings.behavior.debugLogging) {
    if (extra !== undefined) {
      console.debug(`[HumanMind] ${message}`, extra);
    } else {
      console.debug(`[HumanMind] ${message}`);
    }
  }
}

/**
 * 解析当前生效时钟：若开启调试模拟时间覆写则使用 simulatedTimeMs，否则使用真实系统时间。
 * @param {HumanMindSettings} settings
 * @returns {Date}
 */
export function getEffectiveDate(settings = runtime.settings) {
  const behavior = settings && settings.behavior ? settings.behavior : null;
  if (
    behavior &&
    behavior.enableTimeOverride === true &&
    typeof behavior.simulatedTimeMs === 'number' &&
    Number.isFinite(behavior.simulatedTimeMs) &&
    behavior.simulatedTimeMs >= 0
  ) {
    return new Date(Math.floor(behavior.simulatedTimeMs));
  }
  return new Date();
}

/**
 * 确保最新全局设置已加载至内存缓存。
 * @returns {Promise<HumanMindSettings>}
 */
async function ensureSettingsLoaded() {
  if (!runtime.settingsLoaded) {
    runtime.settings = await getSettings();
    runtime.settingsLoaded = true;
  }
  return runtime.settings;
}

/**
 * 通知所有已订阅的 UI 面板监听者刷新视图（单个监听异常不影响其余监听者）。
 */
function notifyRuntimeListeners() {
  if (runtime.listeners.size === 0) {
    return;
  }
  const snapshot = getRuntimeSnapshot();
  for (const listener of runtime.listeners) {
    try {
      listener(snapshot);
    } catch (err) {
      console.warn('[HumanMind] UI subscriber error:', err);
    }
  }
}

/**
 * 单会话串行异步任务队列：保证同一 `sessionKey` 下的读写更新严格按序执行，
 * 每条内部链尾均挂 `.catch(...)` 杜绝未捕获 Promise 拒绝。
 *
 * @template T
 * @param {string} sessionKey
 * @param {() => Promise<T>} taskFn
 * @returns {Promise<T>}
 */
export function enqueueSessionTask(sessionKey, taskFn) {
  const key =
    typeof sessionKey === 'string' && sessionKey.trim().length > 0
      ? sessionKey.trim()
      : 'default::default';
  const prev = runtime.sessionQueues.get(key) || Promise.resolve();

  const taskPromise = prev.then(() => taskFn());
  const safeTail = taskPromise.catch((err) => {
    console.warn(`[HumanMind] queued task failed for ${key}:`, err);
    return undefined;
  });

  runtime.sessionQueues.set(key, safeTail);
  safeTail.finally(() => {
    if (runtime.sessionQueues.get(key) === safeTail) {
      runtime.sessionQueues.delete(key);
    }
  });

  return taskPromise;
}

/**
 * 等待指定会话当前排队的全部异步任务完成（用于测试或状态落盘同步）。
 * @param {string} [sessionKey]
 * @returns {Promise<void>}
 */
export async function waitForSessionQueue(sessionKey) {
  if (typeof sessionKey === 'string' && sessionKey.trim().length > 0) {
    const pending = runtime.sessionQueues.get(sessionKey.trim());
    if (pending) {
      await pending;
    }
    return;
  }
  await Promise.all(Array.from(runtime.sessionQueues.values()));
}

/**
 * 清除指定会话的冷场巩固计时器。
 * @param {string} sessionKey
 */
function clearIdleTimer(sessionKey) {
  const existing = runtime.idleTimers.get(sessionKey);
  if (existing !== undefined) {
    clearTimeout(existing);
    runtime.idleTimers.delete(sessionKey);
  }
}

/**
 * 重置并调度指定会话的冷场深度巩固计时器。
 * @param {string} sessionKey
 */
function scheduleIdleConsolidation(sessionKey) {
  clearIdleTimer(sessionKey);

  const settings = runtime.settings;
  if (
    !settings.behavior.enabled ||
    !settings.behavior.autoConsolidateOnIdle ||
    !settings.routing.deepConsolidator.enabled
  ) {
    return;
  }

  const idleMinutes = clamp(settings.behavior.idleConsolidationMinutes, 1, 10080, 30);
  const delayMs = Math.round(idleMinutes * MS_PER_MINUTE);

  const timerId = setTimeout(() => {
    runtime.idleTimers.delete(sessionKey);
    if (!runtime.dirtySessionsForSleep.has(sessionKey)) {
      return;
    }
    runSleepConsolidation(sessionKey).catch((err) => {
      console.warn('[HumanMind] scheduled sleep consolidation failed:', err);
    });
  }, delayMs);

  // 在 Node 环境下避免计时器阻断进程退出
  if (timerId && typeof timerId === 'object' && typeof timerId.unref === 'function') {
    timerId.unref();
  }

  runtime.idleTimers.set(sessionKey, timerId);
}

/**
 * 提取近期聊天消息中最后一条用户发言作为检索与信号估算输入。
 * @param {Array<{ role: string, content: string }>} recentMessages
 * @returns {string}
 */
function extractLatestUserQuery(recentMessages) {
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    if (recentMessages[i].role === 'user' && recentMessages[i].content.length > 0) {
      return recentMessages[i].content;
    }
  }
  return recentMessages.length > 0 ? recentMessages[recentMessages.length - 1].content : '';
}

/**
 * 将历史感知信号与本轮实时本地降级估算柔和融合，使角色在尚未跑完后台抽取的当轮即可即时响应。
 * @param {import('./core/schema.js').DialogueSignals} storedSignals
 * @param {import('./core/schema.js').DialogueSignals} liveFallback
 * @param {boolean} fastExtractorEnabled
 * @returns {import('./core/schema.js').DialogueSignals}
 */
function blendCurrentSignals(storedSignals, liveFallback, fastExtractorEnabled) {
  if (!fastExtractorEnabled) {
    return liveFallback;
  }
  return {
    userWarmth: clamp(0.45 * storedSignals.userWarmth + 0.55 * liveFallback.userWarmth, 0, 1, 0.5),
    userCaution: clamp(0.45 * storedSignals.userCaution + 0.55 * liveFallback.userCaution, 0, 1, 0.3),
    friction: clamp(Math.max(liveFallback.friction, 0.45 * storedSignals.friction + 0.55 * liveFallback.friction), 0, 1, 0.1),
    encouragement: clamp(0.45 * storedSignals.encouragement + 0.55 * liveFallback.encouragement, 0, 1, 0.2),
    emotionalSupply: clamp(
      0.45 * (storedSignals.emotionalSupply ?? 0) + 0.55 * (liveFallback.emotionalSupply ?? 0),
      -1,
      1,
      0,
    ),
  };
}

/**
 * 检查是否跨天或超出冷场阈值，若满足条件则在后台无阻塞补跑一次睡眠期深度巩固。
 * @param {string} sessionKey
 * @param {HumanMindState} state
 * @param {HumanMindSettings} settings
 * @param {Date} effectiveDate
 */
function maybeTriggerCrossDayConsolidation(sessionKey, state, settings, effectiveDate) {
  if (
    !settings.behavior.autoConsolidateOnIdle ||
    !settings.routing.deepConsolidator.enabled ||
    state.meta.turnCount <= 0
  ) {
    return;
  }

  const nowMs = effectiveDate.getTime();
  const lastActiveMs = state.mood.lastUpdatedAt || state.meta.updatedAt;
  const lastConsMs = state.meta.lastConsolidatedAt || state.meta.createdAt;
  const idleMs = Math.max(1, settings.behavior.idleConsolidationMinutes) * MS_PER_MINUTE;
  const lastActiveDate = new Date(lastActiveMs);
  const crossedCalendarDay =
    nowMs > lastActiveMs &&
    (effectiveDate.getFullYear() !== lastActiveDate.getFullYear() ||
      effectiveDate.getMonth() !== lastActiveDate.getMonth() ||
      effectiveDate.getDate() !== lastActiveDate.getDate());
  const overdueSinceLastSleep = nowMs - lastConsMs >= idleMs && nowMs - lastActiveMs >= idleMs;
  const hasMemoriesToFuzz = findMemoriesNeedingFuzz(state.episodic_memories, nowMs, 0.35).length > 0;

  if (
    (crossedCalendarDay || overdueSinceLastSleep) &&
    (hasMemoriesToFuzz || lastActiveMs > lastConsMs)
  ) {
    runSleepConsolidation(sessionKey).catch((err) => {
      debugLog('跨天/超期自动补跑睡眠巩固失败（已忽略）', err);
    });
  }
}

/**
 * SillyTavern 全局生成拦截器（与 manifest.json 中 `generate_interceptor: "humanMindIntercept"` 严格同名）。
 * 顶层完整 try/catch 兜底，任何插件异常绝不阻塞酒馆原本的生成请求。
 *
 * @param {unknown[]} chat - 酒馆待发送聊天记录数组
 * @param {number} contextSize - 上下文 token 容量
 * @param {(flag: boolean) => void} abort - 酒馆提供的中断回调（HumanMind 永不因自身错误触发中断）
 * @param {string} [type] - 生成类型（normal / swipe / regenerate / continue / quiet 等）
 * @returns {Promise<void>}
 */
export async function humanMindIntercept(chat, contextSize, abort, type) {
  void contextSize;
  void abort;

  try {
    // 跳过静默后台生成（如酒馆自带摘要或其他扩展的 quiet 请求），避免干扰
    if (type === 'quiet') {
      return;
    }

    const settings = await ensureSettingsLoaded();
    const identity = getCurrentSessionIdentity();

    if (!settings.behavior.enabled || identity === null) {
      injectSystemPrompt('', DEFAULT_INJECTION_DEPTH);
      runtime.activeIdentity = identity;
      runtime.activeSessionKey = identity ? identity.sessionKey : null;
      runtime.statusMessage = !settings.behavior.enabled
        ? 'HumanMind 总开关已关闭，已放行原生生成'
        : '当前未打开角色聊天，已跳过注入';
      notifyRuntimeListeners();
      return;
    }

    const sessionKey = identity.sessionKey;
    runtime.activeIdentity = identity;
    runtime.activeSessionKey = sessionKey;

    const loadedState = await getSessionState(sessionKey);
    const effectiveDate = getEffectiveDate(settings);
    const nowMs = effectiveDate.getTime();

    // 1. 跨天/超期自动补跑后台睡眠巩固（完全异步，不阻塞本轮生成）
    maybeTriggerCrossDayConsolidation(sessionKey, loadedState, settings, effectiveDate);

    // 2. 时间推进与情绪稳态衰减（受自我 reactivity 与 empathy 调制怒气恢复速度）
    const elapsedHours = Math.max(0, (nowMs - loadedState.mood.lastUpdatedAt) / MS_PER_HOUR);
    const decayedMood = applyTimeDecay(loadedState.mood, elapsedHours, {
      reactivity: loadedState.self_model.traits.reactivity,
      empathy: loadedState.self_model.traits.empathy,
    });
    decayedMood.lastUpdatedAt = nowMs;

    /** @type {HumanMindState} */
    const workingState = normalizeState(
      {
        ...loadedState,
        characterId: identity.characterId,
        chatId: identity.chatId,
        mood: decayedMood,
      },
      { now: nowMs, characterId: identity.characterId, chatId: identity.chatId },
    );

    // 3. 提取最新对话线索，执行可选第 5 槽位极速语义评估或纯本地即时情绪/姿态推演
    const recentMessages = getRecentChatMessages(8, {
      chatOverride: Array.isArray(chat) ? chat : undefined,
    });
    const queryText = extractLatestUserQuery(recentMessages);
    const liveFallbackSignals = estimateFallbackSignals(queryText, workingState.user_model);
    let currentSignals = blendCurrentSignals(
      workingState.lastSignals,
      liveFallbackSignals,
      settings.routing.fastExtractor.enabled,
    );
    let preGenMoodDelta = derivePreGenMoodDelta(
      liveFallbackSignals,
      queryText,
      workingState.self_model,
      workingState.mood,
    );
    let usedQuickEvaluator = false;

    if (queryText.length > 0 && settings.routing.quickEvaluator.enabled) {
      const quickTimeout = Math.min(
        settings.routing.quickEvaluator.timeoutMs,
        INTERCEPT_REMOTE_TIMEOUT_MS,
      );
      const quickMessages = buildQuickEvalPrompt(workingState, queryText, recentMessages);
      const quickRes = await callQuickEval(settings, quickMessages, {
        timeoutMs: quickTimeout,
      });
      if (quickRes.ok) {
        const parsedQuick = safeParseJson(quickRes.content);
        if (parsedQuick.ok && parsedQuick.data && typeof parsedQuick.data === 'object') {
          usedQuickEvaluator = true;
          if (parsedQuick.data.observedSignals && typeof parsedQuick.data.observedSignals === 'object') {
            currentSignals = {
              ...currentSignals,
              ...parsedQuick.data.observedSignals,
            };
          }
          if (parsedQuick.data.moodDelta && typeof parsedQuick.data.moodDelta === 'object') {
            preGenMoodDelta = parsedQuick.data.moodDelta;
          }
        }
      } else {
        debugLog('Quick Evaluator 降级为本地规则估算', quickRes.error);
      }
    }

    // 当轮即时情绪响应：踩雷、道歉或深夜安慰在当轮立即更新情绪与防线
    if (preGenMoodDelta !== null) {
      workingState.mood = updateMood(workingState, preGenMoodDelta, {
        currentDate: effectiveDate,
      });
    }

    workingState.lastSignals = currentSignals;
    workingState.signalStats = updateSignalStats(workingState.signalStats, currentSignals);

    // 4. 抑制防线、压抑记忆门控与连续人际立场计算
    const inhibitionReport = calculateInhibitionThreshold(workingState, effectiveDate);
    workingState.mood.lastInhibitionThreshold = inhibitionReport.inhibitionThreshold;
    const emotionReport = evaluateSuppressedMemories(workingState, effectiveDate);
    const stance = computeInteractionStance(workingState, currentSignals, emotionReport);

    // 4. 混合记忆检索（在线向量 / 精排严格短超时，超时或失败无感降级本地检索）
    /** @type {number[] | null} */
    let queryEmbedding = null;
    if (queryText.length > 0 && settings.routing.embedding.enabled) {
      const embTimeout = Math.min(
        settings.routing.embedding.timeoutMs,
        INTERCEPT_REMOTE_TIMEOUT_MS,
      );
      const embRes = await callEmbedding(settings, queryText, { timeoutMs: embTimeout });
      if (embRes.ok && Array.isArray(embRes.vector)) {
        queryEmbedding = embRes.vector;
      } else {
        debugLog('Embedding 通道已降级为本地词法检索', embRes.error);
      }
    }

    const rerankFn =
      queryText.length > 0 && settings.routing.reranker.enabled
        ? createRetrieverRerankFn(settings, {
            timeoutMs: Math.min(
              settings.routing.reranker.timeoutMs,
              INTERCEPT_REMOTE_TIMEOUT_MS,
            ),
          })
        : null;

    const retrievalResult = await retrieveMemories(workingState, queryText, {
      now: nowMs,
      queryEmbedding,
      rerankFn,
      topK: settings.behavior.maxRetrievedMemories,
    });

    // 5. 构建小模型友好提示词并注入至最新消息前 1 轮深度（若已启用 HumanPulse 则自动让位情绪与分寸块）
    const humanPulseActive = Boolean(globalThis.__HUMAN_PULSE_ACTIVE__);
    const injectionText = buildInjectionPrompt({
      state: workingState,
      emotionReport,
      stance,
      retrievalResult,
      queryText,
      maxChars: settings.behavior.maxPromptChars,
      omitEmotionAndStance: humanPulseActive,
    });
    injectSystemPrompt(injectionText, DEFAULT_INJECTION_DEPTH);

    // 6. 刷新本次完整调试轨迹并通知 UI 面板
    const usedReranker =
      retrievalResult.clearMemories.some((m) => m.scoreBreakdown?.usedRerank) ||
      retrievalResult.fuzzyMemories.some((m) => m.scoreBreakdown?.usedRerank);

    runtime.lastDebugTrace = {
      timestamp: nowMs,
      effectiveIso: effectiveDate.toISOString(),
      timeOverrideActive: settings.behavior.enableTimeOverride === true,
      sessionKey,
      characterId: identity.characterId,
      characterName: identity.characterName,
      chatId: identity.chatId,
      queryText,
      mood: { ...workingState.mood },
      inhibitionThreshold: emotionReport.inhibitionThreshold,
      inhibitionBreakdown: { ...emotionReport.breakdown },
      signals: { ...currentSignals },
      stance,
      clearMemories: retrievalResult.clearMemories,
      fuzzyMemories: retrievalResult.fuzzyMemories,
      droppedCount: retrievalResult.droppedCount,
      graphTrace: retrievalResult.graphTrace,
      unlockedSuppressed: emotionReport.unlocked,
      lockedSuppressed: emotionReport.stillLocked,
      aftermathHints: emotionReport.aftermathHints,
      injectedPrompt: injectionText,
      injectedChars: injectionText.length,
      estimatedTokens: estimateTokenCount(injectionText),
      maxChars: settings.behavior.maxPromptChars,
      usedQuickEvaluator,
      usedEmbedding: queryEmbedding !== null,
      usedReranker,
    };

    // 7. 强化高置信度召回记忆 & 标记本轮解锁的隐性记忆为已表达，静默串行写回存储
    const reinforcedIds = new Set(retrievalResult.clearMemories.map((m) => m.id));
    const unlockedIds = new Set(emotionReport.unlocked.map((m) => m.id));

    const persistedState = await enqueueSessionTask(sessionKey, async () => {
      const latest = await getSessionState(sessionKey);
      const updated = normalizeState(
        {
          ...latest,
          characterId: identity.characterId,
          chatId: identity.chatId,
          mood: workingState.mood,
          lastSignals: currentSignals,
          signalStats: workingState.signalStats,
        },
        { now: nowMs, characterId: identity.characterId, chatId: identity.chatId },
      );

      if (reinforcedIds.size > 0) {
        updated.episodic_memories = updated.episodic_memories.map((mem) =>
          reinforcedIds.has(mem.id) ? reinforceMemory(mem, nowMs) : mem,
        );
      }

      if (unlockedIds.size > 0) {
        updated.suppressed_memories = updated.suppressed_memories.map((sup) =>
          unlockedIds.has(sup.id) && sup.status === SUPPRESSED_STATUSES.SUPPRESSED
            ? {
                ...sup,
                status: SUPPRESSED_STATUSES.EXPRESSED,
                expressedAt: nowMs,
              }
            : sup,
        );
      }

      return saveSessionState(sessionKey, updated);
    });

    runtime.activeState = persistedState;
    runtime.lastError = null;
    runtime.statusMessage = `已注入 ${injectionText.length} 字（清晰 ${retrievalResult.clearMemories.length} / 模糊 ${retrievalResult.fuzzyMemories.length}）`;
    notifyRuntimeListeners();
  } catch (err) {
    // 8. 顶层兜底：任何异常绝不阻塞酒馆原本的生成流程
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[HumanMind] humanMindIntercept caught error and bypassed safely:', err);
    runtime.lastError = msg;
    runtime.statusMessage = `注入环节发生异常已自动跳过：${msg}`;
    notifyRuntimeListeners();
  }
}

/**
 * 睡眠期深度巩固执行器（供冷场计时器自动触发与 UI 面板手动按钮共用）。
 *
 * @param {string} [sessionKeyOverride] - 可选指定会话键，缺省使用当前活跃会话
 * @returns {Promise<{ ok: boolean, message: string, state?: HumanMindState, fuzzedCount?: number }>}
 */
export async function runSleepConsolidation(sessionKeyOverride) {
  try {
    const identity = getCurrentSessionIdentity();
    const sessionKey =
      typeof sessionKeyOverride === 'string' && sessionKeyOverride.trim().length > 0
        ? sessionKeyOverride.trim()
        : runtime.activeSessionKey || (identity ? identity.sessionKey : null);

    if (!sessionKey) {
      return { ok: false, message: '当前没有活跃的角色会话，无法执行睡眠巩固' };
    }

    return await enqueueSessionTask(sessionKey, async () => {
      const settings = await ensureSettingsLoaded();
      if (!settings.routing.deepConsolidator.enabled) {
        return {
          ok: false,
          message: '深度巩固（deepConsolidator）槽位未启用，请先在 API 设置中开启并配置渠道',
        };
      }

      const state = await getSessionState(sessionKey);
      const effectiveDate = getEffectiveDate(settings);
      const nowMs = effectiveDate.getTime();

      const memoriesToFuzz = findMemoriesNeedingFuzz(state.episodic_memories, nowMs, 0.35);
      const recentEpisodes = state.episodic_memories.slice(-12);

      const promptMessages = buildSleepConsolidationPrompt(state, memoriesToFuzz, recentEpisodes);
      const llmRes = await callDeepConsolidate(settings, promptMessages);
      if (!llmRes.ok) {
        runtime.lastError = llmRes.error;
        runtime.statusMessage = `深度巩固调用失败：${llmRes.error}`;
        notifyRuntimeListeners();
        return { ok: false, message: `深度巩固失败：${llmRes.error}` };
      }

      const parsed = safeParseJson(llmRes.content);
      if (!parsed.ok) {
        runtime.lastError = parsed.error;
        runtime.statusMessage = `深度巩固返回 JSON 解析失败：${parsed.error}`;
        notifyRuntimeListeners();
        return { ok: false, message: `深度巩固输出格式解析失败：${parsed.error}` };
      }

      const beforeFuzzed = state.episodic_memories.filter((m) => m.isFuzzed).length;
      const consolidated = applySleepConsolidation(state, parsed.data, nowMs);
      const afterFuzzed = consolidated.episodic_memories.filter((m) => m.isFuzzed).length;
      const saved = await saveSessionState(sessionKey, consolidated);

      runtime.dirtySessionsForSleep.delete(sessionKey);
      if (runtime.activeSessionKey === sessionKey) {
        runtime.activeState = saved;
      }
      runtime.lastError = null;
      const fuzzedDelta = Math.max(0, afterFuzzed - beforeFuzzed);
      runtime.statusMessage = `深度巩固完成：模糊化 ${fuzzedDelta} 条旧记忆，当前相处规则 ${saved.relationship.interactionRules.length} 条`;
      notifyRuntimeListeners();

      return {
        ok: true,
        message: runtime.statusMessage,
        state: saved,
        fuzzedCount: fuzzedDelta,
      };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[HumanMind] runSleepConsolidation failed:', err);
    runtime.lastError = msg;
    runtime.statusMessage = `深度巩固异常：${msg}`;
    notifyRuntimeListeners();
    return { ok: false, message: `深度巩固异常：${msg}` };
  }
}

/**
 * 收到酒馆助手回复后的后台静默复盘处理器（同步入队单会话串行队列，杜绝并发竞态）。
 * 1. 调用 Fast Extractor 抽取双向事实、情绪偏移、情景事件与图谱边
 * 2. 若新增情景记忆且 Embedding 槽位启用，异步补全向量并回写
 * 3. 标记会话为待巩固并重置冷场计时器
 *
 * @returns {Promise<void>}
 */
function handleMessageReceived() {
  const identity = getCurrentSessionIdentity();
  if (!identity) {
    return Promise.resolve();
  }

  const sessionKey = identity.sessionKey;
  runtime.activeIdentity = identity;
  runtime.activeSessionKey = sessionKey;

  return enqueueSessionTask(sessionKey, async () => {
    const latestSettings = await ensureSettingsLoaded();
    if (!latestSettings.behavior.enabled) {
      return;
    }

    runtime.dirtySessionsForSleep.add(sessionKey);
    scheduleIdleConsolidation(sessionKey);

    if (
      !latestSettings.behavior.autoExtractOnMessage ||
      !latestSettings.routing.fastExtractor.enabled
    ) {
      return;
    }

    const recentMessages = getRecentChatMessages(6);
    if (recentMessages.length === 0) {
      return;
    }

    const state = await getSessionState(sessionKey);
    const effectiveDate = getEffectiveDate(latestSettings);
    const nowMs = effectiveDate.getTime();

    const extractMessages = buildFastExtractPrompt(state, recentMessages);
    const llmRes = await callFastExtract(latestSettings, extractMessages);
    if (!llmRes.ok) {
      console.warn('[HumanMind] Fast extraction failed:', llmRes.error);
      runtime.lastError = llmRes.error;
      runtime.statusMessage = `后台快速抽取失败（已跳过）：${llmRes.error}`;
      notifyRuntimeListeners();
      return;
    }

    const parsed = safeParseJson(llmRes.content);
    if (!parsed.ok) {
      console.warn('[HumanMind] Fast extraction JSON parse failed:', parsed.error);
      runtime.lastError = parsed.error;
      runtime.statusMessage = `后台抽取 JSON 解析失败（已跳过）：${parsed.error}`;
      notifyRuntimeListeners();
      return;
    }

    const existingMemIds = new Set(state.episodic_memories.map((m) => m.id));
    const nextState = applyFastExtraction(state, parsed.data, nowMs);

    // 若新增了情景记忆且 Embedding 槽位开启，静默补全向量嵌入
    if (latestSettings.routing.embedding.enabled) {
      const newlyAddedMemories = nextState.episodic_memories.filter(
        (mem) => !existingMemIds.has(mem.id) && mem.embedding === null && mem.summary.length > 0,
      );
      for (const mem of newlyAddedMemories) {
        const embRes = await callEmbedding(latestSettings, mem.summary);
        if (embRes.ok && Array.isArray(embRes.vector)) {
          mem.embedding = embRes.vector;
        } else {
          debugLog('新增记忆向量补全失败，保留纯词法检索能力', embRes.error);
        }
      }
    }

    const saved = await saveSessionState(sessionKey, nextState);
    if (runtime.activeSessionKey === sessionKey) {
      runtime.activeState = saved;
    }
    runtime.lastError = null;
    runtime.statusMessage = `后台复盘完成（累计记忆 ${saved.episodic_memories.length} 条，图谱边 ${saved.graph_edges.length} 条）`;
    notifyRuntimeListeners();
  }).catch((err) => {
    console.warn('[HumanMind] handleMessageReceived queue caught error:', err);
  });
}

/**
 * 自动或手动读取当前角色卡与绑定世界书（World Info / Lorebook）中关于该角色的设定，
 * 优先交由「通用主力 API」深度解析（未配置或断网时自动降级本地规则解析），并自动完善面板。
 *
 * @param {{ force?: boolean, sessionKeyOverride?: string }} [options={}]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, source?: 'llm' | 'local', message: string, state?: HumanMindState }>}
 */
export async function bootstrapCharacterFromWorldInfo(options = {}) {
  try {
    const force = options?.force === true;
    const identity = getCurrentSessionIdentity();
    const sessionKey =
      typeof options?.sessionKeyOverride === 'string' && options.sessionKeyOverride.trim().length > 0
        ? options.sessionKeyOverride.trim()
        : runtime.activeSessionKey || (identity ? identity.sessionKey : null);

    if (!sessionKey) {
      return { ok: false, message: '当前未打开角色聊天，无法读取世界书建档' };
    }

    return await enqueueSessionTask(sessionKey, async () => {
      const settings = await ensureSettingsLoaded();
      const state = await getSessionState(sessionKey);

      if (!force && state.meta.bootstrappedAt !== null) {
        return { ok: true, skipped: true, message: '该会话已完成过世界书建档，已跳过重复覆写', state };
      }

      const profile = await getCharacterWorldBookProfile();
      if (!profile || !profile.combinedText || profile.combinedText.trim().length === 0) {
        return {
          ok: false,
          skipped: true,
          message: '当前角色卡与绑定世界书中暂无可提取的角色设定',
        };
      }

      const nowMs = getEffectiveDate(settings).getTime();
      /** @type {'llm' | 'local'} */
      let source = 'local';
      /** @type {unknown} */
      let bootstrapPayload = null;

      // 优先使用另一个通用主力 API（绝不走硅基流动向量槽位）
      const bootstrapMessages = buildCharacterBootstrapPrompt(state, profile);
      const llmRes = await callCharacterBootstrap(settings, bootstrapMessages);
      if (llmRes.ok && llmRes.content) {
        const parsed = safeParseJson(llmRes.content);
        if (parsed.ok && parsed.data && typeof parsed.data === 'object') {
          source = 'llm';
          bootstrapPayload = parsed.data;
        }
      }

      // 若通用主力 API 未配置、断网或输出解析失败，无缝降级为本地结构化建档
      if (bootstrapPayload === null) {
        source = 'local';
        bootstrapPayload = extractLocalBootstrapProfile(profile);
      }

      const updated = applyCharacterBootstrap(state, bootstrapPayload, { now: nowMs, source });
      const saved = await saveSessionState(sessionKey, updated);

      if (runtime.activeSessionKey === sessionKey) {
        runtime.activeState = saved;
      }
      runtime.lastError = null;
      const sourceLabel = source === 'llm' ? '通用主力 API 深度解析' : '本地规则自动解析';
      const loreCount = profile.loreEntries.length;
      runtime.statusMessage = `已自动从角色卡与世界书（${loreCount} 条）完善面板（${sourceLabel}，生成 ${saved.self_model.facts.length} 条设定）`;
      notifyRuntimeListeners();

      return {
        ok: true,
        source,
        message: runtime.statusMessage,
        state: saved,
      };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[HumanMind] bootstrapCharacterFromWorldInfo failed safely:', err);
    return { ok: false, message: `世界书自动建档异常：${msg}` };
  }
}

/**
 * 切换角色或聊天记录时刷新活跃会话上下文；若检测到全新角色会话且开启自动建档，
 * 自动后台读取角色卡与世界书设定并完善面板。
 * @returns {Promise<void>}
 */
export async function refreshActiveSession() {
  try {
    const settings = await ensureSettingsLoaded();
    const identity = getCurrentSessionIdentity();
    runtime.activeIdentity = identity;
    runtime.activeSessionKey = identity ? identity.sessionKey : null;

    if (!identity) {
      runtime.activeState = null;
      injectSystemPrompt('', DEFAULT_INJECTION_DEPTH);
      runtime.statusMessage = '未打开角色聊天';
      notifyRuntimeListeners();
      return;
    }

    const state = await getSessionState(identity.sessionKey);
    runtime.activeState = state;
    runtime.lastError = null;
    runtime.statusMessage = `已切换到会话：${identity.characterName}`;
    notifyRuntimeListeners();

    // 新角色首次出现：自动读取角色卡 + 世界书设定并完善面板（非阻塞后台队列执行）
    const isFreshCharacterSession =
      state.meta.bootstrappedAt === null &&
      state.meta.turnCount === 0 &&
      state.self_model.facts.length === 0;
    if (
      settings.behavior.enabled &&
      settings.behavior.autoBootstrapFromWorldInfo !== false &&
      isFreshCharacterSession
    ) {
      bootstrapCharacterFromWorldInfo({
        force: false,
        sessionKeyOverride: identity.sessionKey,
      }).catch((err) => {
        debugLog('新角色自动世界书建档异常（已忽略）', err);
      });
    }
  } catch (err) {
    console.warn('[HumanMind] refreshActiveSession failed:', err);
  }
}

/* ============================================================================
 * 暴露给 UI 面板（ui/panelController.js）的控制器接口与事件总线
 * ============================================================================ */

/**
 * 获取当前完整运行时只读快照（供 UI 面板渲染情绪仪表、记忆库与 Debug 轨迹）。
 * @returns {Record<string, any>}
 */
export function getRuntimeSnapshot() {
  return {
    initialized: runtime.initialized,
    settings: normalizeSettings(runtime.settings),
    activeIdentity: runtime.activeIdentity ? { ...runtime.activeIdentity } : null,
    activeSessionKey: runtime.activeSessionKey,
    activeState: runtime.activeState ? normalizeState(runtime.activeState) : null,
    lastDebugTrace: runtime.lastDebugTrace ? { ...runtime.lastDebugTrace } : null,
    statusMessage: runtime.statusMessage,
    lastError: runtime.lastError,
    stConnected: getSTContext() !== null,
  };
}

/**
 * 订阅运行时快照变更事件，返回取消订阅函数。
 * @param {(snapshot: Record<string, any>) => void} listener
 * @returns {() => void}
 */
export function subscribeRuntime(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  runtime.listeners.add(listener);
  return () => {
    runtime.listeners.delete(listener);
  };
}

/**
 * 供 UI 面板触发手动睡眠期深度巩固。
 * @returns {Promise<{ ok: boolean, message: string, state?: HumanMindState, fuzzedCount?: number }>}
 */
export function runManualSleepConsolidation() {
  return runSleepConsolidation(runtime.activeSessionKey || undefined);
}

/**
 * 供调试面板安全修改当前会话状态（经单会话串行队列与 normalizeState 严格校验后落盘）。
 *
 * @param {(draftState: HumanMindState) => HumanMindState | void} mutator
 * @returns {Promise<{ ok: boolean, state?: HumanMindState, error?: string }>}
 */
export async function updateStateFromDebug(mutator, sessionKeyOverride) {
  if (typeof mutator !== 'function') {
    return { ok: false, error: 'mutator 必须为函数' };
  }

  const identity = getCurrentSessionIdentity();
  const sessionKey =
    typeof sessionKeyOverride === 'string' && sessionKeyOverride.trim().length > 0
      ? sessionKeyOverride.trim()
      : runtime.activeSessionKey || (identity ? identity.sessionKey : null);
  if (!sessionKey) {
    return { ok: false, error: '当前没有打开的角色会话' };
  }

  try {
    const saved = await enqueueSessionTask(sessionKey, async () => {
      const current = await getSessionState(sessionKey);
      const draft = normalizeState(current);
      const returned = await mutator(draft);
      const candidate = returned && typeof returned === 'object' ? returned : draft;
      return saveSessionState(sessionKey, candidate);
    });

    if (runtime.activeSessionKey === sessionKey) {
      runtime.activeState = saved;
    }
    runtime.lastError = null;
    runtime.statusMessage = '调试面板状态修改已保存';
    notifyRuntimeListeners();
    return { ok: true, state: saved };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    runtime.lastError = msg;
    runtime.statusMessage = `调试更新失败：${msg}`;
    notifyRuntimeListeners();
    return { ok: false, error: msg };
  }
}

/**
 * 从 IndexedDB 重新加载全局设置并同步更新运行时缓存与冷场计时器。
 * @returns {Promise<HumanMindSettings>}
 */
export async function reloadSettings() {
  const loaded = await getSettings();
  runtime.settings = loaded;
  runtime.settingsLoaded = true;
  if (!loaded.behavior.enabled) {
    injectSystemPrompt('', DEFAULT_INJECTION_DEPTH);
  }
  if (runtime.activeSessionKey && runtime.dirtySessionsForSleep.has(runtime.activeSessionKey)) {
    scheduleIdleConsolidation(runtime.activeSessionKey);
  }
  notifyRuntimeListeners();
  return normalizeSettings(loaded);
}

/**
 * 保存新设置并热更新运行时缓存（供设置面板表单保存调用）。
 * @param {unknown} nextSettings
 * @returns {Promise<HumanMindSettings>}
 */
export async function saveAndReloadSettings(nextSettings) {
  const saved = await saveSettings(nextSettings);
  runtime.settings = saved;
  runtime.settingsLoaded = true;
  if (!saved.behavior.enabled) {
    injectSystemPrompt('', DEFAULT_INJECTION_DEPTH);
  }
  if (runtime.activeSessionKey && runtime.dirtySessionsForSleep.has(runtime.activeSessionKey)) {
    scheduleIdleConsolidation(runtime.activeSessionKey);
  }
  runtime.statusMessage = '设置已保存并生效';
  notifyRuntimeListeners();
  return normalizeSettings(saved);
}

/**
 * 重置当前活跃会话的全部记忆与情绪状态。
 * @returns {Promise<{ ok: boolean, state?: HumanMindState, error?: string }>}
 */
export async function resetActiveSession() {
  const identity = getCurrentSessionIdentity();
  const sessionKey = runtime.activeSessionKey || (identity ? identity.sessionKey : null);
  if (!sessionKey) {
    return { ok: false, error: '当前没有活跃会话' };
  }

  const fresh = await enqueueSessionTask(sessionKey, async () => {
    clearIdleTimer(sessionKey);
    runtime.dirtySessionsForSleep.delete(sessionKey);
    injectSystemPrompt('', DEFAULT_INJECTION_DEPTH);
    return resetSessionState(sessionKey);
  });

  runtime.activeState = fresh;
  runtime.lastDebugTrace = null;
  runtime.statusMessage = '已重置当前会话的记忆与情绪状态';
  notifyRuntimeListeners();
  return { ok: true, state: fresh };
}

/**
 * 导出当前会话快照 JSON 字符串（供 UI 导出按钮调用）。
 * @returns {Promise<{ ok: boolean, json?: string, sessionKey?: string, error?: string }>}
 */
export async function exportActiveSession() {
  const sessionKey = runtime.activeSessionKey || getCurrentSessionIdentity()?.sessionKey || null;
  if (!sessionKey) {
    return { ok: false, error: '当前没有活跃会话可供导出' };
  }
  const json = await exportSessionSnapshot(sessionKey);
  return { ok: true, json, sessionKey };
}

/**
 * 向当前会话导入快照 JSON 字符串（供 UI 导入按钮调用）。
 * @param {string} jsonString
 * @returns {Promise<{ ok: boolean, state?: HumanMindState, error?: string }>}
 */
export async function importActiveSession(jsonString) {
  const sessionKey = runtime.activeSessionKey || getCurrentSessionIdentity()?.sessionKey || null;
  if (!sessionKey) {
    return { ok: false, error: '请先打开一个角色聊天后再导入快照' };
  }
  const result = await enqueueSessionTask(sessionKey, () =>
    importSessionSnapshot(sessionKey, jsonString),
  );
  if (result.ok) {
    runtime.activeState = result.state;
    runtime.statusMessage = '快照导入成功并已刷新当前状态';
    notifyRuntimeListeners();
  }
  return result;
}

/**
 * 导出整库全量备份（全部角色/会话 + 全局设置）。
 * @returns {Promise<{ ok: boolean, json?: string, error?: string }>}
 */
export async function exportFullDatabaseBackup() {
  try {
    const json = await exportFullBackup();
    return { ok: true, json };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 导入整库全量备份并热刷新当前会话与设置。
 * @param {string} jsonString
 */
export async function importFullDatabaseBackup(jsonString) {
  const result = await importFullBackup(jsonString);
  if (result.ok) {
    await reloadSettings();
    await refreshActiveSession();
    runtime.statusMessage = `整库备份导入成功（还原 ${result.importedSessionCount} 个会话）`;
    notifyRuntimeListeners();
  }
  return result;
}

/**
 * 供设置面板“一键测试”按钮测试指定功能槽位连通性。
 * @param {import('./core/schema.js').RoutingSlotName} slotName
 * @param {unknown} [settingsOverride]
 */
export async function testApiSlot(slotName, settingsOverride) {
  const targetSettings = settingsOverride !== undefined ? settingsOverride : await ensureSettingsLoaded();
  return testSlotConnection(targetSettings, slotName);
}

/**
 * 供设置面板自动索引主力 API（或指定渠道）的可用模型名列表。
 * @param {string} [providerId]
 * @param {unknown} [settingsOverride]
 */
export async function fetchAvailableModels(providerId = '', settingsOverride) {
  const targetSettings = settingsOverride !== undefined ? settingsOverride : await ensureSettingsLoaded();
  return fetchProviderModels(targetSettings, providerId);
}

/**
 * 获取全部已持久化会话列表（供 UI 会话管理视图使用）。
 */
export function getPersistedSessions() {
  return listSessions();
}

/**
 * 按会话键读取指定角色的独立状态（供悬浮窗多角色进度查看面板使用）。
 * @param {string} sessionKey
 * @returns {Promise<HumanMindState>}
 */
export function getSessionStateByKey(sessionKey) {
  return getSessionState(sessionKey);
}

/**
 * 打包给 UI 面板挂载接口的完整控制器对象。
 */
export const humanMindController = Object.freeze({
  getRuntimeSnapshot,
  subscribeRuntime,
  runManualSleepConsolidation,
  bootstrapCharacterFromWorldInfo,
  updateStateFromDebug,
  reloadSettings,
  saveAndReloadSettings,
  refreshActiveSession,
  resetActiveSession,
  exportActiveSession,
  importActiveSession,
  exportFullDatabaseBackup,
  importFullDatabaseBackup,
  testApiSlot,
  fetchAvailableModels,
  getPersistedSessions,
  getSessionStateByKey,
  getEffectiveDate,
});

/* ============================================================================
 * 挂载全局拦截器与浏览器端自动初始化
 * ============================================================================ */

if (typeof globalThis !== 'undefined') {
  globalThis.humanMindIntercept = humanMindIntercept;
}
if (typeof window !== 'undefined') {
  window.humanMindIntercept = humanMindIntercept;
}

/**
 * 停止可能仍在运行的扩展容器监听与轮询。
 */
function cleanupPanelMountWatcher() {
  if (typeof runtime.stopPanelWatcher === 'function') {
    runtime.stopPanelWatcher();
    runtime.stopPanelWatcher = null;
  }
}

/**
 * 独立幂等挂载全局悬浮窗按钮与一角色一独立沙盒面板：
 * 直接挂载到 `document.body`，不依赖 `#extensions_settings2` 是否渲染或主模板是否加载成功。
 *
 * @returns {Promise<boolean>}
 */
export async function ensureFloatingWidgetMounted() {
  if (typeof document === 'undefined' || (!document.body && !document.documentElement)) {
    return false;
  }
  if (document.querySelector('.hm-float-root')) {
    return true;
  }
  try {
    const panelModule = await importVersionedPanelModule();
    if (panelModule && typeof panelModule.mountFloatingProgressWidget === 'function') {
      panelModule.mountFloatingProgressWidget(humanMindController);
      return Boolean(document.querySelector('.hm-float-root'));
    }
    return false;
  } catch (err) {
    console.warn('[HumanMind] 悬浮窗挂载异常（不影响聊天核心功能）:', err);
    return false;
  }
}

/**
 * 幂等挂载 HumanMind 面板：防止在 DOMContentLoaded / APP_READY / MutationObserver
 * 多次触发时重复插入两个面板。
 *
 * @returns {Promise<boolean>}
 */
export async function ensurePanelMounted() {
  if (typeof document === 'undefined') {
    return false;
  }
  // 无论主设置抽屉是否就绪，先确保悬浮窗按钮已独立挂载到 body
  await ensureFloatingWidgetMounted();

  if (runtime.panelMounted || document.getElementById('humanmind-root')) {
    runtime.panelMounted = true;
    cleanupPanelMountWatcher();
    return true;
  }
  if (!getSTExtensionSettingsContainer()) {
    return false;
  }
  if (runtime.panelMountPromise !== null) {
    return runtime.panelMountPromise;
  }

  runtime.panelMountPromise = (async () => {
    try {
      const panelModule = await importVersionedPanelModule();
      let mounted = false;
      if (panelModule && typeof panelModule.mountHumanMindPanel === 'function') {
        mounted = Boolean(await panelModule.mountHumanMindPanel(humanMindController));
      } else if (panelModule && typeof panelModule.initPanel === 'function') {
        mounted = Boolean(await panelModule.initPanel(humanMindController));
      }
      if (mounted || document.getElementById('humanmind-root')) {
        runtime.panelMounted = true;
        cleanupPanelMountWatcher();
        return true;
      }
      return false;
    } catch (uiErr) {
      console.warn('[HumanMind] UI 面板挂载异常（不影响聊天核心功能）:', uiErr);
      return false;
    } finally {
      runtime.panelMountPromise = null;
    }
  })();

  return runtime.panelMountPromise;
}

/**
 * 若 SillyTavern 尚未渲染 `#extensions_settings2` / `#extensions_settings`，
 * 启动带超时停止的 MutationObserver + 轻量轮询完成幂等挂载。
 */
function watchForExtensionContainerAndMount() {
  if (typeof document === 'undefined' || runtime.panelMounted || runtime.stopPanelWatcher) {
    return;
  }

  let stopped = false;
  /** @type {MutationObserver | null} */
  let observer = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let stopTimer = null;

  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (stopTimer !== null) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    if (runtime.stopPanelWatcher === stop) {
      runtime.stopPanelWatcher = null;
    }
  };

  runtime.stopPanelWatcher = stop;

  const tryMount = () => {
    if (stopped) {
      return;
    }
    if (getSTExtensionSettingsContainer()) {
      ensurePanelMounted().then((ok) => {
        if (ok) {
          stop();
        }
      });
    }
  };

  if (typeof MutationObserver === 'function' && document.body) {
    observer = new MutationObserver(tryMount);
    observer.observe(document.body, { childList: true, subtree: true });
  }

  pollTimer = setInterval(tryMount, UI_MOUNT_POLL_INTERVAL_MS);
  stopTimer = setTimeout(stop, UI_MOUNT_OBSERVER_TIMEOUT_MS);
}

/**
 * 重置运行时初始化标记（仅用于自动化单测隔离不同模拟宿主场景）。
 */
export function resetRuntimeForTests() {
  if (runtime.unbindEvents) {
    runtime.unbindEvents();
    runtime.unbindEvents = null;
  }
  cleanupPanelMountWatcher();
  for (const timer of runtime.idleTimers.values()) {
    clearTimeout(timer);
  }
  runtime.idleTimers.clear();
  runtime.dirtySessionsForSleep.clear();
  runtime.sessionQueues.clear();
  runtime.listeners.clear();
  runtime.initialized = false;
  runtime.settingsLoaded = false;
  runtime.panelMounted = false;
  runtime.panelMountPromise = null;
  runtime.settings = createDefaultSettings();
  runtime.activeIdentity = null;
  runtime.activeSessionKey = null;
  runtime.activeState = null;
  runtime.lastDebugTrace = null;
  runtime.lastError = null;
  runtime.statusMessage = 'HumanMind 已就绪';
}

/**
 * 初始化 HumanMind 扩展：加载配置、绑定 SillyTavern 事件（含 APP_READY）、
 * 刷新当前会话并兼容酒馆异步加载时序完成幂等 UI 挂载。
 *
 * @returns {Promise<void>}
 */
export async function initHumanMind() {
  if (runtime.initialized) {
    if (typeof document !== 'undefined') {
      await ensurePanelMounted();
    }
    return;
  }
  runtime.initialized = true;

  try {
    await reloadSettings();

    if (runtime.unbindEvents) {
      runtime.unbindEvents();
    }
    runtime.unbindEvents = bindSTEvents({
      onAppReady: () => {
        ensurePanelMounted().catch(() => {});
        refreshActiveSession().catch(() => {});
      },
      onMessageReceived: () => handleMessageReceived(),
      onChatChanged: () => refreshActiveSession(),
      onMessageDeleted: () => refreshActiveSession(),
      onCharacterDeleted: () => refreshActiveSession(),
    });

    await refreshActiveSession();

    // 兼容三种酒馆加载时机：优先独立挂载悬浮窗 + 立即挂载主面板 + APP_READY 回调 + 容器延迟出现监听
    if (typeof document !== 'undefined') {
      await ensureFloatingWidgetMounted();
      const mountedNow = await ensurePanelMounted();
      if (!mountedNow) {
        watchForExtensionContainerAndMount();
      }
    }
  } catch (err) {
    console.warn('[HumanMind] initHumanMind encountered non-fatal error:', err);
    runtime.lastError = err instanceof Error ? err.message : String(err);
    notifyRuntimeListeners();
  }
}

/**
 * 在浏览器环境中等待 DOM 就绪后自动启动（Node / Vitest 导入时不触发副作用）。
 */
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const start = () => {
    initHumanMind().catch((err) => {
      console.warn('[HumanMind] auto-init error:', err);
    });
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
