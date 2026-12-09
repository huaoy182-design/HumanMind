/**
 * @fileoverview HumanMind 响应式可视化调试面板与多渠道配置控制器。
 *
 * 职责：
 * 1. 动态加载 `ui/panel.html` 并挂载至 SillyTavern `#extensions_settings2`（回退 `#extensions_settings`）。
 * 2. 驱动三大 Tab（沙盒调试 / 记忆库 / API设置）的实时双向绑定与 IndexedDB 持久化。
 * 3. 实时联动 `core/emotionEngine.js`、`core/dynamicsEngine.js`、`core/decayEngine.js`、`core/consolidator.js`
 *    与 `adapters/apiRouter.js`，提供毫秒级本地沙盒推演与一键连通性探针。
 *
 * 安全原则：全部动态文本渲染均采用 `textContent` 防范 XSS，所有用户输入均严格裁剪校验。
 */

import {
  FACT_STATUSES,
  ROUTING_SLOTS,
  SUPPRESSED_STATUSES,
  clamp,
  createDefaultState,
  createEpisodicMemory,
  createFact,
  createProvider,
  createSuppressedMemory,
  normalizeSettings,
  normalizeState,
} from '../core/schema.js';
import {
  calculateInhibitionThreshold,
  evaluateSuppressedMemories,
  updateMood,
} from '../core/emotionEngine.js';
import { computeInteractionStance } from '../core/dynamicsEngine.js';
import { computeMemoryStrength } from '../core/decayEngine.js';
import { upsertEdge } from '../core/graphStore.js';
import { deriveRelationshipStage } from '../core/consolidator.js';
import { estimateTokenCount } from '../core/promptBuilder.js';
import {
  applyGeneralBackendPreset,
  applySiliconFlowVectorPreset,
} from '../adapters/apiRouter.js';
import { getSTExtensionSettingsContainer } from '../adapters/stBridge.js';

const SLOT_ORDER = Object.freeze([
  ROUTING_SLOTS.QUICK_EVALUATOR,
  ROUTING_SLOTS.EMBEDDING,
  ROUTING_SLOTS.RERANKER,
  ROUTING_SLOTS.FAST_EXTRACTOR,
  ROUTING_SLOTS.DEEP_CONSOLIDATOR,
]);

const TEXT_SLOTS = new Set([
  ROUTING_SLOTS.QUICK_EVALUATOR,
  ROUTING_SLOTS.FAST_EXTRACTOR,
  ROUTING_SLOTS.DEEP_CONSOLIDATOR,
]);

const STAGE_LABELS = Object.freeze({
  stranger: '陌生期',
  acquaintance: '熟人期',
  ambiguous: '暧昧期',
  intimate: '亲密期',
});

const STANCE_LABELS = Object.freeze([
  { key: 'approachEffort', label: '主动补偿度 approachEffort' },
  { key: 'shortReplyTolerance', label: '简短回复容忍 shortReplyTolerance' },
  { key: 'cautionLevel', label: '社交谨慎度 cautionLevel' },
  { key: 'deadlockRisk', label: '双冷僵局风险 deadlockRisk' },
  { key: 'powerTension', label: '主导权张力 powerTension' },
  { key: 'expressionOpenness', label: '表达开放度 expressionOpenness' },
  { key: 'directness', label: '表达直率度 directness' },
  { key: 'irritabilityPressure', label: '烦躁/发火压力 irritabilityPressure' },
]);

/**
 * 格式化两位小数。
 * @param {number} num
 * @returns {string}
 */
function fmt2(num) {
  return Number.isFinite(num) ? num.toFixed(2) : '0.00';
}

/**
 * 安全创建带类名与纯文本内容的 DOM 元素（彻底杜绝 XSS）。
 * @param {string} tag
 * @param {string} [className='']
 * @param {string} [text='']
 * @returns {HTMLElement}
 */
function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== '') {
    node.textContent = text;
  }
  return node;
}

/**
 * 清空容器节点下全部子元素。
 * @param {HTMLElement | null} container
 */
function clearChildren(container) {
  if (!container) {
    return;
  }
  while (container.firstChild) {
    container.removeChild(container.firstChild);
  }
}

/**
 * 构建带目标小时数的模拟时间戳（保留今日年月日，设置整点小时）。
 * @param {number} hour - 0..23
 * @param {number | null} [baseMs]
 * @returns {number}
 */
function buildSimulatedTimestampForHour(hour, baseMs = null) {
  const safeHour = Math.round(clamp(hour, 0, 23, 14));
  const d =
    typeof baseMs === 'number' && Number.isFinite(baseMs) && baseMs > 0
      ? new Date(baseMs)
      : new Date();
  d.setHours(safeHour, 0, 0, 0);
  return d.getTime();
}

/**
 * @typedef {Object} HumanMindPanelController
 * @property {() => Record<string, any>} getRuntimeSnapshot
 * @property {(listener: (snapshot: Record<string, any>) => void) => () => void} subscribeRuntime
 * @property {() => Promise<{ ok: boolean, message: string, state?: import('../core/schema.js').HumanMindState }>} runManualSleepConsolidation
 * @property {(options?: { force?: boolean }) => Promise<{ ok: boolean, skipped?: boolean, source?: 'llm' | 'local', message: string, state?: import('../core/schema.js').HumanMindState }>} bootstrapCharacterFromWorldInfo
 * @property {(mutator: (draft: import('../core/schema.js').HumanMindState) => import('../core/schema.js').HumanMindState | void, sessionKeyOverride?: string) => Promise<{ ok: boolean, state?: import('../core/schema.js').HumanMindState, error?: string }>} updateStateFromDebug
 * @property {() => Promise<void>} refreshActiveSession
 * @property {() => Promise<import('../core/schema.js').HumanMindSettings>} reloadSettings
 * @property {(nextSettings: unknown) => Promise<import('../core/schema.js').HumanMindSettings>} saveAndReloadSettings
 * @property {() => Promise<{ ok: boolean, state?: import('../core/schema.js').HumanMindState, error?: string }>} resetActiveSession
 * @property {() => Promise<{ ok: boolean, json?: string, sessionKey?: string, error?: string }>} exportActiveSession
 * @property {(jsonString: string) => Promise<{ ok: boolean, state?: import('../core/schema.js').HumanMindState, error?: string }>} importActiveSession
 * @property {() => Promise<{ ok: boolean, json?: string, error?: string }>} exportFullDatabaseBackup
 * @property {(jsonString: string) => Promise<{ ok: boolean, importedSessionCount?: number, error?: string }>} importFullDatabaseBackup
 * @property {(slotName: import('../core/schema.js').RoutingSlotName, settingsOverride?: unknown) => Promise<{ ok: boolean, latencyMs: number, message: string }>} testApiSlot
 * @property {(providerId?: string, settingsOverride?: unknown) => Promise<{ ok: boolean, models: string[], latencyMs: number, message: string, error: string | null }>} fetchAvailableModels
 * @property {() => Promise<Array<Record<string, any>>>} getPersistedSessions
 * @property {(sessionKey: string) => Promise<import('../core/schema.js').HumanMindState>} getSessionStateByKey
 * @property {(settings?: import('../core/schema.js').HumanMindSettings) => Date} getEffectiveDate
 */

/**
 * 安全解析本地文件为 UTF-8 文本（优先原生 file.text()，老旧移动端 WebView 回退 FileReader）。
 * @param {File} file
 * @returns {Promise<string>}
 */
function readFileAsText(file) {
  if (file && typeof file.text === 'function') {
    return file.text();
  }
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('当前浏览器不支持读取本地文件'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsText(file, 'utf-8');
  });
}

/**
 * 当 `ui/panel.html` 加载失败时，在酒馆扩展区展示友好的纯 DOM 兜底提示（绝不使用未转义 HTML）。
 * @param {HTMLElement} hostContainer
 * @param {string} reason
 */
function renderPanelLoadFallback(hostContainer, reason) {
  if (document.getElementById('humanmind-root')) {
    return;
  }
  const root = el('div', 'hm-root');
  root.id = 'humanmind-root';
  const notice = el('div', 'hm-notice');
  const title = el('strong', '', 'HumanMind 面板加载失败：');
  notice.appendChild(title);
  notice.appendChild(
    document.createTextNode(
      `${reason}。核心记忆拦截与存储逻辑不受影响，请刷新页面或检查扩展目录内是否存在 ui/panel.html。`,
    ),
  );
  root.appendChild(notice);
  hostContainer.appendChild(root);
}

/**
 * 使用 DOMParser 解析静态模板 HTML，返回根元素。
 * @param {string} htmlText
 * @returns {Element | null}
 */
function parseStaticTemplateRoot(htmlText) {
  if (typeof DOMParser === 'function') {
    const doc = new DOMParser().parseFromString(htmlText.trim(), 'text/html');
    return doc.body.firstElementChild;
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = htmlText.trim();
  return tpl.content.firstElementChild;
}

/** @type {(() => Promise<void>) | null} */
let forceOpenAndResetFloatingDrawer = null;

/**
 * 解析悬浮窗最佳挂载宿主节点：
 * 若酒馆主题/插件在 `document.body` 上加了 transform / filter / backdrop-filter / perspective，
 * `body` 内部的 `position: fixed` 会失效并被 `body { overflow: hidden }` 裁切，此时改挂 `document.documentElement`。
 * @returns {HTMLElement | null}
 */
function resolveFloatingHostElement() {
  if (typeof document === 'undefined') return null;
  const body = document.body;
  const rootEl = document.documentElement;
  if (!body) return rootEl || null;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const cs = window.getComputedStyle(body);
      const hasContainingTrap =
        (cs.transform && cs.transform !== 'none') ||
        (cs.filter && cs.filter !== 'none') ||
        (cs.backdropFilter && cs.backdropFilter !== 'none') ||
        (cs.perspective && cs.perspective !== 'none') ||
        (cs.contain && cs.contain !== 'none');
      if (hasContainingTrap && rootEl) {
        return rootEl;
      }
    } catch {
      // 忽略样式计算异常
    }
  }
  return body;
}

/**
 * 挂载并初始化 HumanMind 响应式面板。
 *
 * @param {HumanMindPanelController} controller
 * @returns {Promise<boolean>}
 */
export async function mountHumanMindPanel(controller) {
  if (typeof document === 'undefined' || !controller) {
    return false;
  }

  // 最优先挂载独立悬浮窗（确保即便后续模板拉取或某控件异常，悬浮按钮也 100% 在线）
  mountFloatingProgressWidget(controller);

  // 防重复挂载
  if (document.getElementById('humanmind-root')) {
    return true;
  }

  const hostContainer = getSTExtensionSettingsContainer();
  if (!hostContainer) {
    return false;
  }

  let htmlText = '';
  try {
    const templateUrlObj = new URL('./panel.html', import.meta.url);
    if (templateUrlObj.protocol === 'http:' || templateUrlObj.protocol === 'https:') {
      templateUrlObj.searchParams.set('v', '0.4.0');
    }
    const response = await fetch(templateUrlObj.href, { cache: 'no-cache' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    htmlText = await response.text();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    renderPanelLoadFallback(hostContainer, `无法加载模板 ui/panel.html（${msg}）`);
    return false;
  }

  const parsedRoot = parseStaticTemplateRoot(htmlText);
  if (!parsedRoot) {
    renderPanelLoadFallback(hostContainer, '模板 ui/panel.html 内容为空');
    return false;
  }
  const root = document.importNode ? document.importNode(parsedRoot, true) : parsedRoot;
  hostContainer.appendChild(root);

  // 非 SillyTavern 宿主环境（无 jQuery 抽屉代理）下的抽屉折叠兜底
  if (typeof window !== 'undefined' && typeof window.jQuery === 'undefined') {
    const toggleHeader = root.querySelector('.inline-drawer-toggle');
    const drawerContent = root.querySelector('.inline-drawer-content');
    if (toggleHeader && drawerContent) {
      toggleHeader.addEventListener('click', () => {
        drawerContent.classList.toggle('hm-hidden');
      });
    }
  }

  /** @param {string} id */
  const $id = (id) => /** @type {any} */ (document.getElementById(id));

  // ==================== 全部 DOM 元素引用（与 panel.html 一一对应） ====================
  const dom = {
    masterEnabled: $id('hm-master-enabled'),
    showFloatingBtn: $id('hm-show-floating-btn'),
    btnOpenFloat: $id('hm-btn-open-float'),
    sessionBadge: $id('hm-session-badge'),
    statusBar: $id('hm-status-bar'),
    tabBtns: [
      $id('hm-tab-btn-sandbox'),
      $id('hm-tab-btn-memory'),
      $id('hm-tab-btn-api'),
    ],
    tabPanels: {
      sandbox: $id('hm-tab-sandbox'),
      memory: $id('hm-tab-memory'),
      api: $id('hm-tab-api'),
    },

    // Tab 1: 仪表盘与沙盒
    stageBadge: $id('hm-stage-badge'),
    inhibitionCard: $id('hm-inhibition-card'),
    inhibitionVal: $id('hm-inhibition-val'),
    inhibitionBar: $id('hm-inhibition-bar'),
    inhibitionBreakdown: $id('hm-inhibition-breakdown'),
    gaugeValenceVal: $id('hm-gauge-valence-val'),
    gaugeValenceBar: $id('hm-gauge-valence-bar'),
    gaugeArousalVal: $id('hm-gauge-arousal-val'),
    gaugeArousalBar: $id('hm-gauge-arousal-bar'),
    gaugeVulnVal: $id('hm-gauge-vuln-val'),
    gaugeVulnBar: $id('hm-gauge-vuln-bar'),
    gaugeAngerVal: $id('hm-gauge-anger-val'),
    gaugeAngerBar: $id('hm-gauge-anger-bar'),
    gaugeEnergyVal: $id('hm-gauge-energy-val'),
    gaugeEnergyBar: $id('hm-gauge-energy-bar'),
    gaugeIntimacyVal: $id('hm-gauge-intimacy-val'),
    gaugeIntimacyBar: $id('hm-gauge-intimacy-bar'),
    gaugeSignalWarmthVal: $id('hm-gauge-signal-warmth-val'),
    gaugeSignalWarmthBar: $id('hm-gauge-signal-warmth-bar'),
    gaugeSignalCautionVal: $id('hm-gauge-signal-caution-val'),
    gaugeSignalCautionBar: $id('hm-gauge-signal-caution-bar'),

    timeCurrentLabel: $id('hm-time-current-label'),
    timeOverrideEnabled: $id('hm-time-override-enabled'),
    btnTimeDay: $id('hm-btn-time-day'),
    btnTimeNight: $id('hm-btn-time-night'),
    timeHourSelect: $id('hm-time-hour-select'),

    sliderValence: $id('hm-slider-valence'),
    valValence: $id('hm-val-valence'),
    sliderArousal: $id('hm-slider-arousal'),
    valArousal: $id('hm-val-arousal'),
    sliderVuln: $id('hm-slider-vuln'),
    valVuln: $id('hm-val-vuln'),
    sliderAnger: $id('hm-slider-anger'),
    valAnger: $id('hm-val-anger'),
    sliderEnergy: $id('hm-slider-energy'),
    valEnergy: $id('hm-val-energy'),
    sliderIntimacy: $id('hm-slider-intimacy'),
    valIntimacy: $id('hm-val-intimacy'),
    btnSimEncourage: $id('hm-btn-sim-encourage'),
    btnBootstrapWorldInfo: $id('hm-btn-bootstrap-worldinfo'),

    selfWarmth: $id('hm-self-warmth'),
    selfWarmthVal: $id('hm-self-warmth-val'),
    selfReactivity: $id('hm-self-reactivity'),
    selfReactivityVal: $id('hm-self-reactivity-val'),
    selfDominance: $id('hm-self-dominance'),
    selfDominanceVal: $id('hm-self-dominance-val'),
    selfGuard: $id('hm-self-guard'),
    selfGuardVal: $id('hm-self-guard-val'),
    selfEmpathy: $id('hm-self-empathy'),
    selfEmpathyVal: $id('hm-self-empathy-val'),
    selfExpressiveness: $id('hm-self-expressiveness'),
    selfExpressivenessVal: $id('hm-self-expressiveness-val'),
    selfIntentPreset: $id('hm-self-intent-preset'),
    selfIntent: $id('hm-self-intent'),
    selfIntentVal: $id('hm-self-intent-val'),
    selfAwareness: $id('hm-self-awareness'),
    mirrorPerceived: $id('hm-mirror-perceived'),
    profileValues: $id('hm-profile-values'),
    profileSpeech: $id('hm-profile-speech'),
    profileSleepStart: $id('hm-profile-sleep-start'),
    profileSleepEnd: $id('hm-profile-sleep-end'),

    userWarmth: $id('hm-user-warmth'),
    userWarmthVal: $id('hm-user-warmth-val'),
    userReactivity: $id('hm-user-reactivity'),
    userReactivityVal: $id('hm-user-reactivity-val'),
    userDominance: $id('hm-user-dominance'),
    userDominanceVal: $id('hm-user-dominance-val'),
    userGuard: $id('hm-user-guard'),
    userGuardVal: $id('hm-user-guard-val'),
    userEmpathy: $id('hm-user-empathy'),
    userEmpathyVal: $id('hm-user-empathy-val'),
    userExpressiveness: $id('hm-user-expressiveness'),
    userExpressivenessVal: $id('hm-user-expressiveness-val'),

    sliderSigWarmth: $id('hm-slider-sig-warmth'),
    valSigWarmth: $id('hm-val-sig-warmth'),
    sliderSigCaution: $id('hm-slider-sig-caution'),
    valSigCaution: $id('hm-val-sig-caution'),
    sliderSigFriction: $id('hm-slider-sig-friction'),
    valSigFriction: $id('hm-val-sig-friction'),
    sliderSigSupply: $id('hm-slider-sig-supply'),
    valSigSupply: $id('hm-val-sig-supply'),

    stanceBars: $id('hm-stance-bars'),
    stanceGuidance: $id('hm-stance-guidance'),

    inspectPromptMeta: $id('hm-inspect-prompt-meta'),
    inspectPromptText: $id('hm-inspect-prompt-text'),
    inspectRetrieval: $id('hm-inspect-retrieval'),
    inspectSuppressed: $id('hm-inspect-suppressed'),

    // Tab 2: 记忆库
    selfFactsList: $id('hm-self-facts-list'),
    selfFactKey: $id('hm-self-fact-key'),
    selfFactValue: $id('hm-self-fact-value'),
    btnAddSelfFact: $id('hm-btn-add-self-fact'),

    userFactsList: $id('hm-user-facts-list'),
    userFactKey: $id('hm-user-fact-key'),
    userFactValue: $id('hm-user-fact-value'),
    btnAddUserFact: $id('hm-btn-add-user-fact'),

    episodesList: $id('hm-episodes-list'),
    episodeSummary: $id('hm-episode-summary'),
    episodeKeywords: $id('hm-episode-keywords'),
    episodeArousal: $id('hm-episode-arousal'),
    btnAddEpisode: $id('hm-btn-add-episode'),

    edgesList: $id('hm-edges-list'),
    edgeSource: $id('hm-edge-source'),
    edgeRelation: $id('hm-edge-relation'),
    edgeTarget: $id('hm-edge-target'),
    btnAddEdge: $id('hm-btn-add-edge'),

    suppressedList: $id('hm-suppressed-list'),
    suppressedContent: $id('hm-suppressed-content'),
    suppressedMinIntimacy: $id('hm-suppressed-min-intimacy'),
    suppressedReqInhib: $id('hm-suppressed-req-inhib'),
    btnAddSuppressed: $id('hm-btn-add-suppressed'),

    btnSleepNow: $id('hm-btn-sleep-now'),
    btnExportJson: $id('hm-btn-export-json'),
    btnImportJson: $id('hm-btn-import-json'),
    btnExportFull: $id('hm-btn-export-full'),
    btnImportFull: $id('hm-btn-import-full'),
    importFileInput: $id('hm-import-file-input'),
    importFullInput: $id('hm-import-full-input'),
    btnResetSession: $id('hm-btn-reset-session'),
    memoryActionMsg: $id('hm-memory-action-msg'),

    // Tab 3: API 设置与行为策略
    behaviorMaxChars: $id('hm-behavior-max-chars'),
    behaviorIdleMins: $id('hm-behavior-idle-mins'),
    behaviorAutoExtract: $id('hm-behavior-auto-extract'),
    behaviorAutoConsolidate: $id('hm-behavior-auto-consolidate'),
    behaviorAutoBootstrap: $id('hm-behavior-auto-bootstrap'),
    behaviorDebugLog: $id('hm-behavior-debug-log'),

    providersList: $id('hm-providers-list'),
    btnAddSiliconFlow: $id('hm-btn-add-siliconflow'),
    btnAddGeneralApi: $id('hm-btn-add-general-api'),
    btnNewProvider: $id('hm-btn-new-provider'),
    providerEditor: $id('hm-provider-editor'),
    provId: $id('hm-prov-id'),
    provName: $id('hm-prov-name'),
    provBaseUrl: $id('hm-prov-baseurl'),
    provApiKey: $id('hm-prov-apikey'),
    provHeaders: $id('hm-prov-headers'),
    btnSaveProvider: $id('hm-btn-save-provider'),
    btnCancelProvider: $id('hm-btn-cancel-provider'),

    defaultTextProvider: $id('hm-default-text-provider'),
    btnFetchDefaultModels: $id('hm-btn-fetch-default-models'),
    defaultTextModelsResult: $id('hm-default-text-models-result'),
    defaultTextModelSelect: $id('hm-default-text-model-select'),
    defaultTextModel: $id('hm-default-text-model'),
    defaultTextModelList: $id('hm-default-text-model-list'),

    slots: {
      quickEvaluator: {
        enabled: $id('hm-slot-quickEvaluator-enabled'),
        provider: $id('hm-slot-quickEvaluator-provider'),
        model: $id('hm-slot-quickEvaluator-model'),
        timeout: $id('hm-slot-quickEvaluator-timeout'),
        testBtn: $id('hm-slot-quickEvaluator-test'),
        result: $id('hm-slot-quickEvaluator-result'),
      },
      embedding: {
        enabled: $id('hm-slot-embedding-enabled'),
        provider: $id('hm-slot-embedding-provider'),
        model: $id('hm-slot-embedding-model'),
        timeout: $id('hm-slot-embedding-timeout'),
        testBtn: $id('hm-slot-embedding-test'),
        result: $id('hm-slot-embedding-result'),
      },
      reranker: {
        enabled: $id('hm-slot-reranker-enabled'),
        provider: $id('hm-slot-reranker-provider'),
        model: $id('hm-slot-reranker-model'),
        timeout: $id('hm-slot-reranker-timeout'),
        testBtn: $id('hm-slot-reranker-test'),
        result: $id('hm-slot-reranker-result'),
      },
      fastExtractor: {
        enabled: $id('hm-slot-fastExtractor-enabled'),
        provider: $id('hm-slot-fastExtractor-provider'),
        model: $id('hm-slot-fastExtractor-model'),
        timeout: $id('hm-slot-fastExtractor-timeout'),
        testBtn: $id('hm-slot-fastExtractor-test'),
        result: $id('hm-slot-fastExtractor-result'),
      },
      deepConsolidator: {
        enabled: $id('hm-slot-deepConsolidator-enabled'),
        reuse: $id('hm-slot-deepConsolidator-reuse'),
        provider: $id('hm-slot-deepConsolidator-provider'),
        model: $id('hm-slot-deepConsolidator-model'),
        timeout: $id('hm-slot-deepConsolidator-timeout'),
        testBtn: $id('hm-slot-deepConsolidator-test'),
        result: $id('hm-slot-deepConsolidator-result'),
      },
    },
  };

  /** 本地预览状态（用于拖动滑块时 0ms 即时重算仪表盘，同时防抖落盘） */
  let currentSnapshot = controller.getRuntimeSnapshot();
  let sandboxDraftState = currentSnapshot.activeState
    ? normalizeState(currentSnapshot.activeState)
    : createDefaultState();
  let isResetConfirmPending = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let resetConfirmTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let sliderSaveTimer = null;

  /** Tab 2 记忆原地编辑状态（非空时点击保存将覆盖对应 ID 而非新增重复条目） */
  /** @type {string | null} */
  let editingSelfFactId = null;
  /** @type {string | null} */
  let editingUserFactId = null;
  /** @type {string | null} */
  let editingEpisodeId = null;
  /** @type {string | null} */
  let editingSuppressedId = null;

  /**
   * 展示记忆库底部反馈提示。
   * @param {string} text
   * @param {boolean} isError
   */
  function showMemoryFeedback(text, isError = false) {
    if (!dom.memoryActionMsg) {
      return;
    }
    dom.memoryActionMsg.textContent = text;
    dom.memoryActionMsg.className = `hm-feedback-box ${isError ? 'hm-probe-err' : 'hm-probe-ok'}`;
  }

  /**
   * 展示指定 API 槽位的测试/保存反馈。
   * @param {string} slotName
   * @param {string} text
   * @param {boolean} ok
   */
  function showSlotProbeResult(slotName, text, ok) {
    const slotDom = dom.slots[slotName];
    if (!slotDom || !slotDom.result) {
      return;
    }
    slotDom.result.textContent = text;
    slotDom.result.className = `hm-probe-result ${ok ? 'hm-probe-ok' : 'hm-probe-err'}`;
  }

  /**
   * 切换顶部 3 个 Tab 视图。
   * @param {'sandbox' | 'memory' | 'api'} tabName
   */
  function switchTab(tabName) {
    for (const btn of dom.tabBtns) {
      if (!btn) {
        continue;
      }
      const isTarget = btn.dataset.hmTab === tabName;
      btn.classList.toggle('hm-active', isTarget);
      btn.setAttribute('aria-selected', String(isTarget));
    }
    for (const [key, panel] of Object.entries(dom.tabPanels)) {
      if (panel) {
        panel.classList.toggle('hm-active', key === tabName);
      }
    }
  }

  /**
   * 根据给定状态与设置实时渲染仪表盘、防线分解、博弈姿态与压抑门控预览。
   * @param {import('../core/schema.js').HumanMindState} state
   * @param {import('../core/schema.js').HumanMindSettings} settings
   */
  function renderLiveDashboard(state, settings) {
    const effectiveDate = controller.getEffectiveDate(settings);
    const inhibReport = calculateInhibitionThreshold(state, effectiveDate);
    const evalReport = evaluateSuppressedMemories(state, effectiveDate);
    const stance = computeInteractionStance(state, state.lastSignals, evalReport);

    // 关系阶段与抑制阈值高亮
    const stageText = STAGE_LABELS[state.relationship.stage] || state.relationship.stage;
    dom.stageBadge.textContent = `${stageText} (${fmt2(state.relationship.intimacy)})`;
    dom.inhibitionVal.textContent = fmt2(inhibReport.inhibitionThreshold);
    dom.inhibitionBar.style.width = `${Math.round(inhibReport.inhibitionThreshold * 100)}%`;
    dom.inhibitionCard.classList.toggle('hm-inhibition-low', inhibReport.inhibitionThreshold <= 0.35);

    const bd = inhibReport.breakdown;
    const periodLabel = bd.isLateNight ? '深夜低防线' : '白天全额防线';
    dom.inhibitionBreakdown.textContent =
      `基础 ${fmt2(bd.baseDefense)} ｜ 昼夜 -${fmt2(bd.circadianDiscount)}（${String(bd.hour).padStart(2, '0')}:00 ${periodLabel} · 窗口 ${bd.sleepWindow}） ｜ 脆弱 -${fmt2(bd.vulnerabilityDiscount)} ｜ 唤醒 -${fmt2(bd.arousalDiscount)} ｜ 怒气 -${fmt2(bd.angerDiscount)} ｜ 疲惫 -${fmt2(bd.energyDiscount)}`;

    // 核心进度条（含怒气、精力、对方姿态信号）
    const valencePct = Math.round(((state.mood.valence + 1) / 2) * 100);
    dom.gaugeValenceVal.textContent = fmt2(state.mood.valence);
    dom.gaugeValenceBar.style.width = `${clamp(valencePct, 0, 100, 50)}%`;

    dom.gaugeArousalVal.textContent = fmt2(state.mood.arousal);
    dom.gaugeArousalBar.style.width = `${Math.round(state.mood.arousal * 100)}%`;

    dom.gaugeVulnVal.textContent = fmt2(state.mood.vulnerability);
    dom.gaugeVulnBar.style.width = `${Math.round(state.mood.vulnerability * 100)}%`;

    dom.gaugeAngerVal.textContent = fmt2(state.mood.anger);
    dom.gaugeAngerBar.style.width = `${Math.round(state.mood.anger * 100)}%`;

    dom.gaugeEnergyVal.textContent = fmt2(state.mood.energy);
    dom.gaugeEnergyBar.style.width = `${Math.round(state.mood.energy * 100)}%`;

    dom.gaugeIntimacyVal.textContent = fmt2(state.relationship.intimacy);
    dom.gaugeIntimacyBar.style.width = `${Math.round(state.relationship.intimacy * 100)}%`;

    dom.gaugeSignalWarmthVal.textContent = fmt2(state.lastSignals.userWarmth);
    dom.gaugeSignalWarmthBar.style.width = `${Math.round(state.lastSignals.userWarmth * 100)}%`;

    dom.gaugeSignalCautionVal.textContent = fmt2(state.lastSignals.userCaution);
    dom.gaugeSignalCautionBar.style.width = `${Math.round(state.lastSignals.userCaution * 100)}%`;

    // 模拟时钟状态展示
    const hh = String(effectiveDate.getHours()).padStart(2, '0');
    const mm = String(effectiveDate.getMinutes()).padStart(2, '0');
    dom.timeCurrentLabel.textContent = settings.behavior.enableTimeOverride
      ? `模拟时钟 ${hh}:${mm}`
      : `真实时钟 ${hh}:${mm}`;
    dom.timeOverrideEnabled.checked = settings.behavior.enableTimeOverride === true;
    dom.timeHourSelect.value = String(effectiveDate.getHours());

    // 实时博弈立场进度条与引导句
    clearChildren(dom.stanceBars);
    for (const item of STANCE_LABELS) {
      const value = clamp(stance.stanceVector[item.key], 0, 1, 0);
      const wrap = el('div', 'hm-gauge-item');
      const head = el('div', 'hm-gauge-head');
      head.appendChild(el('span', '', item.label));
      head.appendChild(el('span', 'hm-mono', fmt2(value)));
      const meter = el('div', 'hm-meter');
      const fill = el('div', 'hm-meter-fill hm-fill-stance');
      fill.style.width = `${Math.round(value * 100)}%`;
      meter.appendChild(fill);
      wrap.appendChild(head);
      wrap.appendChild(meter);
      dom.stanceBars.appendChild(wrap);
    }

    clearChildren(dom.stanceGuidance);
    if (stance.guidanceLines.length === 0) {
      dom.stanceGuidance.appendChild(el('div', 'hm-muted', '当前双方状态较均衡，无特殊博弈偏置引导。'));
    } else {
      for (const line of stance.guidanceLines) {
        dom.stanceGuidance.appendChild(el('div', 'hm-guidance-line', line));
      }
    }

    // 透视区：隐性压抑记忆（已解锁 vs 锁闭 + 次日余波）
    clearChildren(dom.inspectSuppressed);
    if (
      evalReport.unlocked.length === 0 &&
      evalReport.stillLocked.length === 0 &&
      evalReport.aftermathHints.length === 0
    ) {
      dom.inspectSuppressed.appendChild(el('div', 'hm-muted', '当前会话暂无隐性压抑记忆，可在「记忆库」手动添加测试。'));
    } else {
      for (const item of evalReport.unlocked) {
        const row = el('div', 'hm-item-row');
        const main = el('div', 'hm-item-main');
        main.appendChild(el('span', 'hm-badge hm-badge-ok', '已解锁 · 允许流露'));
        main.appendChild(el('div', '', item.content));
        main.appendChild(
          el(
            'div',
            'hm-muted',
            `要求亲密度 >= ${fmt2(item.minIntimacy)}，抑制阈值 <= ${fmt2(item.requiredLowInhibition)}`,
          ),
        );
        row.appendChild(main);
        dom.inspectSuppressed.appendChild(row);
      }
      for (const item of evalReport.stillLocked) {
        const row = el('div', 'hm-item-row hm-item-outdated');
        const main = el('div', 'hm-item-main');
        main.appendChild(el('span', 'hm-badge hm-badge-warn', '锁闭中 · 绝不注入主模型'));
        main.appendChild(el('div', '', item.content));
        main.appendChild(
          el(
            'div',
            'hm-muted',
            `需亲密度 >= ${fmt2(item.minIntimacy)}（当前 ${fmt2(state.relationship.intimacy)}）且抑制 <= ${fmt2(item.requiredLowInhibition)}（当前 ${fmt2(evalReport.inhibitionThreshold)}）`,
          ),
        );
        row.appendChild(main);
        dom.inspectSuppressed.appendChild(row);
      }
      for (const hint of evalReport.aftermathHints) {
        dom.inspectSuppressed.appendChild(el('div', 'hm-guidance-line', `【次日余波】${hint}`));
      }
    }
  }

  /**
   * 将当前状态同步写入沙盒滑块与人格输入框（避免在用户正在编辑文本框时粗暴抢焦点）。
   * @param {import('../core/schema.js').HumanMindState} state
   */
  function syncSandboxControls(state) {
    dom.sliderValence.value = String(state.mood.valence);
    dom.valValence.textContent = fmt2(state.mood.valence);
    dom.sliderArousal.value = String(state.mood.arousal);
    dom.valArousal.textContent = fmt2(state.mood.arousal);
    dom.sliderVuln.value = String(state.mood.vulnerability);
    dom.valVuln.textContent = fmt2(state.mood.vulnerability);
    dom.sliderAnger.value = String(state.mood.anger);
    dom.valAnger.textContent = fmt2(state.mood.anger);
    dom.sliderEnergy.value = String(state.mood.energy);
    dom.valEnergy.textContent = fmt2(state.mood.energy);
    dom.sliderIntimacy.value = String(state.relationship.intimacy);
    dom.valIntimacy.textContent = fmt2(state.relationship.intimacy);

    const st = state.self_model.traits;
    dom.selfWarmth.value = String(st.warmth);
    dom.selfWarmthVal.textContent = fmt2(st.warmth);
    dom.selfReactivity.value = String(st.reactivity);
    dom.selfReactivityVal.textContent = fmt2(st.reactivity);
    dom.selfDominance.value = String(st.dominance);
    dom.selfDominanceVal.textContent = fmt2(st.dominance);
    dom.selfGuard.value = String(st.guard);
    dom.selfGuardVal.textContent = fmt2(st.guard);
    dom.selfEmpathy.value = String(st.empathy);
    dom.selfEmpathyVal.textContent = fmt2(st.empathy);
    dom.selfExpressiveness.value = String(st.expressiveness);
    dom.selfExpressivenessVal.textContent = fmt2(st.expressiveness);

    dom.selfIntent.value = String(state.self_model.approachIntent);
    dom.selfIntentVal.textContent = fmt2(state.self_model.approachIntent);
    const matchingPreset = ['0', '0.8', '0.35', '-0.7'].find(
      (v) => Math.abs(Number(v) - state.self_model.approachIntent) < 0.01,
    );
    dom.selfIntentPreset.value = matchingPreset !== undefined ? matchingPreset : 'custom';

    if (document.activeElement !== dom.selfAwareness) {
      dom.selfAwareness.value = state.self_model.selfAwareness || '';
    }
    if (document.activeElement !== dom.mirrorPerceived) {
      dom.mirrorPerceived.value = state.self_model.mirrorCognition?.perceivedSelfByUser || '';
    }
    if (document.activeElement !== dom.profileValues) {
      dom.profileValues.value = (state.self_model.profile?.coreValues || []).join(', ');
    }
    if (document.activeElement !== dom.profileSpeech) {
      dom.profileSpeech.value = state.self_model.profile?.speechStyle || '';
    }
    if (document.activeElement !== dom.profileSleepStart) {
      dom.profileSleepStart.value = String(state.self_model.profile?.sleepSchedule?.lateNightStartHour ?? 23);
    }
    if (document.activeElement !== dom.profileSleepEnd) {
      dom.profileSleepEnd.value = String(state.self_model.profile?.sleepSchedule?.lateNightEndHour ?? 5);
    }

    const ut = state.user_model.traits;
    dom.userWarmth.value = String(ut.warmth);
    dom.userWarmthVal.textContent = fmt2(ut.warmth);
    dom.userReactivity.value = String(ut.reactivity);
    dom.userReactivityVal.textContent = fmt2(ut.reactivity);
    dom.userDominance.value = String(ut.dominance);
    dom.userDominanceVal.textContent = fmt2(ut.dominance);
    dom.userGuard.value = String(ut.guard);
    dom.userGuardVal.textContent = fmt2(ut.guard);
    dom.userEmpathy.value = String(ut.empathy);
    dom.userEmpathyVal.textContent = fmt2(ut.empathy);
    dom.userExpressiveness.value = String(ut.expressiveness);
    dom.userExpressivenessVal.textContent = fmt2(ut.expressiveness);

    const sig = state.lastSignals;
    dom.sliderSigWarmth.value = String(sig.userWarmth);
    dom.valSigWarmth.textContent = fmt2(sig.userWarmth);
    dom.sliderSigCaution.value = String(sig.userCaution);
    dom.valSigCaution.textContent = fmt2(sig.userCaution);
    dom.sliderSigFriction.value = String(sig.friction);
    dom.valSigFriction.textContent = fmt2(sig.friction);
    dom.sliderSigSupply.value = String(sig.emotionalSupply);
    dom.valSigSupply.textContent = fmt2(sig.emotionalSupply);
  }

  /**
   * 渲染透视区：上轮实际注入文本与本次召回记忆及图谱联想路径。
   * @param {Record<string, any> | null} trace
   */
  function renderInspectorTrace(trace) {
    if (!trace) {
      dom.inspectPromptMeta.textContent = '尚未触发生成';
      dom.inspectPromptText.textContent = '（发送一条消息触发拦截器后在此查看实际注入文本）';
      clearChildren(dom.inspectRetrieval);
      dom.inspectRetrieval.appendChild(el('div', 'hm-muted', '暂无检索轨迹'));
      return;
    }

    const embTag = trace.usedEmbedding ? '向量' : '本地词法';
    const rerankTag = trace.usedReranker ? '+精排' : '';
    const quickTag = trace.usedQuickEvaluator ? ' · 快速语义评估' : '';
    const estTokens = Number.isFinite(trace.estimatedTokens)
      ? trace.estimatedTokens
      : estimateTokenCount(trace.injectedPrompt || '');
    dom.inspectPromptMeta.textContent = `${trace.injectedChars}/${trace.maxChars} 字 · ~${estTokens} tokens · ${embTag}${rerankTag}${quickTag}`;
    dom.inspectPromptText.textContent = trace.injectedPrompt || '（本轮无注入内容）';

    clearChildren(dom.inspectRetrieval);
    const clearMems = Array.isArray(trace.clearMemories) ? trace.clearMemories : [];
    const fuzzyMems = Array.isArray(trace.fuzzyMemories) ? trace.fuzzyMemories : [];
    const graphTrace = Array.isArray(trace.graphTrace) ? trace.graphTrace : [];

    dom.inspectRetrieval.appendChild(
      el(
        'div',
        'hm-muted',
        `检索线索：「${trace.queryText || '（空）'}」｜ 清晰 ${clearMems.length} 条 · 模糊 ${fuzzyMems.length} 条 · 丢弃 ${trace.droppedCount || 0} 条`,
      ),
    );

    for (const mem of clearMems) {
      const row = el('div', 'hm-item-row');
      const main = el('div', 'hm-item-main');
      main.appendChild(
        el('span', 'hm-badge hm-badge-ok', `清晰 · 总分 ${fmt2(mem.score)} · 强度 ${fmt2(mem.currentStrength)}`),
      );
      main.appendChild(el('div', '', mem.displayText || mem.summary));
      row.appendChild(main);
      dom.inspectRetrieval.appendChild(row);
    }

    for (const mem of fuzzyMems) {
      const row = el('div', 'hm-item-row');
      const main = el('div', 'hm-item-main');
      main.appendChild(
        el('span', 'hm-badge hm-badge-warn', `模糊 · 总分 ${fmt2(mem.score)} · 强度 ${fmt2(mem.currentStrength)}`),
      );
      main.appendChild(el('div', '', mem.displayText || mem.fuzzySummary || mem.summary));
      row.appendChild(main);
      dom.inspectRetrieval.appendChild(row);
    }

    if (graphTrace.length > 0) {
      const traceWrap = el('div', 'hm-subblock');
      traceWrap.appendChild(el('div', 'hm-subtitle', `图谱扩散联想路径（${graphTrace.length} 条）`));
      for (const step of graphTrace.slice(0, 6)) {
        const pathText = Array.isArray(step.path) ? step.path.join(' → ') : `${step.from} → ${step.to}`;
        traceWrap.appendChild(
          el('div', 'hm-mono', `[${step.hop}跳 · 激活 ${fmt2(step.activation)}] ${pathText}`),
        );
      }
      dom.inspectRetrieval.appendChild(traceWrap);
    }
  }

  /**
   * 渲染 Tab 2 的全部 5 组记忆列表。
   * @param {import('../core/schema.js').HumanMindState} state
   * @param {import('../core/schema.js').HumanMindSettings} settings
   */
  function renderMemoryLists(state, settings) {
    const effectiveNowMs = controller.getEffectiveDate(settings).getTime();

    // 1. 事实列表通用渲染器
    /** @param {HTMLElement} container @param {'self' | 'user'} scope @param {import('../core/schema.js').Fact[]} facts */
    const renderFacts = (container, scope, facts) => {
      clearChildren(container);
      if (!facts || facts.length === 0) {
        container.appendChild(el('div', 'hm-muted', '暂无记录'));
        return;
      }
      for (const fact of facts) {
        const isOutdated = fact.status === FACT_STATUSES.OUTDATED;
        const row = el('div', `hm-item-row${isOutdated ? ' hm-item-outdated' : ''}`);
        const main = el('div', 'hm-item-main');
        const head = el('div', '', `${fact.key}：${fact.value}`);
        const meta = el(
          'span',
          `hm-badge ${isOutdated ? 'hm-badge-muted' : 'hm-badge-ok'}`,
          isOutdated ? 'outdated（已过时）' : `active · 置信 ${fmt2(fact.confidence)}`,
        );
        main.appendChild(meta);
        main.appendChild(head);

        const actions = el('div', 'hm-item-actions');
        const editBtn = el('button', 'hm-btn hm-btn-secondary hm-btn-sm', '编辑');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => {
          if (scope === 'self') {
            editingSelfFactId = fact.id;
            dom.selfFactKey.value = fact.key;
            dom.selfFactValue.value = fact.value;
            dom.selfFactKey.focus();
          } else {
            editingUserFactId = fact.id;
            dom.userFactKey.value = fact.key;
            dom.userFactValue.value = fact.value;
            dom.userFactKey.focus();
          }
          showMemoryFeedback(`正在编辑「${fact.key}」，修改后点击保存按钮即可覆盖原条目`);
        });

        const toggleBtn = el(
          'button',
          'hm-btn hm-btn-secondary hm-btn-sm',
          isOutdated ? '设为有效' : '标为过时',
        );
        toggleBtn.type = 'button';
        toggleBtn.addEventListener('click', () => {
          mutateAndPersist((draft) => {
            const list = scope === 'self' ? draft.self_model.facts : draft.user_model.facts;
            const target = list.find((f) => f.id === fact.id);
            if (target) {
              target.status =
                target.status === FACT_STATUSES.ACTIVE
                  ? FACT_STATUSES.OUTDATED
                  : FACT_STATUSES.ACTIVE;
              target.updatedAt = Date.now();
            }
          });
        });

        const delBtn = el('button', 'hm-btn hm-btn-danger hm-btn-sm', '删除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          if (scope === 'self' && editingSelfFactId === fact.id) {
            editingSelfFactId = null;
          }
          if (scope === 'user' && editingUserFactId === fact.id) {
            editingUserFactId = null;
          }
          mutateAndPersist((draft) => {
            if (scope === 'self') {
              draft.self_model.facts = draft.self_model.facts.filter((f) => f.id !== fact.id);
            } else {
              draft.user_model.facts = draft.user_model.facts.filter((f) => f.id !== fact.id);
            }
          });
        });

        actions.appendChild(editBtn);
        actions.appendChild(toggleBtn);
        actions.appendChild(delBtn);
        row.appendChild(main);
        row.appendChild(actions);
        container.appendChild(row);
      }
    };

    renderFacts(dom.selfFactsList, 'self', state.self_model.facts);
    renderFacts(dom.userFactsList, 'user', state.user_model.facts);

    // 2. 情景记忆列表
    clearChildren(dom.episodesList);
    if (state.episodic_memories.length === 0) {
      dom.episodesList.appendChild(el('div', 'hm-muted', '暂无情景记忆'));
    } else {
      for (const mem of state.episodic_memories) {
        const liveStrength = computeMemoryStrength(mem, effectiveNowMs);
        const row = el('div', 'hm-item-row');
        const main = el('div', 'hm-item-main');
        const statusText = mem.isFuzzed ? '已模糊' : liveStrength < 0.35 ? '待模糊' : '清晰';
        main.appendChild(
          el(
            'span',
            `hm-badge ${mem.isFuzzed || liveStrength < 0.35 ? 'hm-badge-warn' : 'hm-badge-ok'}`,
            `${statusText} · 强度 ${fmt2(liveStrength)} · 唤醒 ${fmt2(mem.emotionTag.arousal)} · 召回 ${mem.recallCount} 次`,
          ),
        );
        main.appendChild(el('div', '', mem.summary || mem.fuzzySummary));
        if (mem.fuzzySummary) {
          main.appendChild(el('div', 'hm-muted', `模糊印象：${mem.fuzzySummary}`));
        }
        const actions = el('div', 'hm-item-actions');
        const editBtn = el('button', 'hm-btn hm-btn-secondary hm-btn-sm', '编辑');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => {
          editingEpisodeId = mem.id;
          dom.episodeSummary.value = mem.summary || mem.fuzzySummary || '';
          dom.episodeKeywords.value = (mem.keywords || []).join(', ');
          dom.episodeArousal.value = String(mem.emotionTag?.arousal ?? 0.5);
          dom.episodeSummary.focus();
          showMemoryFeedback('正在编辑情景记忆，修改后点击「保存 / 新增情景记忆」即可覆盖');
        });
        const delBtn = el('button', 'hm-btn hm-btn-danger hm-btn-sm', '删除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          if (editingEpisodeId === mem.id) {
            editingEpisodeId = null;
          }
          mutateAndPersist((draft) => {
            draft.episodic_memories = draft.episodic_memories.filter((m) => m.id !== mem.id);
          });
        });
        actions.appendChild(editBtn);
        actions.appendChild(delBtn);
        row.appendChild(main);
        row.appendChild(actions);
        dom.episodesList.appendChild(row);
      }
    }

    // 3. 时序知识图谱三元组
    clearChildren(dom.edgesList);
    if (state.graph_edges.length === 0) {
      dom.edgesList.appendChild(el('div', 'hm-muted', '暂无知识图谱三元组'));
    } else {
      for (const edge of state.graph_edges) {
        const isOutdated = edge.status === 'outdated';
        const row = el('div', `hm-item-row${isOutdated ? ' hm-item-outdated' : ''}`);
        const main = el('div', 'hm-item-main');
        main.appendChild(
          el(
            'span',
            `hm-badge ${isOutdated ? 'hm-badge-muted' : 'hm-badge-accent'}`,
            `${edge.status} · 权重 ${fmt2(edge.weight)}`,
          ),
        );
        main.appendChild(el('div', 'hm-mono', `(${edge.source}) —[${edge.relation}]→ (${edge.target})`));
        const actions = el('div', 'hm-item-actions');
        const delBtn = el('button', 'hm-btn hm-btn-danger hm-btn-sm', '删除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          mutateAndPersist((draft) => {
            draft.graph_edges = draft.graph_edges.filter((e) => e.id !== edge.id);
          });
        });
        actions.appendChild(delBtn);
        row.appendChild(main);
        row.appendChild(actions);
        dom.edgesList.appendChild(row);
      }
    }

    // 4. 隐性/压抑记忆列表
    clearChildren(dom.suppressedList);
    if (state.suppressed_memories.length === 0) {
      dom.suppressedList.appendChild(el('div', 'hm-muted', '暂无隐性/压抑记忆'));
    } else {
      for (const sup of state.suppressed_memories) {
        const row = el('div', 'hm-item-row');
        const main = el('div', 'hm-item-main');
        const badgeCls =
          sup.status === SUPPRESSED_STATUSES.EXPRESSED ? 'hm-badge-ok' : 'hm-badge-warn';
        main.appendChild(
          el(
            'span',
            `hm-badge ${badgeCls}`,
            `${sup.status} · 亲密>=${fmt2(sup.minIntimacy)} · 抑制<=${fmt2(sup.requiredLowInhibition)}`,
          ),
        );
        main.appendChild(el('div', '', sup.content));

        const actions = el('div', 'hm-item-actions');
        const editSupBtn = el('button', 'hm-btn hm-btn-secondary hm-btn-sm', '编辑');
        editSupBtn.type = 'button';
        editSupBtn.addEventListener('click', () => {
          editingSuppressedId = sup.id;
          dom.suppressedContent.value = sup.content;
          dom.suppressedMinIntimacy.value = String(sup.minIntimacy);
          dom.suppressedReqInhib.value = String(sup.requiredLowInhibition);
          dom.suppressedContent.focus();
          showMemoryFeedback('正在编辑隐性记忆，修改后点击「保存 / 添加隐性记忆」即可覆盖');
        });
        actions.appendChild(editSupBtn);
        if (sup.status !== SUPPRESSED_STATUSES.SUPPRESSED) {
          const resetSupBtn = el('button', 'hm-btn hm-btn-secondary hm-btn-sm', '重新压抑');
          resetSupBtn.type = 'button';
          resetSupBtn.addEventListener('click', () => {
            mutateAndPersist((draft) => {
              const target = draft.suppressed_memories.find((s) => s.id === sup.id);
              if (target) {
                target.status = SUPPRESSED_STATUSES.SUPPRESSED;
                target.expressedAt = null;
              }
            });
          });
          actions.appendChild(resetSupBtn);
        }
        const delBtn = el('button', 'hm-btn hm-btn-danger hm-btn-sm', '删除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          if (editingSuppressedId === sup.id) {
            editingSuppressedId = null;
          }
          mutateAndPersist((draft) => {
            draft.suppressed_memories = draft.suppressed_memories.filter((s) => s.id !== sup.id);
          });
        });
        actions.appendChild(delBtn);
        row.appendChild(main);
        row.appendChild(actions);
        dom.suppressedList.appendChild(row);
      }
    }
  }

  /**
   * 渲染 Tab 3 的行为配置、API 渠道池列表与 4 槽位路由表单。
   * @param {import('../core/schema.js').HumanMindSettings} settings
   */
  function renderSettingsTab(settings) {
    dom.masterEnabled.checked = settings.behavior.enabled;
    dom.showFloatingBtn.checked = settings.behavior.showFloatingButton !== false;

    if (document.activeElement !== dom.behaviorMaxChars) {
      dom.behaviorMaxChars.value = String(settings.behavior.maxPromptChars);
    }
    if (document.activeElement !== dom.behaviorIdleMins) {
      dom.behaviorIdleMins.value = String(settings.behavior.idleConsolidationMinutes);
    }
    dom.behaviorAutoExtract.checked = settings.behavior.autoExtractOnMessage;
    dom.behaviorAutoConsolidate.checked = settings.behavior.autoConsolidateOnIdle;
    dom.behaviorAutoBootstrap.checked = settings.behavior.autoBootstrapFromWorldInfo !== false;
    dom.behaviorDebugLog.checked = settings.behavior.debugLogging;

    // 渲染渠道池列表
    clearChildren(dom.providersList);
    if (settings.providers.length === 0) {
      dom.providersList.appendChild(
        el('div', 'hm-muted', '尚未添加任何 API 渠道。可点击上方「一键添加硅基流动预设」或新增自定义渠道。'),
      );
    } else {
      for (const provider of settings.providers) {
        const row = el('div', 'hm-item-row');
        const main = el('div', 'hm-item-main');
        main.appendChild(el('strong', '', provider.name || provider.id));
        main.appendChild(el('div', 'hm-mono hm-muted', provider.baseUrl || '（未填 Base URL）'));
        main.appendChild(
          el(
            'span',
            `hm-badge ${provider.apiKey ? 'hm-badge-ok' : 'hm-badge-warn'}`,
            provider.apiKey ? 'API Key 已配置' : '未填 API Key',
          ),
        );

        const actions = el('div', 'hm-item-actions');
        const editBtn = el('button', 'hm-btn hm-btn-secondary hm-btn-sm', '编辑');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => openProviderEditor(provider));

        const delBtn = el('button', 'hm-btn hm-btn-danger hm-btn-sm', '删除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          const next = normalizeSettings(currentSnapshot.settings);
          next.providers = next.providers.filter((p) => p.id !== provider.id);
          if (next.defaultTextBackend.providerId === provider.id) {
            next.defaultTextBackend.providerId = '';
          }
          for (const slot of SLOT_ORDER) {
            if (next.routing[slot].providerId === provider.id) {
              next.routing[slot].providerId = '';
            }
          }
          await controller.saveAndReloadSettings(next);
        });

        actions.appendChild(editBtn);
        actions.appendChild(delBtn);
        row.appendChild(main);
        row.appendChild(actions);
        dom.providersList.appendChild(row);
      }
    }

    // 更新全局默认后台文本 API
    clearChildren(dom.defaultTextProvider);
    const defaultEmptyOpt = document.createElement('option');
    defaultEmptyOpt.value = '';
    defaultEmptyOpt.textContent =
      settings.providers.length === 0 ? '请先在上方添加渠道' : '-- 不设全局默认 --';
    dom.defaultTextProvider.appendChild(defaultEmptyOpt);
    for (const prov of settings.providers) {
      const opt = document.createElement('option');
      opt.value = prov.id;
      opt.textContent = prov.name || prov.baseUrl || prov.id;
      dom.defaultTextProvider.appendChild(opt);
    }
    dom.defaultTextProvider.value = settings.defaultTextBackend?.providerId || '';
    if (document.activeElement !== dom.defaultTextModel) {
      dom.defaultTextModel.value = settings.defaultTextBackend?.model || '';
    }

    // 更新 5 个槽位的渠道下拉选项与表单值
    for (const slotName of SLOT_ORDER) {
      const slotDom = dom.slots[slotName];
      const slotCfg = settings.routing[slotName];
      if (!slotDom || !slotCfg) {
        continue;
      }

      slotDom.enabled.checked = slotCfg.enabled;

      clearChildren(slotDom.provider);
      const emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      if (settings.providers.length === 0) {
        emptyOpt.textContent = '请先在上方添加渠道';
      } else if (TEXT_SLOTS.has(slotName)) {
        emptyOpt.textContent = '-- 继承全局默认（或选渠道） --';
      } else {
        emptyOpt.textContent = '-- 请选择渠道 --';
      }
      slotDom.provider.appendChild(emptyOpt);

      for (const prov of settings.providers) {
        const opt = document.createElement('option');
        opt.value = prov.id;
        opt.textContent = prov.name || prov.baseUrl || prov.id;
        slotDom.provider.appendChild(opt);
      }
      slotDom.provider.value = slotCfg.providerId || '';

      if (document.activeElement !== slotDom.model) {
        slotDom.model.value = slotCfg.model || '';
      }
      if (document.activeElement !== slotDom.timeout) {
        slotDom.timeout.value = String(Math.round(slotCfg.timeoutMs / 1000));
      }

      if (slotName === ROUTING_SLOTS.DEEP_CONSOLIDATOR && slotDom.reuse) {
        const isReusing = slotCfg.reuseFastExtractor === true;
        slotDom.reuse.checked = isReusing;
        slotDom.provider.disabled = isReusing;
        slotDom.model.disabled = isReusing;
      }
    }
  }

  /**
   * 完整渲染所有视图区域。
   * @param {Record<string, any>} snapshot
   */
  function renderAll(snapshot) {
    currentSnapshot = snapshot;
    const settings = normalizeSettings(snapshot.settings);
    sandboxDraftState = snapshot.activeState
      ? normalizeState(snapshot.activeState)
      : createDefaultState();

    // 会话与状态条
    if (snapshot.activeIdentity) {
      dom.sessionBadge.textContent = `${snapshot.activeIdentity.characterName} · ${snapshot.activeIdentity.chatId}`;
      dom.sessionBadge.className = 'hm-badge hm-badge-accent';
    } else {
      dom.sessionBadge.textContent = '未打开角色聊天（预览模式）';
      dom.sessionBadge.className = 'hm-badge hm-badge-muted';
    }

    dom.statusBar.textContent = snapshot.statusMessage || 'HumanMind 已就绪';
    dom.statusBar.classList.toggle('hm-status-error', Boolean(snapshot.lastError));

    syncSandboxControls(sandboxDraftState);
    renderLiveDashboard(sandboxDraftState, settings);
    renderInspectorTrace(snapshot.lastDebugTrace);
    renderMemoryLists(sandboxDraftState, settings);
    renderSettingsTab(settings);
  }

  /**
   * 将沙盒/记忆库修改持久化到 IndexedDB；若未打开会话则仅做本地预览提示。
   * @param {(draft: import('../core/schema.js').HumanMindState) => void} mutator
   */
  async function mutateAndPersist(mutator) {
    mutator(sandboxDraftState);
    renderLiveDashboard(sandboxDraftState, currentSnapshot.settings);

    if (!currentSnapshot.activeSessionKey) {
      renderMemoryLists(sandboxDraftState, currentSnapshot.settings);
      dom.statusBar.textContent = '当前未打开角色聊天：已在本地沙盒预览（打开角色会话后自动持久化）';
      return;
    }

    const res = await controller.updateStateFromDebug((draft) => {
      mutator(draft);
      return draft;
    });
    if (!res.ok) {
      showMemoryFeedback(`保存失败：${res.error}`, true);
    }
  }

  /**
   * 滑块防抖落盘：拖动中实时更新仪表盘与立场，停手 160ms 后写入 IndexedDB。
   * @param {(draft: import('../core/schema.js').HumanMindState) => void} mutator
   */
  function scheduleSliderPersist(mutator) {
    mutator(sandboxDraftState);
    renderLiveDashboard(sandboxDraftState, currentSnapshot.settings);

    if (sliderSaveTimer !== null) {
      clearTimeout(sliderSaveTimer);
    }
    sliderSaveTimer = setTimeout(() => {
      sliderSaveTimer = null;
      if (!currentSnapshot.activeSessionKey) {
        return;
      }
      controller.updateStateFromDebug((draft) => {
        mutator(draft);
        return draft;
      });
    }, 160);
  }

  /**
   * 打开渠道新增/编辑卡片。
   * @param {import('../core/schema.js').ApiProvider | null} provider
   */
  function openProviderEditor(provider) {
    dom.providerEditor.classList.remove('hm-hidden');
    if (provider) {
      dom.provId.value = provider.id;
      dom.provName.value = provider.name;
      dom.provBaseUrl.value = provider.baseUrl;
      dom.provApiKey.value = provider.apiKey;
      const hasHeaders = provider.extraHeaders && Object.keys(provider.extraHeaders).length > 0;
      dom.provHeaders.value = hasHeaders ? JSON.stringify(provider.extraHeaders, null, 2) : '';
    } else {
      dom.provId.value = '';
      dom.provName.value = '';
      dom.provBaseUrl.value = '';
      dom.provApiKey.value = '';
      dom.provHeaders.value = '';
    }
    dom.provName.focus();
  }

  /**
   * 收集 Tab 3 行为参数与 4 槽位表单并持久化到 IndexedDB。
   */
  async function persistSettingsFromForm() {
    const next = normalizeSettings(currentSnapshot.settings);
    next.behavior.enabled = Boolean(dom.masterEnabled.checked);
    next.behavior.showFloatingButton = Boolean(dom.showFloatingBtn.checked);
    next.behavior.maxPromptChars = Number(dom.behaviorMaxChars.value) || 2400;
    next.behavior.idleConsolidationMinutes = Number(dom.behaviorIdleMins.value) || 30;
    next.behavior.autoExtractOnMessage = Boolean(dom.behaviorAutoExtract.checked);
    next.behavior.autoConsolidateOnIdle = Boolean(dom.behaviorAutoConsolidate.checked);
    next.behavior.autoBootstrapFromWorldInfo = Boolean(dom.behaviorAutoBootstrap.checked);
    next.behavior.debugLogging = Boolean(dom.behaviorDebugLog.checked);

    next.defaultTextBackend = {
      providerId: dom.defaultTextProvider.value || '',
      model: (dom.defaultTextModel.value || '').trim(),
    };

    for (const slotName of SLOT_ORDER) {
      const slotDom = dom.slots[slotName];
      const timeoutSec = clamp(Number(slotDom.timeout.value), 1, 300, 15);
      next.routing[slotName].enabled = Boolean(slotDom.enabled.checked);
      next.routing[slotName].providerId = slotDom.provider.value || '';
      next.routing[slotName].model = (slotDom.model.value || '').trim();
      next.routing[slotName].timeoutMs = Math.round(timeoutSec * 1000);
      if (slotName === ROUTING_SLOTS.DEEP_CONSOLIDATOR && slotDom.reuse) {
        next.routing.deepConsolidator.reuseFastExtractor = Boolean(slotDom.reuse.checked);
      }
    }

    await controller.saveAndReloadSettings(next);
  }

  // ==================== 绑定全部交互事件 ====================

  // 顶部总开关、悬浮窗开关与一键打开/复位悬浮窗按钮
  dom.masterEnabled.addEventListener('change', () => {
    persistSettingsFromForm();
  });
  dom.showFloatingBtn.addEventListener('change', () => {
    persistSettingsFromForm();
  });
  if (dom.btnOpenFloat) {
    dom.btnOpenFloat.addEventListener('click', async () => {
      dom.showFloatingBtn.checked = true;
      await persistSettingsFromForm();
      mountFloatingProgressWidget(controller);
      if (typeof forceOpenAndResetFloatingDrawer === 'function') {
        await forceOpenAndResetFloatingDrawer();
      }
    });
  }

  // Tab 切换
  for (const btn of dom.tabBtns) {
    btn.addEventListener('click', () => {
      switchTab(/** @type {'sandbox' | 'memory' | 'api'} */ (btn.dataset.hmTab));
    });
  }

  // Tab 1：模拟时钟覆写
  dom.timeOverrideEnabled.addEventListener('change', async () => {
    const next = normalizeSettings(currentSnapshot.settings);
    next.behavior.enableTimeOverride = Boolean(dom.timeOverrideEnabled.checked);
    if (next.behavior.enableTimeOverride && next.behavior.simulatedTimeMs === null) {
      const hour = Number(dom.timeHourSelect.value) || 2;
      next.behavior.simulatedTimeMs = buildSimulatedTimestampForHour(hour);
    }
    await controller.saveAndReloadSettings(next);
  });

  /** @param {number} hour */
  const applySimulatedHour = async (hour) => {
    const next = normalizeSettings(currentSnapshot.settings);
    next.behavior.enableTimeOverride = true;
    next.behavior.simulatedTimeMs = buildSimulatedTimestampForHour(
      hour,
      next.behavior.simulatedTimeMs,
    );
    await controller.saveAndReloadSettings(next);
  };

  dom.btnTimeDay.addEventListener('click', () => applySimulatedHour(14));
  dom.btnTimeNight.addEventListener('click', () => applySimulatedHour(2));
  dom.timeHourSelect.addEventListener('change', () => {
    applySimulatedHour(Number(dom.timeHourSelect.value));
  });

  // Tab 1：情绪与亲密度覆写滑块
  dom.sliderValence.addEventListener('input', () => {
    const val = Number(dom.sliderValence.value);
    dom.valValence.textContent = fmt2(val);
    scheduleSliderPersist((draft) => {
      draft.mood.valence = val;
      draft.mood.lastUpdatedAt = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    });
  });

  dom.sliderArousal.addEventListener('input', () => {
    const val = Number(dom.sliderArousal.value);
    dom.valArousal.textContent = fmt2(val);
    scheduleSliderPersist((draft) => {
      draft.mood.arousal = val;
      draft.mood.lastUpdatedAt = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    });
  });

  dom.sliderVuln.addEventListener('input', () => {
    const val = Number(dom.sliderVuln.value);
    dom.valVuln.textContent = fmt2(val);
    scheduleSliderPersist((draft) => {
      draft.mood.vulnerability = val;
      draft.mood.lastUpdatedAt = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    });
  });

  dom.sliderAnger.addEventListener('input', () => {
    const val = Number(dom.sliderAnger.value);
    dom.valAnger.textContent = fmt2(val);
    scheduleSliderPersist((draft) => {
      draft.mood.anger = val;
      draft.mood.lastUpdatedAt = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    });
  });

  dom.sliderEnergy.addEventListener('input', () => {
    const val = Number(dom.sliderEnergy.value);
    dom.valEnergy.textContent = fmt2(val);
    scheduleSliderPersist((draft) => {
      draft.mood.energy = val;
      draft.mood.lastUpdatedAt = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    });
  });

  dom.sliderIntimacy.addEventListener('input', () => {
    const val = Number(dom.sliderIntimacy.value);
    dom.valIntimacy.textContent = fmt2(val);
    scheduleSliderPersist((draft) => {
      draft.relationship.intimacy = val;
      draft.relationship.stage = deriveRelationshipStage(val);
    });
  });

  // 一键模拟低落期被温暖鼓舞（便于测试深夜解锁闭环）
  dom.btnSimEncourage.addEventListener('click', () => {
    const effectiveDate = controller.getEffectiveDate(currentSnapshot.settings);
    mutateAndPersist((draft) => {
      if (draft.mood.valence > -0.3) {
        draft.mood.valence = -0.5;
      }
      draft.mood = updateMood(
        draft,
        {
          valenceDelta: 0.2,
          arousalDelta: 0.25,
          vulnerabilityDelta: 0.3,
          isEncouragedInLowMood: true,
        },
        { currentDate: effectiveDate },
      );
    });
  });

  // 一键从角色卡与绑定世界书重新读取设定并自动完善面板
  dom.btnBootstrapWorldInfo.addEventListener('click', async () => {
    dom.btnBootstrapWorldInfo.disabled = true;
    dom.statusBar.textContent = '正在读取角色卡与世界书设定并完善面板…';
    dom.statusBar.classList.remove('hm-status-error');
    try {
      const res = await controller.bootstrapCharacterFromWorldInfo({ force: true });
      dom.statusBar.textContent = res.message;
      dom.statusBar.classList.toggle('hm-status-error', !res.ok);
    } finally {
      dom.btnBootstrapWorldInfo.disabled = false;
    }
  });

  // Tab 1：双向 6 维正交人格与意图滑块
  const bindTraitSlider = (sliderEl, valEl, targetScope, axis) => {
    sliderEl.addEventListener('input', () => {
      const val = Number(sliderEl.value);
      valEl.textContent = fmt2(val);
      scheduleSliderPersist((draft) => {
        if (targetScope === 'self') {
          draft.self_model.traits[axis] = val;
        } else {
          draft.user_model.traits[axis] = val;
        }
      });
    });
  };

  bindTraitSlider(dom.selfWarmth, dom.selfWarmthVal, 'self', 'warmth');
  bindTraitSlider(dom.selfReactivity, dom.selfReactivityVal, 'self', 'reactivity');
  bindTraitSlider(dom.selfDominance, dom.selfDominanceVal, 'self', 'dominance');
  bindTraitSlider(dom.selfGuard, dom.selfGuardVal, 'self', 'guard');
  bindTraitSlider(dom.selfEmpathy, dom.selfEmpathyVal, 'self', 'empathy');
  bindTraitSlider(dom.selfExpressiveness, dom.selfExpressivenessVal, 'self', 'expressiveness');
  bindTraitSlider(dom.userWarmth, dom.userWarmthVal, 'user', 'warmth');
  bindTraitSlider(dom.userReactivity, dom.userReactivityVal, 'user', 'reactivity');
  bindTraitSlider(dom.userDominance, dom.userDominanceVal, 'user', 'dominance');
  bindTraitSlider(dom.userGuard, dom.userGuardVal, 'user', 'guard');
  bindTraitSlider(dom.userEmpathy, dom.userEmpathyVal, 'user', 'empathy');
  bindTraitSlider(dom.userExpressiveness, dom.userExpressivenessVal, 'user', 'expressiveness');

  // Tab 1：实时对话信号覆写滑块（便于在沙盒内复现对方谨慎/冷淡/摩擦/托举场景）
  const bindSignalSlider = (sliderEl, valEl, field) => {
    sliderEl.addEventListener('input', () => {
      const val = Number(sliderEl.value);
      valEl.textContent = fmt2(val);
      scheduleSliderPersist((draft) => {
        draft.lastSignals[field] = val;
      });
    });
  };
  bindSignalSlider(dom.sliderSigWarmth, dom.valSigWarmth, 'userWarmth');
  bindSignalSlider(dom.sliderSigCaution, dom.valSigCaution, 'userCaution');
  bindSignalSlider(dom.sliderSigFriction, dom.valSigFriction, 'friction');
  bindSignalSlider(dom.sliderSigSupply, dom.valSigSupply, 'emotionalSupply');

  dom.selfIntent.addEventListener('input', () => {
    const val = Number(dom.selfIntent.value);
    dom.selfIntentVal.textContent = fmt2(val);
    dom.selfIntentPreset.value = 'custom';
    scheduleSliderPersist((draft) => {
      draft.self_model.approachIntent = val;
    });
  });

  dom.selfIntentPreset.addEventListener('change', () => {
    if (dom.selfIntentPreset.value === 'custom') {
      return;
    }
    const val = clamp(Number(dom.selfIntentPreset.value), -1, 1, 0);
    dom.selfIntent.value = String(val);
    dom.selfIntentVal.textContent = fmt2(val);
    mutateAndPersist((draft) => {
      draft.self_model.approachIntent = val;
    });
  });

  dom.selfAwareness.addEventListener('change', () => {
    const text = dom.selfAwareness.value.trim();
    mutateAndPersist((draft) => {
      draft.self_model.selfAwareness = text;
    });
  });

  dom.mirrorPerceived.addEventListener('change', () => {
    const text = dom.mirrorPerceived.value.trim();
    mutateAndPersist((draft) => {
      draft.self_model.mirrorCognition.perceivedSelfByUser = text;
    });
  });

  dom.profileValues.addEventListener('change', () => {
    const values = dom.profileValues.value
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    mutateAndPersist((draft) => {
      draft.self_model.profile.coreValues = values;
    });
  });

  dom.profileSpeech.addEventListener('change', () => {
    const text = dom.profileSpeech.value.trim();
    mutateAndPersist((draft) => {
      draft.self_model.profile.speechStyle = text;
    });
  });

  const persistSleepSchedule = () => {
    const startHour = Math.round(clamp(Number(dom.profileSleepStart.value), 0, 23, 23));
    const endHour = Math.round(clamp(Number(dom.profileSleepEnd.value), 0, 23, 5));
    dom.profileSleepStart.value = String(startHour);
    dom.profileSleepEnd.value = String(endHour);
    mutateAndPersist((draft) => {
      draft.self_model.profile.sleepSchedule = {
        lateNightStartHour: startHour,
        lateNightEndHour: endHour,
      };
    });
  };
  dom.profileSleepStart.addEventListener('change', persistSleepSchedule);
  dom.profileSleepEnd.addEventListener('change', persistSleepSchedule);

  // Tab 2：5 组记忆手动新增与原地编辑覆盖
  dom.btnAddSelfFact.addEventListener('click', () => {
    const key = dom.selfFactKey.value.trim();
    const value = dom.selfFactValue.value.trim();
    if (!key || !value) {
      showMemoryFeedback('请填写自我设定的属性键和设定值', true);
      return;
    }
    const targetEditId = editingSelfFactId;
    editingSelfFactId = null;
    dom.selfFactKey.value = '';
    dom.selfFactValue.value = '';
    let updatedExisting = false;
    mutateAndPersist((draft) => {
      if (targetEditId) {
        const existing = draft.self_model.facts.find((f) => f.id === targetEditId);
        if (existing) {
          existing.key = key;
          existing.value = value;
          existing.updatedAt = Date.now();
          updatedExisting = true;
          return;
        }
      }
      draft.self_model.facts.push(createFact({ key, value, confidence: 0.95 }));
    });
    showMemoryFeedback(
      updatedExisting ? `已更新自我设定：${key} = ${value}` : `已添加自我设定：${key} = ${value}`,
    );
  });

  dom.btnAddUserFact.addEventListener('click', () => {
    const key = dom.userFactKey.value.trim();
    const value = dom.userFactValue.value.trim();
    if (!key || !value) {
      showMemoryFeedback('请填写用户事实的属性键和事实值', true);
      return;
    }
    const targetEditId = editingUserFactId;
    editingUserFactId = null;
    dom.userFactKey.value = '';
    dom.userFactValue.value = '';
    let updatedExisting = false;
    mutateAndPersist((draft) => {
      if (targetEditId) {
        const existing = draft.user_model.facts.find((f) => f.id === targetEditId);
        if (existing) {
          existing.key = key;
          existing.value = value;
          existing.updatedAt = Date.now();
          updatedExisting = true;
          return;
        }
      }
      draft.user_model.facts.push(createFact({ key, value, confidence: 0.9 }));
    });
    showMemoryFeedback(
      updatedExisting ? `已更新用户事实：${key} = ${value}` : `已添加用户事实：${key} = ${value}`,
    );
  });

  dom.btnAddEpisode.addEventListener('click', () => {
    const summary = dom.episodeSummary.value.trim();
    if (!summary) {
      showMemoryFeedback('请填写情景记忆摘要', true);
      return;
    }
    const keywords = dom.episodeKeywords.value
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const arousal = clamp(Number(dom.episodeArousal.value), 0, 1, 0.5);
    const nowMs = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    const targetEditId = editingEpisodeId;
    editingEpisodeId = null;

    dom.episodeSummary.value = '';
    dom.episodeKeywords.value = '';
    let updatedExisting = false;
    mutateAndPersist((draft) => {
      if (targetEditId) {
        const existing = draft.episodic_memories.find((m) => m.id === targetEditId);
        if (existing) {
          existing.summary = summary;
          existing.keywords = keywords;
          existing.emotionTag = { ...existing.emotionTag, arousal };
          existing.lastRecalledAt = nowMs;
          updatedExisting = true;
          return;
        }
      }
      draft.episodic_memories.push(
        createEpisodicMemory(
          {
            summary,
            keywords,
            emotionTag: { valence: draft.mood.valence, arousal },
            importance: 0.65,
            strength: 1.0,
            createdAt: nowMs,
            lastRecalledAt: nowMs,
          },
          { now: nowMs },
        ),
      );
    });
    showMemoryFeedback(updatedExisting ? '已更新情景记忆' : '已新增情景记忆');
  });

  dom.btnAddEdge.addEventListener('click', () => {
    const source = dom.edgeSource.value.trim();
    const relation = dom.edgeRelation.value.trim();
    const target = dom.edgeTarget.value.trim();
    if (!source || !relation || !target) {
      showMemoryFeedback('请完整填写图谱的头实体、关系与尾实体', true);
      return;
    }
    const nowMs = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    dom.edgeSource.value = '';
    dom.edgeRelation.value = '';
    dom.edgeTarget.value = '';
    mutateAndPersist((draft) => {
      const latestMemId =
        draft.episodic_memories.length > 0
          ? draft.episodic_memories[draft.episodic_memories.length - 1].id
          : null;
      upsertEdge(draft.graph_edges, {
        source,
        relation,
        target,
        memoryId: latestMemId,
        weight: 0.8,
        now: nowMs,
      });
    });
    showMemoryFeedback(`已添加图谱边：(${source}) —[${relation}]→ (${target})`);
  });

  dom.btnAddSuppressed.addEventListener('click', () => {
    const content = dom.suppressedContent.value.trim();
    if (!content) {
      showMemoryFeedback('请填写隐性/压抑记忆内容', true);
      return;
    }
    const minIntimacy = clamp(Number(dom.suppressedMinIntimacy.value), 0, 1, 0.65);
    const requiredLowInhibition = clamp(Number(dom.suppressedReqInhib.value), 0, 1, 0.35);
    const nowMs = controller.getEffectiveDate(currentSnapshot.settings).getTime();
    const targetEditId = editingSuppressedId;
    editingSuppressedId = null;

    dom.suppressedContent.value = '';
    let updatedExisting = false;
    mutateAndPersist((draft) => {
      if (targetEditId) {
        const existing = draft.suppressed_memories.find((s) => s.id === targetEditId);
        if (existing) {
          existing.content = content;
          existing.minIntimacy = minIntimacy;
          existing.requiredLowInhibition = requiredLowInhibition;
          updatedExisting = true;
          return;
        }
      }
      draft.suppressed_memories.push(
        createSuppressedMemory(
          {
            content,
            minIntimacy,
            requiredLowInhibition,
            status: SUPPRESSED_STATUSES.SUPPRESSED,
            createdAt: nowMs,
          },
          { now: nowMs },
        ),
      );
    });
    showMemoryFeedback(
      updatedExisting
        ? '已更新隐性记忆'
        : '已预设隐性记忆，可切回「沙盒调试」测试昼夜解锁反差',
    );
  });

  // Tab 2：底部维护按钮
  dom.btnSleepNow.addEventListener('click', async () => {
    dom.btnSleepNow.disabled = true;
    showMemoryFeedback('正在执行睡眠期深度巩固，请稍候…', false);
    try {
      const res = await controller.runManualSleepConsolidation();
      showMemoryFeedback(res.message, !res.ok);
    } finally {
      dom.btnSleepNow.disabled = false;
    }
  });

  dom.btnExportJson.addEventListener('click', async () => {
    const res = await controller.exportActiveSession();
    if (!res.ok || !res.json) {
      showMemoryFeedback(res.error || '导出失败', true);
      return;
    }
    const blob = new Blob([res.json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const safeName = (res.sessionKey || 'humanmind').replace(/[^a-zA-Z0-9_-]/g, '_');
    link.download = `humanmind_snapshot_${safeName}_${Date.now()}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showMemoryFeedback('已导出 JSON 快照文件');
  });

  dom.btnImportJson.addEventListener('click', () => {
    dom.importFileInput.value = '';
    dom.importFileInput.click();
  });

  dom.importFileInput.addEventListener('change', async () => {
    const file = dom.importFileInput.files && dom.importFileInput.files[0];
    if (!file) {
      return;
    }
    try {
      const text = await readFileAsText(file);
      const res = await controller.importActiveSession(text);
      if (res.ok) {
        showMemoryFeedback('JSON 快照导入成功，状态已刷新');
      } else {
        showMemoryFeedback(res.error || '导入失败', true);
      }
    } catch (err) {
      showMemoryFeedback(`读取文件失败：${err instanceof Error ? err.message : String(err)}`, true);
    }
  });

  // 整库全量备份导出与还原（全部角色会话 + 全局设置）
  dom.btnExportFull.addEventListener('click', async () => {
    const res = await controller.exportFullDatabaseBackup();
    if (!res.ok || !res.json) {
      showMemoryFeedback(res.error || '整库导出失败', true);
      return;
    }
    const blob = new Blob([res.json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `humanmind_full_backup_${Date.now()}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showMemoryFeedback('已导出整库全量备份（含全部角色记忆与 API 配置）');
  });

  dom.btnImportFull.addEventListener('click', () => {
    dom.importFullInput.value = '';
    dom.importFullInput.click();
  });

  dom.importFullInput.addEventListener('change', async () => {
    const file = dom.importFullInput.files && dom.importFullInput.files[0];
    if (!file) {
      return;
    }
    try {
      const text = await readFileAsText(file);
      const res = await controller.importFullDatabaseBackup(text);
      if (res.ok) {
        showMemoryFeedback(`整库导入成功：已还原 ${res.importedSessionCount ?? 0} 个角色会话与全局配置`);
      } else {
        showMemoryFeedback(res.error || '整库导入失败', true);
      }
    } catch (err) {
      showMemoryFeedback(`读取备份文件失败：${err instanceof Error ? err.message : String(err)}`, true);
    }
  });

  // 二次确认重置当前会话（移动端友好，不依赖原生 confirm 弹窗）
  dom.btnResetSession.addEventListener('click', async () => {
    if (!isResetConfirmPending) {
      isResetConfirmPending = true;
      dom.btnResetSession.textContent = '再次点击确认重置（5秒）';
      resetConfirmTimer = setTimeout(() => {
        isResetConfirmPending = false;
        dom.btnResetSession.textContent = '重置当前会话记忆';
      }, 5000);
      return;
    }

    if (resetConfirmTimer !== null) {
      clearTimeout(resetConfirmTimer);
      resetConfirmTimer = null;
    }
    isResetConfirmPending = false;
    dom.btnResetSession.textContent = '重置当前会话记忆';

    const res = await controller.resetActiveSession();
    if (res.ok) {
      showMemoryFeedback('已彻底重置当前会话的记忆与情绪状态');
    } else {
      showMemoryFeedback(res.error || '重置失败', true);
    }
  });

  // Tab 3：行为策略与全局默认后台文本 API 自动持久化
  for (const inputEl of [
    dom.behaviorMaxChars,
    dom.behaviorIdleMins,
    dom.behaviorAutoExtract,
    dom.behaviorAutoConsolidate,
    dom.behaviorAutoBootstrap,
    dom.behaviorDebugLog,
    dom.defaultTextModel,
  ]) {
    inputEl.addEventListener('change', () => persistSettingsFromForm());
  }

  /**
   * 展示主力 API 自动索引可用模型结果，并同步填充下拉框与 datalist 自动联想。
   * @param {boolean} [silent=false]
   */
  async function runFetchDefaultModels(silent = false) {
    const providerId = dom.defaultTextProvider.value || '';
    if (!providerId) {
      if (!silent) {
        dom.defaultTextModelsResult.textContent = '请先在上方选择一个主力渠道后再索引可用模型';
        dom.defaultTextModelsResult.className = 'hm-probe-result hm-probe-err';
      }
      return;
    }

    dom.btnFetchDefaultModels.disabled = true;
    if (!silent) {
      dom.defaultTextModelsResult.textContent = '正在向主力 API 请求 /models 自动索引可用模型列表…';
      dom.defaultTextModelsResult.className = 'hm-probe-result hm-probe-ok';
    }
    try {
      const res = await controller.fetchAvailableModels(providerId, currentSnapshot.settings);
      if (!res.ok || !Array.isArray(res.models) || res.models.length === 0) {
        if (!silent) {
          dom.defaultTextModelsResult.textContent = res.message || '未能索引到可用模型';
          dom.defaultTextModelsResult.className = 'hm-probe-result hm-probe-err';
        }
        return;
      }

      // 填充快速选择下拉框与输入框自动补全 datalist
      clearChildren(dom.defaultTextModelSelect);
      const placeholderOpt = document.createElement('option');
      placeholderOpt.value = '';
      placeholderOpt.textContent = `-- 共索引到 ${res.models.length} 个可用模型，点选填入 --`;
      dom.defaultTextModelSelect.appendChild(placeholderOpt);

      clearChildren(dom.defaultTextModelList);
      for (const modelName of res.models) {
        const opt = document.createElement('option');
        opt.value = modelName;
        opt.textContent = modelName;
        dom.defaultTextModelSelect.appendChild(opt);

        const dlOpt = document.createElement('option');
        dlOpt.value = modelName;
        dom.defaultTextModelList.appendChild(dlOpt);
      }

      const currentModel = (dom.defaultTextModel.value || '').trim();
      if (currentModel && res.models.includes(currentModel)) {
        dom.defaultTextModelSelect.value = currentModel;
      }

      dom.defaultTextModelsResult.textContent = res.message;
      dom.defaultTextModelsResult.className = 'hm-probe-result hm-probe-ok';
    } catch (err) {
      if (!silent) {
        dom.defaultTextModelsResult.textContent = `索引异常：${err instanceof Error ? err.message : String(err)}`;
        dom.defaultTextModelsResult.className = 'hm-probe-result hm-probe-err';
      }
    } finally {
      dom.btnFetchDefaultModels.disabled = false;
    }
  }

  dom.btnFetchDefaultModels.addEventListener('click', async () => {
    await persistSettingsFromForm();
    await runFetchDefaultModels(false);
  });

  dom.defaultTextModelSelect.addEventListener('change', async () => {
    const chosen = dom.defaultTextModelSelect.value.trim();
    if (!chosen) return;
    dom.defaultTextModel.value = chosen;
    await persistSettingsFromForm();
  });

  // 切换主力渠道时自动保存；若该渠道已填 URL 与 Key，顺带静默索引可用模型
  dom.defaultTextProvider.addEventListener('change', async () => {
    await persistSettingsFromForm();
    const provId = dom.defaultTextProvider.value || '';
    const prov = currentSnapshot.settings?.providers?.find((p) => p.id === provId);
    if (prov && prov.baseUrl && prov.apiKey) {
      runFetchDefaultModels(true);
    }
  });

  // Tab 3：一键配置硅基流动（专职向量/精排） & 一键配置通用主力 API（专职其他所有任务）
  dom.btnAddSiliconFlow.addEventListener('click', async () => {
    const { settings: next, provider } = applySiliconFlowVectorPreset(currentSnapshot.settings);
    await controller.saveAndReloadSettings(next);
    openProviderEditor(provider);
    dom.statusBar.textContent =
      '已将硅基流动自动绑定为向量（BAAI/bge-m3）与精排（BAAI/bge-reranker-v2-m3）专用渠道，请填入 API Key 后保存';
    dom.statusBar.classList.remove('hm-status-error');
  });

  dom.btnAddGeneralApi.addEventListener('click', async () => {
    const { settings: next, provider } = applyGeneralBackendPreset(currentSnapshot.settings);
    await controller.saveAndReloadSettings(next);
    openProviderEditor(provider);
    dom.statusBar.textContent =
      '已将「通用主力 API」设为全局默认后台文本 API（负责快速评估、记忆抽取、睡眠巩固与世界书建档），请填入 Base URL 与 API Key 后保存';
    dom.statusBar.classList.remove('hm-status-error');
  });

  dom.btnNewProvider.addEventListener('click', () => openProviderEditor(null));
  dom.btnCancelProvider.addEventListener('click', () => {
    dom.providerEditor.classList.add('hm-hidden');
  });

  dom.btnSaveProvider.addEventListener('click', async () => {
    const name = dom.provName.value.trim();
    const baseUrl = dom.provBaseUrl.value.trim();
    const apiKey = dom.provApiKey.value.trim();
    const headersRaw = dom.provHeaders.value.trim();

    if (!name || !baseUrl) {
      dom.statusBar.textContent = '请填写渠道名称与 Base URL';
      dom.statusBar.classList.add('hm-status-error');
      return;
    }

    let extraHeaders = {};
    if (headersRaw.length > 0) {
      try {
        const parsed = JSON.parse(headersRaw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('必须为 JSON 键值对象');
        }
        extraHeaders = parsed;
      } catch (err) {
        dom.statusBar.textContent = `附加请求头 JSON 格式错误：${err instanceof Error ? err.message : String(err)}`;
        dom.statusBar.classList.add('hm-status-error');
        return;
      }
    }

    const next = normalizeSettings(currentSnapshot.settings);
    const editId = dom.provId.value.trim();
    const existingIdx = editId
      ? next.providers.findIndex((p) => p.id === editId)
      : -1;

    const updatedProv = createProvider({
      id: existingIdx >= 0 ? editId : undefined,
      name,
      baseUrl,
      apiKey,
      extraHeaders,
    });

    if (existingIdx >= 0) {
      next.providers[existingIdx] = updatedProv;
    } else {
      next.providers.push(updatedProv);
    }

    dom.providerEditor.classList.add('hm-hidden');
    await controller.saveAndReloadSettings(next);

    // 若刚保存的渠道正是主力 API 且已填写 URL 与 Key，自动静默索引一次可用模型列表
    if (
      updatedProv.id === next.defaultTextBackend?.providerId &&
      updatedProv.baseUrl &&
      updatedProv.apiKey
    ) {
      runFetchDefaultModels(true);
    }
  });

  // Tab 3：4 槽位变更持久化 + 测试连通性按钮
  for (const slotName of SLOT_ORDER) {
    const slotDom = dom.slots[slotName];
    for (const fieldEl of [
      slotDom.enabled,
      slotDom.provider,
      slotDom.model,
      slotDom.timeout,
      slotDom.reuse,
    ]) {
      if (fieldEl) {
        fieldEl.addEventListener('change', () => persistSettingsFromForm());
      }
    }

    slotDom.testBtn.addEventListener('click', async () => {
      await persistSettingsFromForm();
      slotDom.testBtn.disabled = true;
      showSlotProbeResult(slotName, '正在发送最小探针请求测试连通性…', true);
      try {
        const probe = await controller.testApiSlot(slotName, currentSnapshot.settings);
        showSlotProbeResult(slotName, probe.message, probe.ok);
      } catch (err) {
        showSlotProbeResult(
          slotName,
          `测试异常：${err instanceof Error ? err.message : String(err)}`,
          false,
        );
      } finally {
        slotDom.testBtn.disabled = false;
      }
    });
  }

  // 订阅运行时状态推送并执行首次渲染
  controller.subscribeRuntime((snapshot) => {
    renderAll(snapshot);
  });
  renderAll(controller.getRuntimeSnapshot());

  // 挂载全局悬浮窗按钮与一角色一面板进度浮窗（独立挂在 body，随时查看每个角色进度）
  mountFloatingProgressWidget(controller);

  return true;
}

/**
 * 挂载全局悬浮窗按钮与「一角色一独立沙盒面板」浮窗。
 * 1. 直接挂载在 `document.body`（高 z-index），不依赖酒馆侧栏抽屉是否展开；
 * 2. 每次打开或切换角色自动同步当前活跃角色，支持在浮窗内切换查看任意已持久化角色的独立进度；
 * 3. 浮窗内角色内容与「沙盒调试」完全一致：动态情绪与防线仪表盘、时空覆写与实时滑块、
 *    双向 6 维人格/人设锚点/信号覆写/实时博弈立场、透视区（注入 Prompt/Token/召回/压抑门控/活跃事实），
 *    且所有滑块修改实时持久化到当前所选角色自己的独立 IndexedDB 会话。
 *
 * @param {HumanMindPanelController} controller
 */
export function mountFloatingProgressWidget(controller) {
  const floatHost = resolveFloatingHostElement();
  if (typeof document === 'undefined' || !floatHost || !controller) {
    return;
  }
  if (document.querySelector('.hm-float-root')) {
    return;
  }

  const floatRoot = el('div', 'hm-float-root');
  // 全部关键定位带 !important：彻底免疫旧 CSS 缓存以及酒馆任何自定义主题对 div/button 的全局覆写
  const applyFloatRootPos = (rightPx, bottomPx, visible = true) => {
    floatRoot.style.cssText =
      `position:fixed !important;right:${Math.round(rightPx)}px !important;bottom:${Math.round(bottomPx)}px !important;` +
      'top:auto !important;left:auto !important;width:auto !important;height:auto !important;' +
      'z-index:2147483640 !important;box-sizing:border-box !important;touch-action:none !important;' +
      'visibility:visible !important;opacity:1 !important;pointer-events:auto !important;transform:none !important;' +
      `display:${visible ? 'block' : 'none'} !important;`;
  };
  applyFloatRootPos(10, 96, true);

  // 使用 div[role=button] 替代原生 <button>，彻底规避酒馆全局 button 样式重置
  const fabBtn = el('div', 'hm-float-fab');
  fabBtn.setAttribute('role', 'button');
  fabBtn.setAttribute('tabindex', '0');
  fabBtn.setAttribute('aria-label', '打开 HumanMind 角色独立悬浮面板');
  fabBtn.style.cssText =
    'display:inline-flex !important;align-items:center !important;gap:6px !important;' +
    'min-height:40px !important;max-width:calc(100vw - 24px) !important;padding:7px 13px !important;' +
    'border-radius:999px !important;border:2px solid #818cf8 !important;' +
    'background:rgba(15,23,42,0.96) !important;color:#f8fafc !important;' +
    'font-size:12px !important;font-weight:700 !important;line-height:1.2 !important;cursor:pointer !important;' +
    'box-shadow:0 6px 20px rgba(0,0,0,0.6),0 0 12px rgba(129,140,248,0.45) !important;' +
    'user-select:none !important;white-space:nowrap !important;';

  const fabDot = el('span', 'hm-float-dot');
  fabDot.style.cssText =
    'width:9px !important;height:9px !important;border-radius:50% !important;background:#34d399 !important;flex-shrink:0 !important;display:inline-block !important;';
  const fabLabel = el('span', '', '🧠 HumanMind 角色面板');
  fabLabel.style.cssText = 'color:#f8fafc !important;font-size:12px !important;font-weight:700 !important;';
  fabBtn.appendChild(fabDot);
  fabBtn.appendChild(fabLabel);

  const drawer = el('div', 'hm-float-drawer hm-hidden');
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-label', 'HumanMind 角色独立沙盒面板');
  const setDrawerVisible = (open) => {
    drawer.classList.toggle('hm-hidden', !open);
    drawer.style.cssText =
      'position:fixed !important;right:10px !important;bottom:146px !important;top:auto !important;left:auto !important;' +
      'width:min(380px,calc(100vw - 20px)) !important;max-height:min(72vh,600px) !important;' +
      'overflow-y:auto !important;overflow-x:hidden !important;padding:12px !important;border-radius:12px !important;' +
      'border:1px solid rgba(129,140,248,0.55) !important;background:rgba(15,23,42,0.98) !important;color:#e5e7eb !important;' +
      'box-shadow:0 14px 36px rgba(0,0,0,0.72) !important;flex-direction:column !important;gap:10px !important;' +
      'z-index:2147483641 !important;box-sizing:border-box !important;' +
      `display:${open ? 'flex' : 'none'} !important;`;
  };
  setDrawerVisible(false);

  // 恢复上次拖拽位置（严格限制在当前可视视口内，防止滑出屏幕）
  let currentRight = 10;
  let currentBottom = 96;
  try {
    const savedPosRaw = typeof localStorage !== 'undefined' ? localStorage.getItem('hm_float_pos_v1') : null;
    if (savedPosRaw && typeof window !== 'undefined' && window.innerWidth > 120 && window.innerHeight > 160) {
      const pos = JSON.parse(savedPosRaw);
      if (pos && Number.isFinite(pos.right) && Number.isFinite(pos.bottom)) {
        currentRight = clamp(pos.right, 6, Math.max(6, window.innerWidth - 140), 10);
        currentBottom = clamp(pos.bottom, 64, Math.max(64, window.innerHeight - 80), 96);
        applyFloatRootPos(currentRight, currentBottom, true);
      }
    }
  } catch {
    // 忽略 localStorage 读取限制
  }

  // 顶部标题栏
  const header = el('div', 'hm-float-header');
  const titleWrap = el('div', 'hm-title-wrap');
  titleWrap.appendChild(el('span', 'hm-float-title', 'HumanMind 角色独立面板'));
  const floatStageBadge = el('span', 'hm-badge hm-badge-accent', '陌生期');
  titleWrap.appendChild(floatStageBadge);
  header.appendChild(titleWrap);

  const closeBtn = el('button', 'hm-float-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭悬浮窗');
  header.appendChild(closeBtn);
  drawer.appendChild(header);

  // 角色切换栏（一角色一面板）
  const selectorCard = el('div', 'hm-card');
  const selectorWrap = el('div', 'hm-field');
  selectorWrap.appendChild(el('label', 'hm-muted', '当前查看角色（每个角色/会话独立面板，互不串联）'));
  const sessionSelect = /** @type {HTMLSelectElement} */ (el('select', 'hm-select'));
  selectorWrap.appendChild(sessionSelect);
  selectorCard.appendChild(selectorWrap);

  const topActionRow = el('div', 'hm-btn-row');
  const btnBackCurrent = el('button', 'hm-btn hm-btn-secondary hm-btn-sm', '切回当前角色');
  btnBackCurrent.type = 'button';
  const btnSyncWorld = el('button', 'hm-btn hm-btn-accent hm-btn-sm', '读取世界书完善');
  btnSyncWorld.type = 'button';
  const btnRefreshFloat = el('button', 'hm-btn hm-btn-secondary hm-btn-sm', '刷新状态');
  btnRefreshFloat.type = 'button';
  topActionRow.appendChild(btnBackCurrent);
  topActionRow.appendChild(btnSyncWorld);
  topActionRow.appendChild(btnRefreshFloat);
  selectorCard.appendChild(topActionRow);

  const floatStatus = el('div', 'hm-status-bar', 'HumanMind 悬浮面板已就绪');
  selectorCard.appendChild(floatStatus);
  drawer.appendChild(selectorCard);

  // ==================== 卡片 1：动态情绪与心理防线（与沙盒调试一致） ====================
  const dashCard = el('div', 'hm-card');
  const dashHead = el('div', 'hm-card-header');
  dashHead.appendChild(el('span', 'hm-card-title', '动态情绪与心理防线'));
  const dashSessionTag = el('span', 'hm-muted hm-mono', '');
  dashHead.appendChild(dashSessionTag);
  dashCard.appendChild(dashHead);

  const inhibCard = el('div', 'hm-inhibition-highlight');
  const inhibRow = el('div', 'hm-inhibition-row');
  inhibRow.appendChild(el('span', 'hm-inhibition-label', '当前抑制阈值 (Inhibition Threshold)'));
  const inhibValEl = el('strong', 'hm-inhibition-value', '0.70');
  inhibRow.appendChild(inhibValEl);
  const inhibMeter = el('div', 'hm-meter hm-meter-lg');
  const inhibBar = el('div', 'hm-meter-fill hm-fill-inhibition');
  inhibMeter.appendChild(inhibBar);
  const inhibBreakdown = el('div', 'hm-breakdown-text', '');
  inhibCard.appendChild(inhibRow);
  inhibCard.appendChild(inhibMeter);
  inhibCard.appendChild(inhibBreakdown);
  dashCard.appendChild(inhibCard);

  const gaugesWrap = el('div', 'hm-gauges');
  /** @param {string} label @param {string} fillCls */
  const createLiveGauge = (label, fillCls) => {
    const item = el('div', 'hm-gauge-item');
    const head = el('div', 'hm-gauge-head');
    head.appendChild(el('span', '', label));
    const valNode = el('span', 'hm-mono', '0.00');
    head.appendChild(valNode);
    const meter = el('div', 'hm-meter');
    const bar = el('div', `hm-meter-fill ${fillCls}`);
    meter.appendChild(bar);
    item.appendChild(head);
    item.appendChild(meter);
    return { item, valNode, bar };
  };

  const fGaugeValence = createLiveGauge('愉悦度 Valence（低落 ~ 愉悦）', 'hm-fill-valence');
  const fGaugeArousal = createLiveGauge('唤醒度 Arousal（平静 ~ 上头）', 'hm-fill-arousal');
  const fGaugeVuln = createLiveGauge('脆弱度 Vulnerability（坚硬 ~ 心软）', 'hm-fill-vuln');
  const fGaugeAnger = createLiveGauge('怒气/烦躁 Anger（平和 ~ 破防发火）', 'hm-fill-anger');
  const fGaugeEnergy = createLiveGauge('精力 Energy（疲惫 ~ 充沛）', 'hm-fill-energy');
  const fGaugeIntimacy = createLiveGauge('亲密度 Intimacy', 'hm-fill-intimacy');
  const fGaugeSigWarmth = createLiveGauge('对方热情', 'hm-fill-valence');
  const fGaugeSigCaution = createLiveGauge('对方谨慎', 'hm-fill-arousal');

  gaugesWrap.appendChild(fGaugeValence.item);
  gaugesWrap.appendChild(fGaugeArousal.item);
  gaugesWrap.appendChild(fGaugeVuln.item);
  gaugesWrap.appendChild(fGaugeAnger.item);
  gaugesWrap.appendChild(fGaugeEnergy.item);
  gaugesWrap.appendChild(fGaugeIntimacy.item);
  const sigGaugeGrid = el('div', 'hm-grid-2');
  sigGaugeGrid.appendChild(fGaugeSigWarmth.item);
  sigGaugeGrid.appendChild(fGaugeSigCaution.item);
  gaugesWrap.appendChild(sigGaugeGrid);
  dashCard.appendChild(gaugesWrap);
  drawer.appendChild(dashCard);

  // ==================== 卡片 2：时空覆写与实时情绪沙盒 ====================
  const sandboxCard = el('div', 'hm-card');
  const sandboxHead = el('div', 'hm-card-header');
  sandboxHead.appendChild(el('span', 'hm-card-title', '时空覆写与实时情绪沙盒'));
  const fTimeLabel = el('span', 'hm-muted hm-mono', '真实时钟');
  sandboxHead.appendChild(fTimeLabel);
  sandboxCard.appendChild(sandboxHead);

  const timeControls = el('div', 'hm-time-controls');
  const timeToggleLabel = el('label', 'hm-switch-label');
  const fTimeOverride = /** @type {HTMLInputElement} */ (el('input', 'hm-checkbox'));
  fTimeOverride.type = 'checkbox';
  timeToggleLabel.appendChild(fTimeOverride);
  timeToggleLabel.appendChild(el('span', '', '启用模拟时间覆写'));
  timeControls.appendChild(timeToggleLabel);

  const timeBtnRow = el('div', 'hm-btn-row');
  const fBtnDay = el('button', 'hm-btn hm-btn-secondary', '白天 14:00');
  fBtnDay.type = 'button';
  const fBtnNight = el('button', 'hm-btn hm-btn-secondary', '深夜 02:00');
  fBtnNight.type = 'button';
  const fHourSelect = /** @type {HTMLSelectElement} */ (el('select', 'hm-select hm-select-compact'));
  for (let h = 0; h < 24; h += 1) {
    const opt = document.createElement('option');
    opt.value = String(h);
    opt.textContent = `${String(h).padStart(2, '0')}:00`;
    fHourSelect.appendChild(opt);
  }
  timeBtnRow.appendChild(fBtnDay);
  timeBtnRow.appendChild(fBtnNight);
  timeBtnRow.appendChild(fHourSelect);
  timeControls.appendChild(timeBtnRow);
  sandboxCard.appendChild(timeControls);

  /**
   * 创建沙盒滑块行。
   * @param {string} label
   * @param {number} min
   * @param {number} max
   * @param {number} step
   */
  const createRangeRow = (label, min, max, step) => {
    const row = el('div', 'hm-slider-row');
    const head = el('div', 'hm-slider-head');
    head.appendChild(el('label', '', label));
    const valEl = el('span', 'hm-mono', '0.00');
    head.appendChild(valEl);
    const input = /** @type {HTMLInputElement} */ (el('input', 'hm-range'));
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    row.appendChild(head);
    row.appendChild(input);
    return { row, input, valEl };
  };

  const moodSlidersGroup = el('div', 'hm-slider-group');
  const fSlValence = createRangeRow('愉悦度 Valence', -1, 1, 0.05);
  const fSlArousal = createRangeRow('唤醒度 Arousal', 0, 1, 0.05);
  const fSlVuln = createRangeRow('脆弱度 Vulnerability', 0, 1, 0.05);
  const fSlAnger = createRangeRow('怒气值 Anger', 0, 1, 0.05);
  const fSlEnergy = createRangeRow('精力 Energy', 0, 1, 0.05);
  const fSlIntimacy = createRangeRow('亲密度 Intimacy', 0, 1, 0.02);
  for (const s of [fSlValence, fSlArousal, fSlVuln, fSlAnger, fSlEnergy, fSlIntimacy]) {
    moodSlidersGroup.appendChild(s.row);
  }
  sandboxCard.appendChild(moodSlidersGroup);

  const fBtnEncourage = el('button', 'hm-btn hm-btn-accent hm-btn-full', '模拟「低落期被温暖鼓舞」情绪冲击');
  fBtnEncourage.type = 'button';
  sandboxCard.appendChild(fBtnEncourage);
  drawer.appendChild(sandboxCard);

  // ==================== 折叠区 3：双向 6 维人格、人设锚点与实时博弈姿态 ====================
  const personaDetails = el('details', 'hm-details');
  personaDetails.appendChild(el('summary', 'hm-details-summary', '双向 6 维人格、人设锚点与连续博弈姿态'));
  const personaBody = el('div', 'hm-details-body');

  const selfBlock = el('div', 'hm-subblock');
  selfBlock.appendChild(el('div', 'hm-subtitle', '角色自我模型（self_model）'));
  const fSelfSliders = {
    warmth: createRangeRow('温暖度 warmth（0 高冷慢热 ~ 1 热情外露）', 0, 1, 0.05),
    reactivity: createRangeRow('易怒/敏感 reactivity（0 钝感平稳 ~ 1 暴躁敏感）', 0, 1, 0.05),
    dominance: createRangeRow('主导性 dominance（0 顺从退让 ~ 1 强势主导）', 0, 1, 0.05),
    guard: createRangeRow('防备心 guard（0 低设防 ~ 1 高防备克制）', 0, 1, 0.05),
    empathy: createRangeRow('共情/心软度 empathy（0 冷硬 ~ 1 易心软消气快）', 0, 1, 0.05),
    expressiveness: createRangeRow('外露度 expressiveness（0 口是心非 ~ 1 直球坦诚）', 0, 1, 0.05),
  };
  for (const s of Object.values(fSelfSliders)) {
    selfBlock.appendChild(s.row);
  }
  const fSlIntent = createRangeRow('亲近意图 approachIntent（-1 疏远 ~ +1 主动亲近）', -1, 1, 0.05);
  selfBlock.appendChild(fSlIntent.row);

  /** @param {string} label @param {string} placeholder */
  const createTextField = (label, placeholder) => {
    const wrap = el('div', 'hm-field');
    wrap.appendChild(el('label', '', label));
    const input = /** @type {HTMLInputElement} */ (el('input', 'hm-input'));
    input.type = 'text';
    input.placeholder = placeholder;
    wrap.appendChild(input);
    return { wrap, input };
  };

  const fAwareness = createTextField('一阶自我认知（selfAwareness）', '知道自己有时嘴硬或防备心重');
  const fMirror = createTextField('二阶镜像自我认知（我认为对方眼中的我）', '对方大概觉得我表面冷静');
  const fValues = createTextField('静态核心价值观（逗号分隔）', '重承诺, 尊重边界');
  const fSpeech = createTextField('语言风格底色（speechStyle）', '简短克制，偶尔吐槽');
  selfBlock.appendChild(fAwareness.wrap);
  selfBlock.appendChild(fMirror.wrap);
  selfBlock.appendChild(fValues.wrap);
  selfBlock.appendChild(fSpeech.wrap);

  const sleepGrid = el('div', 'hm-grid-2');
  const sleepStartWrap = el('div', 'hm-field');
  sleepStartWrap.appendChild(el('label', '', '深夜窗口起始小时'));
  const fSleepStart = /** @type {HTMLInputElement} */ (el('input', 'hm-input'));
  fSleepStart.type = 'number';
  fSleepStart.min = '0';
  fSleepStart.max = '23';
  sleepStartWrap.appendChild(fSleepStart);

  const sleepEndWrap = el('div', 'hm-field');
  sleepEndWrap.appendChild(el('label', '', '深夜窗口结束小时'));
  const fSleepEnd = /** @type {HTMLInputElement} */ (el('input', 'hm-input'));
  fSleepEnd.type = 'number';
  fSleepEnd.min = '0';
  fSleepEnd.max = '23';
  sleepEndWrap.appendChild(fSleepEnd);

  sleepGrid.appendChild(sleepStartWrap);
  sleepGrid.appendChild(sleepEndWrap);
  selfBlock.appendChild(sleepGrid);
  personaBody.appendChild(selfBlock);

  const userBlock = el('div', 'hm-subblock');
  userBlock.appendChild(el('div', 'hm-subtitle', '对方画像（user_model）与当轮姿态信号覆写'));
  const fUserSliders = {
    warmth: createRangeRow('对方温暖度 warmth', 0, 1, 0.05),
    reactivity: createRangeRow('对方易怒/敏感度 reactivity', 0, 1, 0.05),
    dominance: createRangeRow('对方主导性 dominance', 0, 1, 0.05),
    guard: createRangeRow('对方防备度 guard', 0, 1, 0.05),
    empathy: createRangeRow('对方共情度 empathy', 0, 1, 0.05),
    expressiveness: createRangeRow('对方外露度 expressiveness', 0, 1, 0.05),
  };
  for (const s of Object.values(fUserSliders)) {
    userBlock.appendChild(s.row);
  }
  const fSigSliders = {
    userWarmth: createRangeRow('信号·对方热情 userWarmth', 0, 1, 0.05),
    userCaution: createRangeRow('信号·对方谨慎 userCaution', 0, 1, 0.05),
    friction: createRangeRow('信号·对话摩擦 friction', 0, 1, 0.05),
    emotionalSupply: createRangeRow('信号·情绪供给 emotionalSupply', -1, 1, 0.05),
  };
  for (const s of Object.values(fSigSliders)) {
    userBlock.appendChild(s.row);
  }
  personaBody.appendChild(userBlock);

  const stanceBlock = el('div', 'hm-subblock');
  stanceBlock.appendChild(el('div', 'hm-subtitle', '实时博弈立场预览（interactionStance）'));
  const fStanceBars = el('div', 'hm-stance-bars');
  const fStanceGuidance = el('div', 'hm-guidance-box');
  stanceBlock.appendChild(fStanceBars);
  stanceBlock.appendChild(fStanceGuidance);
  personaBody.appendChild(stanceBlock);

  personaDetails.appendChild(personaBody);
  drawer.appendChild(personaDetails);

  // ==================== 折叠区 4：透视区（注入 Prompt / 召回 / 压抑门控 / 活跃设定） ====================
  const inspectDetails = el('details', 'hm-details');
  inspectDetails.appendChild(el('summary', 'hm-details-summary', '透视区：注入提示词 / 记忆召回 / 压抑门控 / 活跃设定'));
  const inspectBody = el('div', 'hm-details-body');

  const promptBlock = el('div', 'hm-subblock');
  const promptHead = el('div', 'hm-card-header');
  promptHead.appendChild(el('span', 'hm-subtitle', '上一轮实际注入的隐式 Prompt'));
  const fPromptMeta = el('span', 'hm-muted hm-mono', '尚未触发生成');
  promptHead.appendChild(fPromptMeta);
  const fPromptText = el('pre', 'hm-code-box', '（发送消息后在此查看该角色本轮实际注入的隐式心理与记忆块）');
  promptBlock.appendChild(promptHead);
  promptBlock.appendChild(fPromptText);
  inspectBody.appendChild(promptBlock);

  const retrievalBlock = el('div', 'hm-subblock');
  retrievalBlock.appendChild(el('div', 'hm-subtitle', '本次召回的清晰 / 模糊记忆与图谱联想路径'));
  const fRetrievalBox = el('div', 'hm-list-box hm-muted', '暂无检索轨迹');
  retrievalBlock.appendChild(fRetrievalBox);
  inspectBody.appendChild(retrievalBlock);

  const suppressedBlock = el('div', 'hm-subblock');
  suppressedBlock.appendChild(el('div', 'hm-subtitle', '隐性压抑记忆门控状态（已解锁 vs 锁闭）'));
  const fSuppressedBox = el('div', 'hm-list-box hm-muted', '暂无隐性记忆');
  suppressedBlock.appendChild(fSuppressedBox);
  inspectBody.appendChild(suppressedBlock);

  const factsBlock = el('div', 'hm-subblock');
  factsBlock.appendChild(el('div', 'hm-subtitle', '该角色防打脸设定与对方事实速览'));
  const fFactsBox = el('div', 'hm-list-box hm-muted', '暂无活跃设定');
  factsBlock.appendChild(fFactsBox);
  inspectBody.appendChild(factsBlock);

  inspectDetails.appendChild(inspectBody);
  drawer.appendChild(inspectDetails);

  // 底部快捷跳转完整扩展面板
  const bottomBtn = el('button', 'hm-btn hm-btn-secondary hm-btn-full', '定位到侧栏完整设置 / 记忆库 / API 路由');
  bottomBtn.type = 'button';
  drawer.appendChild(bottomBtn);

  floatRoot.appendChild(drawer);
  floatRoot.appendChild(fabBtn);
  floatHost.appendChild(floatRoot);

  // 同时在酒馆左下角魔法棒扩展菜单（#extensionsMenu）注入快捷入口（支持延迟渲染幂等挂载）
  const ensureWandMenuItem = () => {
    const extMenu = document.querySelector('#extensionsMenu');
    if (extMenu && !extMenu.querySelector('.hm-wand-menu-item')) {
      const wandItem = el('div', 'list-group-item flex-container flexGap5 hm-wand-menu-item');
      wandItem.style.cursor = 'pointer';
      wandItem.appendChild(el('span', '', '🧠'));
      wandItem.appendChild(el('span', '', 'HumanMind 角色独立面板'));
      wandItem.addEventListener('click', () => {
        if (typeof forceOpenAndResetFloatingDrawer === 'function') {
          forceOpenAndResetFloatingDrawer();
        }
      });
      extMenu.appendChild(wandItem);
    }
  };
  ensureWandMenuItem();

  // ==================== 悬浮窗独立状态管理（一角色一面板） ====================
  let isOpen = false;
  /** @type {string | null} */
  let inspectedSessionKey = null;
  let floatDraftState = createDefaultState();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let floatSliderTimer = null;

  /**
   * 仅更新仪表盘、博弈立场与压抑门控预览（0ms 响应滑块拖动）。
   * @param {import('../core/schema.js').HumanMindState} state
   * @param {import('../core/schema.js').HumanMindSettings} settings
   */
  const renderFloatLiveMetrics = (state, settings) => {
    const effectiveDate = controller.getEffectiveDate(settings);
    const inhibReport = calculateInhibitionThreshold(state, effectiveDate);
    const evalReport = evaluateSuppressedMemories(state, effectiveDate);
    const stance = computeInteractionStance(state, state.lastSignals, evalReport);

    const stageText = STAGE_LABELS[state.relationship.stage] || state.relationship.stage;
    floatStageBadge.textContent = `${stageText} (${fmt2(state.relationship.intimacy)})`;
    dashSessionTag.textContent = inspectedSessionKey || '预览模式';

    inhibValEl.textContent = fmt2(inhibReport.inhibitionThreshold);
    inhibBar.style.width = `${Math.round(inhibReport.inhibitionThreshold * 100)}%`;
    inhibCard.classList.toggle('hm-inhibition-low', inhibReport.inhibitionThreshold <= 0.35);

    const bd = inhibReport.breakdown;
    const periodLabel = bd.isLateNight ? '深夜低防线' : '白天全额防线';
    inhibBreakdown.textContent =
      `基础 ${fmt2(bd.baseDefense)} ｜ 昼夜 -${fmt2(bd.circadianDiscount)}（${String(bd.hour).padStart(2, '0')}:00 ${periodLabel} · 窗口 ${bd.sleepWindow}） ｜ 脆弱 -${fmt2(bd.vulnerabilityDiscount)} ｜ 唤醒 -${fmt2(bd.arousalDiscount)} ｜ 怒气 -${fmt2(bd.angerDiscount)} ｜ 疲惫 -${fmt2(bd.energyDiscount)}`;

    fGaugeValence.valNode.textContent = fmt2(state.mood.valence);
    fGaugeValence.bar.style.width = `${clamp(Math.round(((state.mood.valence + 1) / 2) * 100), 0, 100, 50)}%`;
    fGaugeArousal.valNode.textContent = fmt2(state.mood.arousal);
    fGaugeArousal.bar.style.width = `${Math.round(state.mood.arousal * 100)}%`;
    fGaugeVuln.valNode.textContent = fmt2(state.mood.vulnerability);
    fGaugeVuln.bar.style.width = `${Math.round(state.mood.vulnerability * 100)}%`;
    fGaugeAnger.valNode.textContent = fmt2(state.mood.anger);
    fGaugeAnger.bar.style.width = `${Math.round(state.mood.anger * 100)}%`;
    fGaugeEnergy.valNode.textContent = fmt2(state.mood.energy);
    fGaugeEnergy.bar.style.width = `${Math.round(state.mood.energy * 100)}%`;
    fGaugeIntimacy.valNode.textContent = fmt2(state.relationship.intimacy);
    fGaugeIntimacy.bar.style.width = `${Math.round(state.relationship.intimacy * 100)}%`;
    fGaugeSigWarmth.valNode.textContent = fmt2(state.lastSignals.userWarmth);
    fGaugeSigWarmth.bar.style.width = `${Math.round(state.lastSignals.userWarmth * 100)}%`;
    fGaugeSigCaution.valNode.textContent = fmt2(state.lastSignals.userCaution);
    fGaugeSigCaution.bar.style.width = `${Math.round(state.lastSignals.userCaution * 100)}%`;

    const hh = String(effectiveDate.getHours()).padStart(2, '0');
    const mm = String(effectiveDate.getMinutes()).padStart(2, '0');
    fTimeLabel.textContent = settings.behavior.enableTimeOverride
      ? `模拟时钟 ${hh}:${mm}`
      : `真实时钟 ${hh}:${mm}`;
    fTimeOverride.checked = settings.behavior.enableTimeOverride === true;
    fHourSelect.value = String(effectiveDate.getHours());

    // 博弈立场预览
    clearChildren(fStanceBars);
    for (const item of STANCE_LABELS) {
      const value = clamp(stance.stanceVector[item.key], 0, 1, 0);
      const g = createLiveGauge(item.label, 'hm-fill-stance');
      g.valNode.textContent = fmt2(value);
      g.bar.style.width = `${Math.round(value * 100)}%`;
      fStanceBars.appendChild(g.item);
    }
    clearChildren(fStanceGuidance);
    if (stance.guidanceLines.length === 0) {
      fStanceGuidance.appendChild(el('div', 'hm-muted', '当前双方状态较均衡，无特殊博弈偏置引导。'));
    } else {
      for (const line of stance.guidanceLines) {
        fStanceGuidance.appendChild(el('div', 'hm-guidance-line', line));
      }
    }

    // 隐性压抑记忆门控
    clearChildren(fSuppressedBox);
    if (
      evalReport.unlocked.length === 0 &&
      evalReport.stillLocked.length === 0 &&
      evalReport.aftermathHints.length === 0
    ) {
      fSuppressedBox.appendChild(el('div', 'hm-muted', '当前角色暂无隐性压抑记忆'));
    } else {
      for (const item of evalReport.unlocked) {
        const row = el('div', 'hm-item-row');
        const main = el('div', 'hm-item-main');
        main.appendChild(el('span', 'hm-badge hm-badge-ok', '已解锁 · 允许流露'));
        main.appendChild(el('div', '', item.content));
        row.appendChild(main);
        fSuppressedBox.appendChild(row);
      }
      for (const item of evalReport.stillLocked) {
        const row = el('div', 'hm-item-row hm-item-outdated');
        const main = el('div', 'hm-item-main');
        main.appendChild(el('span', 'hm-badge hm-badge-warn', '锁闭中 · 绝不注入主模型'));
        main.appendChild(el('div', '', item.content));
        main.appendChild(
          el(
            'div',
            'hm-muted',
            `需亲密 >= ${fmt2(item.minIntimacy)} 且抑制 <= ${fmt2(item.requiredLowInhibition)}`,
          ),
        );
        row.appendChild(main);
        fSuppressedBox.appendChild(row);
      }
      for (const hint of evalReport.aftermathHints) {
        fSuppressedBox.appendChild(el('div', 'hm-guidance-line', `【次日余波】${hint}`));
      }
    }

    // 活跃防打脸设定与对方事实速览
    clearChildren(fFactsBox);
    const activeSelf = state.self_model.facts.filter((f) => f.status === FACT_STATUSES.ACTIVE);
    const activeUser = state.user_model.facts.filter((f) => f.status === FACT_STATUSES.ACTIVE);
    if (activeSelf.length === 0 && activeUser.length === 0) {
      fFactsBox.appendChild(el('div', 'hm-muted', '暂无活跃设定（可点击上方「读取世界书完善」自动提取）'));
    } else {
      for (const f of activeSelf.slice(-8)) {
        fFactsBox.appendChild(el('div', '', `[角色设定] ${f.key}：${f.value}`));
      }
      for (const f of activeUser.slice(-6)) {
        fFactsBox.appendChild(el('div', 'hm-muted', `[对方事实] ${f.key}：${f.value}`));
      }
    }
  };

  /**
   * 同步状态值到浮窗内所有滑块和输入框。
   * @param {import('../core/schema.js').HumanMindState} state
   */
  const syncFloatControls = (state) => {
    fSlValence.input.value = String(state.mood.valence);
    fSlValence.valEl.textContent = fmt2(state.mood.valence);
    fSlArousal.input.value = String(state.mood.arousal);
    fSlArousal.valEl.textContent = fmt2(state.mood.arousal);
    fSlVuln.input.value = String(state.mood.vulnerability);
    fSlVuln.valEl.textContent = fmt2(state.mood.vulnerability);
    fSlAnger.input.value = String(state.mood.anger);
    fSlAnger.valEl.textContent = fmt2(state.mood.anger);
    fSlEnergy.input.value = String(state.mood.energy);
    fSlEnergy.valEl.textContent = fmt2(state.mood.energy);
    fSlIntimacy.input.value = String(state.relationship.intimacy);
    fSlIntimacy.valEl.textContent = fmt2(state.relationship.intimacy);

    for (const [axis, ctrl] of Object.entries(fSelfSliders)) {
      ctrl.input.value = String(state.self_model.traits[axis]);
      ctrl.valEl.textContent = fmt2(state.self_model.traits[axis]);
    }
    fSlIntent.input.value = String(state.self_model.approachIntent);
    fSlIntent.valEl.textContent = fmt2(state.self_model.approachIntent);

    if (document.activeElement !== fAwareness.input) {
      fAwareness.input.value = state.self_model.selfAwareness || '';
    }
    if (document.activeElement !== fMirror.input) {
      fMirror.input.value = state.self_model.mirrorCognition?.perceivedSelfByUser || '';
    }
    if (document.activeElement !== fValues.input) {
      fValues.input.value = (state.self_model.profile?.coreValues || []).join(', ');
    }
    if (document.activeElement !== fSpeech.input) {
      fSpeech.input.value = state.self_model.profile?.speechStyle || '';
    }
    if (document.activeElement !== fSleepStart) {
      fSleepStart.value = String(state.self_model.profile?.sleepSchedule?.lateNightStartHour ?? 23);
    }
    if (document.activeElement !== fSleepEnd) {
      fSleepEnd.value = String(state.self_model.profile?.sleepSchedule?.lateNightEndHour ?? 5);
    }

    for (const [axis, ctrl] of Object.entries(fUserSliders)) {
      ctrl.input.value = String(state.user_model.traits[axis]);
      ctrl.valEl.textContent = fmt2(state.user_model.traits[axis]);
    }
    for (const [key, ctrl] of Object.entries(fSigSliders)) {
      ctrl.input.value = String(state.lastSignals[key]);
      ctrl.valEl.textContent = fmt2(state.lastSignals[key]);
    }
  };

  /**
   * 持久化悬浮窗对当前查看角色的修改（严格写入该角色自己的 sessionKey）。
   * @param {(draft: import('../core/schema.js').HumanMindState) => void} mutator
   * @param {boolean} [debounce=false]
   */
  const persistFloatMutation = (mutator, debounce = false) => {
    const snap = controller.getRuntimeSnapshot();
    const settings = normalizeSettings(snap.settings);
    mutator(floatDraftState);
    renderFloatLiveMetrics(floatDraftState, settings);

    const targetKey = inspectedSessionKey;
    if (!targetKey) {
      floatStatus.textContent = '当前未打开角色聊天：仅本地沙盒预览';
      return;
    }

    const runSave = () => {
      controller.updateStateFromDebug((draft) => {
        mutator(draft);
        return draft;
      }, targetKey);
    };

    if (!debounce) {
      runSave();
      return;
    }
    if (floatSliderTimer !== null) {
      clearTimeout(floatSliderTimer);
    }
    floatSliderTimer = setTimeout(() => {
      floatSliderTimer = null;
      runSave();
    }, 160);
  };

  const renderFloatingBody = async () => {
    ensureWandMenuItem();
    const snap = controller.getRuntimeSnapshot();
    const settings = normalizeSettings(snap.settings);
    const effectiveDate = controller.getEffectiveDate(settings);

    // 0. 响应顶部「显示悬浮窗按钮」开关（同时控制 class 与 !important inline display）
    const showFloat = settings.behavior.showFloatingButton !== false;
    floatRoot.classList.toggle('hm-hidden', !showFloat);
    applyFloatRootPos(currentRight, currentBottom, showFloat);
    if (!showFloat) {
      isOpen = false;
      setDrawerVisible(false);
      return;
    }

    // 1. 始终刷新悬浮按钮胶囊（跟随当前活跃聊天角色）
    if (snap.activeIdentity && snap.activeState) {
      const activeInhib = calculateInhibitionThreshold(snap.activeState, effectiveDate);
      const stageLabel =
        STAGE_LABELS[snap.activeState.relationship.stage] || snap.activeState.relationship.stage;
      fabLabel.textContent = `🧠 ${snap.activeIdentity.characterName} · ${stageLabel} ${fmt2(snap.activeState.relationship.intimacy)}`;
      const isLowInhib = activeInhib.inhibitionThreshold <= 0.35;
      fabDot.classList.toggle('hm-float-dot-low', isLowInhib);
      fabDot.style.setProperty('background', isLowInhib ? '#f43f5e' : '#34d399', 'important');
    } else {
      fabLabel.textContent = '🧠 HumanMind 角色面板';
      fabDot.classList.remove('hm-float-dot-low');
      fabDot.style.setProperty('background', '#34d399', 'important');
    }

    if (!isOpen) {
      return;
    }

    // 2. 刷新全部角色会话列表（当前聊天角色永远排第一）
    const sessions =
      typeof controller.getPersistedSessions === 'function'
        ? await controller.getPersistedSessions()
        : [];
    clearChildren(sessionSelect);

    const activeKey = snap.activeSessionKey || null;
    const keySet = new Set();
    if (activeKey) {
      const opt = document.createElement('option');
      opt.value = activeKey;
      const stageTxt = snap.activeState
        ? STAGE_LABELS[snap.activeState.relationship.stage] || snap.activeState.relationship.stage
        : '陌生期';
      const intim = snap.activeState ? fmt2(snap.activeState.relationship.intimacy) : '0.00';
      opt.textContent = `[当前] ${snap.activeIdentity?.characterName || activeKey} · ${stageTxt} (${intim})`;
      sessionSelect.appendChild(opt);
      keySet.add(activeKey);
    }
    for (const s of sessions) {
      if (!s || typeof s.sessionKey !== 'string' || keySet.has(s.sessionKey)) continue;
      keySet.add(s.sessionKey);
      const opt = document.createElement('option');
      opt.value = s.sessionKey;
      const stg = STAGE_LABELS[s.stage] || s.stage || '陌生期';
      opt.textContent = `${s.characterId} (${s.chatId}) · ${stg} (${fmt2(s.intimacy)}) · 记忆 ${s.memoryCount}`;
      sessionSelect.appendChild(opt);
    }

    if (sessionSelect.options.length === 0) {
      const emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = '未打开角色聊天（预览模式）';
      sessionSelect.appendChild(emptyOpt);
    }

    if (!inspectedSessionKey || !keySet.has(inspectedSessionKey)) {
      inspectedSessionKey = activeKey || (sessions[0] ? sessions[0].sessionKey : null);
    }
    if (inspectedSessionKey) {
      sessionSelect.value = inspectedSessionKey;
    }

    // 3. 加载该角色独立状态
    if (inspectedSessionKey && inspectedSessionKey === activeKey && snap.activeState) {
      floatDraftState = normalizeState(snap.activeState);
    } else if (inspectedSessionKey && typeof controller.getSessionStateByKey === 'function') {
      floatDraftState = normalizeState(await controller.getSessionStateByKey(inspectedSessionKey));
    } else {
      floatDraftState = createDefaultState();
    }

    btnSyncWorld.disabled = !activeKey || inspectedSessionKey !== activeKey;
    floatStatus.textContent = snap.statusMessage || 'HumanMind 已就绪';

    syncFloatControls(floatDraftState);
    renderFloatLiveMetrics(floatDraftState, settings);

    // 4. 透视区：若当前查看的是活跃会话且有最近轨迹，展示完整 Prompt 与检索路径
    const trace =
      snap.lastDebugTrace && snap.lastDebugTrace.sessionKey === inspectedSessionKey
        ? snap.lastDebugTrace
        : null;
    if (!trace) {
      fPromptMeta.textContent =
        inspectedSessionKey === activeKey ? '尚未触发本轮生成' : '非当前活跃会话（仅展示持久状态）';
      fPromptText.textContent = '（向该角色发送一条消息触发拦截器后在此查看实际注入文本）';
      clearChildren(fRetrievalBox);
      fRetrievalBox.appendChild(el('div', 'hm-muted', '暂无本轮检索轨迹'));
    } else {
      const embTag = trace.usedEmbedding ? '向量' : '本地词法';
      const rerankTag = trace.usedReranker ? '+精排' : '';
      const quickTag = trace.usedQuickEvaluator ? ' · 快速语义评估' : '';
      const estTokens = Number.isFinite(trace.estimatedTokens)
        ? trace.estimatedTokens
        : estimateTokenCount(trace.injectedPrompt || '');
      fPromptMeta.textContent = `${trace.injectedChars}/${trace.maxChars} 字 · ~${estTokens} tokens · ${embTag}${rerankTag}${quickTag}`;
      fPromptText.textContent = trace.injectedPrompt || '（本轮无注入内容）';

      clearChildren(fRetrievalBox);
      const clearMems = Array.isArray(trace.clearMemories) ? trace.clearMemories : [];
      const fuzzyMems = Array.isArray(trace.fuzzyMemories) ? trace.fuzzyMemories : [];
      fRetrievalBox.appendChild(
        el(
          'div',
          'hm-muted',
          `线索：「${trace.queryText || '（空）'}」｜ 清晰 ${clearMems.length} · 模糊 ${fuzzyMems.length} · 丢弃 ${trace.droppedCount || 0}`,
        ),
      );
      for (const mem of clearMems) {
        fRetrievalBox.appendChild(el('div', '', `[清晰 ${fmt2(mem.score)}] ${mem.displayText || mem.summary}`));
      }
      for (const mem of fuzzyMems) {
        fRetrievalBox.appendChild(
          el('div', 'hm-muted', `[模糊 ${fmt2(mem.score)}] ${mem.displayText || mem.fuzzySummary || mem.summary}`),
        );
      }
    }
  };

  // ==================== 绑定悬浮窗全部交互事件（含移动端触摸拖拽） ====================
  let dragStartX = 0;
  let dragStartY = 0;
  let startRight = 12;
  let startBottom = 76;
  let didDrag = false;

  fabBtn.addEventListener('pointerdown', (e) => {
    didDrag = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    const rect = floatRoot.getBoundingClientRect();
    startRight = Math.max(6, window.innerWidth - rect.right);
    startBottom = Math.max(56, window.innerHeight - rect.bottom);

    const onMove = (ev) => {
      const dx = ev.clientX - dragStartX;
      const dy = ev.clientY - dragStartY;
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
        didDrag = true;
      }
      if (!didDrag) return;
      currentRight = Math.round(clamp(startRight - dx, 6, Math.max(6, window.innerWidth - 100), 10));
      currentBottom = Math.round(clamp(startBottom - dy, 64, Math.max(64, window.innerHeight - 70), 96));
      applyFloatRootPos(currentRight, currentBottom, true);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (didDrag) {
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(
              'hm_float_pos_v1',
              JSON.stringify({ right: currentRight, bottom: currentBottom }),
            );
          }
        } catch {
          // 忽略存储限制
        }
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  forceOpenAndResetFloatingDrawer = async () => {
    currentRight = 10;
    currentBottom = 96;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('hm_float_pos_v1');
      }
    } catch {
      // 忽略
    }
    applyFloatRootPos(currentRight, currentBottom, true);
    isOpen = true;
    setDrawerVisible(true);
    if (typeof controller.refreshActiveSession === 'function') {
      await controller.refreshActiveSession();
    }
    inspectedSessionKey = controller.getRuntimeSnapshot().activeSessionKey || inspectedSessionKey;
    await renderFloatingBody();
  };

  fabBtn.addEventListener('click', async () => {
    if (didDrag) {
      didDrag = false;
      return;
    }
    isOpen = !isOpen;
    setDrawerVisible(isOpen);
    if (isOpen) {
      // 每次展开悬浮窗都先主动同步一次当前酒馆活跃角色，确保新人物立刻可见！
      if (typeof controller.refreshActiveSession === 'function') {
        await controller.refreshActiveSession();
      }
      inspectedSessionKey = controller.getRuntimeSnapshot().activeSessionKey || inspectedSessionKey;
      await renderFloatingBody();
    }
  });

  closeBtn.addEventListener('click', () => {
    isOpen = false;
    setDrawerVisible(false);
  });

  sessionSelect.addEventListener('change', () => {
    inspectedSessionKey = sessionSelect.value || null;
    renderFloatingBody();
  });

  btnBackCurrent.addEventListener('click', async () => {
    if (typeof controller.refreshActiveSession === 'function') {
      await controller.refreshActiveSession();
    }
    inspectedSessionKey = controller.getRuntimeSnapshot().activeSessionKey || null;
    await renderFloatingBody();
  });

  btnRefreshFloat.addEventListener('click', async () => {
    if (typeof controller.refreshActiveSession === 'function') {
      await controller.refreshActiveSession();
    }
    await renderFloatingBody();
  });

  btnSyncWorld.addEventListener('click', async () => {
    btnSyncWorld.disabled = true;
    floatStatus.textContent = '正在读取角色卡与世界书设定并完善该角色面板…';
    try {
      const res = await controller.bootstrapCharacterFromWorldInfo({ force: true });
      floatStatus.textContent = res.message;
      await renderFloatingBody();
    } finally {
      btnSyncWorld.disabled = false;
    }
  });

  // 时空覆写事件
  const applyFloatSimHour = async (hour) => {
    const next = normalizeSettings(controller.getRuntimeSnapshot().settings);
    next.behavior.enableTimeOverride = true;
    next.behavior.simulatedTimeMs = buildSimulatedTimestampForHour(
      hour,
      next.behavior.simulatedTimeMs,
    );
    await controller.saveAndReloadSettings(next);
  };
  fTimeOverride.addEventListener('change', async () => {
    const next = normalizeSettings(controller.getRuntimeSnapshot().settings);
    next.behavior.enableTimeOverride = Boolean(fTimeOverride.checked);
    if (next.behavior.enableTimeOverride && next.behavior.simulatedTimeMs === null) {
      next.behavior.simulatedTimeMs = buildSimulatedTimestampForHour(Number(fHourSelect.value) || 2);
    }
    await controller.saveAndReloadSettings(next);
  });
  fBtnDay.addEventListener('click', () => applyFloatSimHour(14));
  fBtnNight.addEventListener('click', () => applyFloatSimHour(2));
  fHourSelect.addEventListener('change', () => applyFloatSimHour(Number(fHourSelect.value)));

  // 情绪/亲密滑块事件
  const bindFloatMoodSlider = (ctrl, updater) => {
    ctrl.input.addEventListener('input', () => {
      const val = Number(ctrl.input.value);
      ctrl.valEl.textContent = fmt2(val);
      persistFloatMutation((draft) => {
        updater(draft, val);
        draft.mood.lastUpdatedAt = controller
          .getEffectiveDate(controller.getRuntimeSnapshot().settings)
          .getTime();
      }, true);
    });
  };
  bindFloatMoodSlider(fSlValence, (d, v) => { d.mood.valence = v; });
  bindFloatMoodSlider(fSlArousal, (d, v) => { d.mood.arousal = v; });
  bindFloatMoodSlider(fSlVuln, (d, v) => { d.mood.vulnerability = v; });
  bindFloatMoodSlider(fSlAnger, (d, v) => { d.mood.anger = v; });
  bindFloatMoodSlider(fSlEnergy, (d, v) => { d.mood.energy = v; });
  fSlIntimacy.input.addEventListener('input', () => {
    const val = Number(fSlIntimacy.input.value);
    fSlIntimacy.valEl.textContent = fmt2(val);
    persistFloatMutation((draft) => {
      draft.relationship.intimacy = val;
      draft.relationship.stage = deriveRelationshipStage(val);
    }, true);
  });

  fBtnEncourage.addEventListener('click', () => {
    const effectiveDate = controller.getEffectiveDate(controller.getRuntimeSnapshot().settings);
    persistFloatMutation((draft) => {
      if (draft.mood.valence > -0.3) draft.mood.valence = -0.5;
      draft.mood = updateMood(
        draft,
        { valenceDelta: 0.2, arousalDelta: 0.25, vulnerabilityDelta: 0.3, isEncouragedInLowMood: true },
        { currentDate: effectiveDate },
      );
    }, false);
  });

  // 6 维双向人格与信号滑块事件
  for (const [axis, ctrl] of Object.entries(fSelfSliders)) {
    ctrl.input.addEventListener('input', () => {
      const val = Number(ctrl.input.value);
      ctrl.valEl.textContent = fmt2(val);
      persistFloatMutation((d) => { d.self_model.traits[axis] = val; }, true);
    });
  }
  for (const [axis, ctrl] of Object.entries(fUserSliders)) {
    ctrl.input.addEventListener('input', () => {
      const val = Number(ctrl.input.value);
      ctrl.valEl.textContent = fmt2(val);
      persistFloatMutation((d) => { d.user_model.traits[axis] = val; }, true);
    });
  }
  for (const [key, ctrl] of Object.entries(fSigSliders)) {
    ctrl.input.addEventListener('input', () => {
      const val = Number(ctrl.input.value);
      ctrl.valEl.textContent = fmt2(val);
      persistFloatMutation((d) => { d.lastSignals[key] = val; }, true);
    });
  }
  fSlIntent.input.addEventListener('input', () => {
    const val = Number(fSlIntent.input.value);
    fSlIntent.valEl.textContent = fmt2(val);
    persistFloatMutation((d) => { d.self_model.approachIntent = val; }, true);
  });
  fAwareness.input.addEventListener('change', () => {
    persistFloatMutation((d) => { d.self_model.selfAwareness = fAwareness.input.value.trim(); }, false);
  });
  fMirror.input.addEventListener('change', () => {
    persistFloatMutation((d) => {
      d.self_model.mirrorCognition.perceivedSelfByUser = fMirror.input.value.trim();
    }, false);
  });
  fValues.input.addEventListener('change', () => {
    const vals = fValues.input.value.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);
    persistFloatMutation((d) => { d.self_model.profile.coreValues = vals; }, false);
  });
  fSpeech.input.addEventListener('change', () => {
    persistFloatMutation((d) => { d.self_model.profile.speechStyle = fSpeech.input.value.trim(); }, false);
  });
  const saveFloatSleep = () => {
    const s = Math.round(clamp(Number(fSleepStart.value), 0, 23, 23));
    const e = Math.round(clamp(Number(fSleepEnd.value), 0, 23, 5));
    fSleepStart.value = String(s);
    fSleepEnd.value = String(e);
    persistFloatMutation((d) => {
      d.self_model.profile.sleepSchedule = { lateNightStartHour: s, lateNightEndHour: e };
    }, false);
  };
  fSleepStart.addEventListener('change', saveFloatSleep);
  fSleepEnd.addEventListener('change', saveFloatSleep);

  bottomBtn.addEventListener('click', () => {
    const fullRoot = document.getElementById('humanmind-root');
    if (fullRoot) {
      const content = fullRoot.querySelector('.inline-drawer-content');
      if (content) content.classList.remove('hm-hidden');
      if (typeof fullRoot.scrollIntoView === 'function') {
        fullRoot.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      isOpen = false;
      setDrawerVisible(false);
    } else {
      floatStatus.textContent = '请在酒馆右侧「扩展设置」中展开 HumanMind 完整面板';
    }
  });

  // 订阅运行时推送：每次切新角色或收到回复，自动跟随新角色刷新悬浮窗
  let lastKnownActiveKey = controller.getRuntimeSnapshot().activeSessionKey || null;
  controller.subscribeRuntime((snap) => {
    if (snap.activeSessionKey && snap.activeSessionKey !== lastKnownActiveKey) {
      lastKnownActiveKey = snap.activeSessionKey;
      inspectedSessionKey = snap.activeSessionKey;
    }
    renderFloatingBody();
  });
  renderFloatingBody();
}
