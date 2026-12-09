/**
 * @fileoverview SillyTavern（酒馆）多版本兼容桥接适配层。
 *
 * 职责：
 * 统一封装对 SillyTavern 全局上下文、当前角色/聊天室标识、近期聊天记录、
 * 扩展提示词注入（setExtensionPrompt）及事件总线（eventSource）的访问。
 *
 * 硬性安全约束：
 * - 所有外部宿主访问均包裹在 try/catch 与判空防御中，兼容不同酒馆版本差异。
 * - 在无 SillyTavern 或无浏览器环境（如 Node/Vitest 单测）下安全返回空值/false，绝不崩溃。
 */

import { clamp } from '../core/schema.js';
import { buildSessionKey } from './storageIdb.js';

/**
 * 注册到 SillyTavern `setExtensionPrompt` 的固定标识键。
 * @type {string}
 */
export const EXTENSION_PROMPT_KEY = 'humanmind_memory';

/**
 * SillyTavern extension_prompt_types 安全默认回退常量。
 * @readonly
 */
const DEFAULT_PROMPT_TYPES = Object.freeze({
  IN_PROMPT: 0,
  IN_CHAT: 1,
  BEFORE_PROMPT: 2,
});

/**
 * SillyTavern extension_prompt_roles 安全默认回退常量。
 * @readonly
 */
const DEFAULT_PROMPT_ROLES = Object.freeze({
  SYSTEM: 0,
  USER: 1,
  ASSISTANT: 2,
});

/**
 * @typedef {Object} STSessionIdentity
 * @property {string} characterId - 稳定的角色或群组标识（优先采用 avatar 文件名，避免数组索引漂移）
 * @property {string} characterName - 角色/群组展示名称
 * @property {string} chatId - 当前聊天室唯一标识
 * @property {string} sessionKey - `${characterId}::${chatId}` 隔离持久化键
 *
 * @typedef {Object} NormalizedChatMessage
 * @property {'user' | 'assistant'} role - 发言角色
 * @property {string} content - 清理后的正文文本
 * @property {number} timestamp - 消息毫秒时间戳
 *
 * @typedef {Object} STEventHandlers
 * @property {(payload?: unknown) => unknown} [onAppReady] - 酒馆主界面与应用就绪事件（APP_READY）
 * @property {(payload?: unknown) => unknown} [onMessageReceived] - 收到助手新回复事件
 * @property {(payload?: unknown) => unknown} [onChatChanged] - 切换角色或聊天文件事件
 * @property {(payload?: unknown) => unknown} [onMessageDeleted] - 删除消息事件
 * @property {(payload?: unknown) => unknown} [onCharacterDeleted] - 删除角色事件
 */

/**
 * 安全获取 SillyTavern 全局上下文对象。
 * 优先调用 `window.SillyTavern?.getContext?.()`，兼容 `globalThis.SillyTavern` 与旧版全局 `getContext`。
 *
 * @returns {Record<string, any> | null}
 */
export function getSTContext() {
  try {
    if (
      typeof window !== 'undefined' &&
      window.SillyTavern &&
      typeof window.SillyTavern.getContext === 'function'
    ) {
      const ctx = window.SillyTavern.getContext();
      if (ctx && typeof ctx === 'object') {
        return ctx;
      }
    }
  } catch {
    // 忽略跨版本属性读取异常，继续尝试回退路径
  }

  try {
    if (
      typeof globalThis !== 'undefined' &&
      globalThis.SillyTavern &&
      typeof globalThis.SillyTavern.getContext === 'function'
    ) {
      const ctx = globalThis.SillyTavern.getContext();
      if (ctx && typeof ctx === 'object') {
        return ctx;
      }
    }
  } catch {
    // 忽略异常
  }

  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.getContext === 'function') {
      const ctx = globalThis.getContext();
      if (ctx && typeof ctx === 'object') {
        return ctx;
      }
    }
  } catch {
    // 忽略异常
  }

  return null;
}

/**
 * 提取安全非空字符串。
 * @param {unknown} value
 * @returns {string}
 */
function toNonEmptyString(value) {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return '';
}

/**
 * 提取当前打开的角色/群聊会话身份，拼出稳定 `sessionKey`。
 * 若当前未打开任何有效角色聊天室，返回 `null`。
 *
 * @param {Record<string, any> | null} [contextOverride] - 可选外部注入上下文（用于测试）
 * @returns {STSessionIdentity | null}
 */
export function getCurrentSessionIdentity(contextOverride = null) {
  try {
    const ctx = contextOverride && typeof contextOverride === 'object' ? contextOverride : getSTContext();
    if (!ctx) {
      return null;
    }

    let characterId = '';
    let characterName = '';

    const groupId = toNonEmptyString(ctx.groupId);
    if (groupId.length > 0) {
      characterId = `group_${groupId}`;
      const groups = Array.isArray(ctx.groups) ? ctx.groups : [];
      const matchedGroup = groups.find((g) => g && toNonEmptyString(g.id) === groupId);
      characterName =
        (matchedGroup && toNonEmptyString(matchedGroup.name)) ||
        toNonEmptyString(ctx.name2) ||
        `群聊 ${groupId}`;
    } else {
      const rawCharIndex = ctx.characterId;
      const hasCharIndex =
        rawCharIndex !== undefined &&
        rawCharIndex !== null &&
        String(rawCharIndex).trim() !== '' &&
        String(rawCharIndex) !== '-1';

      if (!hasCharIndex) {
        return null;
      }

      const characters = ctx.characters;
      const charCard =
        characters && typeof characters === 'object' ? characters[rawCharIndex] : null;

      // 优先使用 avatar 文件名作为稳定角色 ID，避免角色列表增删导致数组下标漂移
      const stableAvatar = charCard ? toNonEmptyString(charCard.avatar) : '';
      const cardName = charCard ? toNonEmptyString(charCard.name) : '';
      const fallbackId = toNonEmptyString(rawCharIndex);

      characterId = stableAvatar || cardName || fallbackId;
      characterName = cardName || toNonEmptyString(ctx.name2) || characterId;
    }

    if (characterId.length === 0) {
      return null;
    }

    let chatId = '';
    if (typeof ctx.getCurrentChatId === 'function') {
      try {
        chatId = toNonEmptyString(ctx.getCurrentChatId());
      } catch {
        chatId = '';
      }
    }
    if (chatId.length === 0) {
      chatId = toNonEmptyString(ctx.chatId);
    }
    if (chatId.length === 0 && ctx.chat_metadata && typeof ctx.chat_metadata === 'object') {
      chatId =
        toNonEmptyString(ctx.chat_metadata.chat_id) ||
        toNonEmptyString(ctx.chat_metadata.integrity);
    }

    if (chatId.length === 0) {
      return null;
    }

    return {
      characterId,
      characterName: characterName || characterId,
      chatId,
      sessionKey: buildSessionKey(characterId, chatId),
    };
  } catch {
    return null;
  }
}

/**
 * 解析 SillyTavern 消息对象中的时间戳（ms）。
 * @param {Record<string, any>} msg
 * @param {number} fallbackMs
 * @returns {number}
 */
function parseMessageTimestamp(msg, fallbackMs) {
  const candidates = [msg.timestamp, msg.gen_finished, msg.gen_started, msg.send_date];
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.floor(raw);
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const asNum = Number(raw.trim());
      if (Number.isFinite(asNum) && asNum > 0) {
        return Math.floor(asNum);
      }
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.floor(parsed);
      }
    }
  }
  return fallbackMs;
}

/**
 * 规范化酒馆 `context.chat`（或拦截器传入的 `chat` 数组）为标准消息序列，
 * 自动过滤系统提示、隐藏消息与空消息。
 *
 * @param {number} [limit=8] - 返回最近消息条数上限（裁剪至 [1, 100]）
 * @param {Object} [options]
 * @param {unknown[]} [options.chatOverride] - 可选直接传入的消息数组（如 generate_interceptor 的 chat 参数）
 * @param {Record<string, any> | null} [options.contextOverride] - 可选外部注入上下文
 * @returns {NormalizedChatMessage[]}
 */
export function getRecentChatMessages(limit = 8, options = {}) {
  try {
    const safeLimit = Math.round(clamp(limit, 1, 100, 8));
    const safeOptions = options && typeof options === 'object' ? options : {};
    let rawChat = Array.isArray(safeOptions.chatOverride) ? safeOptions.chatOverride : null;

    if (rawChat === null) {
      const ctx =
        safeOptions.contextOverride && typeof safeOptions.contextOverride === 'object'
          ? safeOptions.contextOverride
          : getSTContext();
      rawChat = ctx && Array.isArray(ctx.chat) ? ctx.chat : [];
    }

    if (!Array.isArray(rawChat) || rawChat.length === 0) {
      return [];
    }

    const fallbackNow = Date.now();
    /** @type {NormalizedChatMessage[]} */
    const normalized = [];

    for (const item of rawChat) {
      if (!item || typeof item !== 'object') {
        continue;
      }

      // 过滤酒馆系统提示、隐藏消息与小系统条
      if (item.is_system === true) {
        continue;
      }
      if (typeof item.role === 'string' && item.role.trim().toLowerCase() === 'system') {
        continue;
      }
      if (item.extra && typeof item.extra === 'object' && item.extra.isSmallSys === true) {
        continue;
      }

      const rawText =
        typeof item.mes === 'string'
          ? item.mes
          : typeof item.content === 'string'
            ? item.content
            : '';
      const content = rawText.trim();
      if (content.length === 0) {
        continue;
      }

      const isUser =
        item.is_user === true ||
        (typeof item.role === 'string' && item.role.trim().toLowerCase() === 'user');

      normalized.push({
        role: isUser ? 'user' : 'assistant',
        content,
        timestamp: parseMessageTimestamp(item, fallbackNow),
      });
    }

    return normalized.slice(-safeLimit);
  } catch {
    return [];
  }
}

/**
 * 调用 SillyTavern `setExtensionPrompt` 将隐式心理与记忆块注入到聊天上下文指定深度。
 * 当 `promptText` 为空串时，自动清除此前注入的扩展提示词。
 *
 * @param {unknown} promptText - 待注入提示词文本（空串表示清除）
 * @param {number} [depth=1] - 注入深度（默认 1，位于最新消息前）
 * @param {Object} [options]
 * @param {Record<string, any> | null} [options.contextOverride] - 可选外部注入上下文
 * @returns {boolean} 是否调用成功
 */
export function injectSystemPrompt(promptText, depth = 1, options = {}) {
  try {
    const safeOptions = options && typeof options === 'object' ? options : {};
    const ctx =
      safeOptions.contextOverride && typeof safeOptions.contextOverride === 'object'
        ? safeOptions.contextOverride
        : getSTContext();

    if (!ctx || typeof ctx.setExtensionPrompt !== 'function') {
      return false;
    }

    const safeText = typeof promptText === 'string' ? promptText.trim() : '';
    const safeDepth = Math.round(clamp(depth, 0, 20, 1));

    const promptTypes =
      ctx.extension_prompt_types && typeof ctx.extension_prompt_types === 'object'
        ? ctx.extension_prompt_types
        : DEFAULT_PROMPT_TYPES;
    const promptRoles =
      ctx.extension_prompt_roles && typeof ctx.extension_prompt_roles === 'object'
        ? ctx.extension_prompt_roles
        : DEFAULT_PROMPT_ROLES;

    const position =
      typeof promptTypes.IN_CHAT === 'number'
        ? promptTypes.IN_CHAT
        : DEFAULT_PROMPT_TYPES.IN_CHAT;
    const role =
      typeof promptRoles.SYSTEM === 'number'
        ? promptRoles.SYSTEM
        : DEFAULT_PROMPT_ROLES.SYSTEM;

    ctx.setExtensionPrompt(
      EXTENSION_PROMPT_KEY,
      safeText,
      position,
      safeDepth,
      false,
      role,
    );
    return true;
  } catch (err) {
    console.warn('[HumanMind] injectSystemPrompt failed safely:', err);
    return false;
  }
}

/**
 * 将事件处理器包装为异常隔离的安全函数，防止异步拒绝对酒馆事件总线造成连锁影响。
 * @param {(payload?: unknown) => unknown} fn
 * @param {string} eventLabel
 * @returns {(payload?: unknown) => void}
 */
function wrapSafeHandler(fn, eventLabel) {
  return (payload) => {
    try {
      const result = fn(payload);
      if (result && typeof result.then === 'function') {
        result.catch((err) => {
          console.warn(`[HumanMind] async handler for ${eventLabel} failed:`, err);
        });
      }
    } catch (err) {
      console.warn(`[HumanMind] sync handler for ${eventLabel} failed:`, err);
    }
  };
}

/**
 * 安全监听 SillyTavern `eventSource` 生命周期事件（兼容各版本事件名存在性检查）。
 * 返回 `unbind()` 函数用于在重载时移除监听，避免重复绑定。
 *
 * @param {STEventHandlers} [handlers={}]
 * @param {Record<string, any> | null} [contextOverride=null]
 * @returns {() => void} 解除所有已绑定监听的清理函数
 */
export function bindSTEvents(handlers = {}, contextOverride = null) {
  /** @type {Array<{ eventName: string, listener: Function }>} */
  const bound = [];

  try {
    const ctx =
      contextOverride && typeof contextOverride === 'object'
        ? contextOverride
        : getSTContext();

    if (!ctx || !ctx.eventSource || typeof ctx.eventSource.on !== 'function') {
      return () => {};
    }

    const eventSource = ctx.eventSource;
    const eventTypes =
      ctx.event_types && typeof ctx.event_types === 'object'
        ? ctx.event_types
        : ctx.eventTypes && typeof ctx.eventTypes === 'object'
          ? ctx.eventTypes
          : null;

    if (!eventTypes) {
      return () => {};
    }

    const safeHandlers = handlers && typeof handlers === 'object' ? handlers : {};

    /** @type {Array<[string, ((payload?: unknown) => unknown) | undefined]>} */
    const bindings = [
      ['APP_READY', safeHandlers.onAppReady],
      ['MESSAGE_RECEIVED', safeHandlers.onMessageReceived],
      ['CHAT_CHANGED', safeHandlers.onChatChanged],
      ['CHARACTER_SELECTED', safeHandlers.onChatChanged],
      ['MESSAGE_DELETED', safeHandlers.onMessageDeleted],
      ['CHARACTER_DELETED', safeHandlers.onCharacterDeleted],
    ];

    for (const [typeKey, handler] of bindings) {
      if (typeof handler !== 'function') {
        continue;
      }
      const eventName = eventTypes[typeKey];
      if (typeof eventName !== 'string' || eventName.trim().length === 0) {
        continue;
      }
      const safeListener = wrapSafeHandler(handler, typeKey);
      eventSource.on(eventName, safeListener);
      bound.push({ eventName, listener: safeListener });
    }

    return () => {
      for (const { eventName, listener } of bound) {
        try {
          if (typeof eventSource.removeListener === 'function') {
            eventSource.removeListener(eventName, listener);
          } else if (typeof eventSource.off === 'function') {
            eventSource.off(eventName, listener);
          }
        } catch {
          // 忽略解绑异常
        }
      }
      bound.length = 0;
    };
  } catch (err) {
    console.warn('[HumanMind] bindSTEvents failed safely:', err);
    return () => {};
  }
}

/**
 * 安全获取 SillyTavern 扩展设置面板挂载容器（桌面端与移动端抽屉均兼容）。
 * @returns {HTMLElement | null}
 */
export function getSTExtensionSettingsContainer() {
  try {
    if (typeof document === 'undefined') {
      return null;
    }
    return (
      document.getElementById('extensions_settings2') ||
      document.getElementById('extensions_settings') ||
      null
    );
  } catch {
    return null;
  }
}

/* ============================================================================
 * 角色卡与世界书（World Info / Lorebook）安全读取器
 * ============================================================================ */

/**
 * 将角色内置 character_book 或外部世界书的 entries（数组或键值对象）统一归一化为条目数组。
 * @param {unknown} rawEntries
 * @param {'character_book' | 'world_info'} source
 * @returns {Array<{ title: string, keys: string[], content: string, constant: boolean, order: number, source: 'character_book' | 'world_info' }>}
 */
function normalizeRawLoreEntries(rawEntries, source) {
  const list = Array.isArray(rawEntries)
    ? rawEntries
    : rawEntries && typeof rawEntries === 'object'
      ? Object.values(rawEntries)
      : [];

  /** @type {Array<{ title: string, keys: string[], content: string, constant: boolean, order: number, source: 'character_book' | 'world_info' }>} */
  const result = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    // 跳过被禁用的世界书条目
    if (item.disable === true || item.disabled === true || item.enabled === false) {
      continue;
    }
    const content = toNonEmptyString(item.content);
    if (content.length === 0) continue;

    const rawKeys = []
      .concat(Array.isArray(item.keys) ? item.keys : [])
      .concat(Array.isArray(item.key) ? item.key : [])
      .concat(Array.isArray(item.keysecondary) ? item.keysecondary : []);
    const keys = rawKeys
      .map((k) => toNonEmptyString(k))
      .filter((k) => k.length > 0);
    const title =
      toNonEmptyString(item.comment) ||
      toNonEmptyString(item.name) ||
      keys[0] ||
      '未命名设定';
    const order =
      typeof item.order === 'number' && Number.isFinite(item.order)
        ? item.order
        : typeof item.insertion_order === 'number' && Number.isFinite(item.insertion_order)
          ? item.insertion_order
          : 100;

    result.push({
      title,
      keys,
      content,
      constant: item.constant === true,
      order,
      source,
    });
  }
  return result;
}

/**
 * 通过 SillyTavern 上下文或后端接口安全加载指定名称的世界书（永不抛出未捕获异常）。
 * @param {string} worldName
 * @param {Record<string, any> | null} ctx
 * @returns {Promise<Record<string, any> | null>}
 */
async function safeLoadWorldInfoByName(worldName, ctx) {
  if (!worldName) return null;

  try {
    // 路径 1：SillyTavern 上下文暴露的 loadWorldInfo
    if (ctx && typeof ctx.loadWorldInfo === 'function') {
      const data = await ctx.loadWorldInfo(worldName);
      if (data && typeof data === 'object') return data;
    }

    // 路径 2：全局 loadWorldInfo
    if (typeof globalThis !== 'undefined' && typeof globalThis.loadWorldInfo === 'function') {
      const data = await globalThis.loadWorldInfo(worldName);
      if (data && typeof data === 'object') return data;
    }

    // 路径 3：内存中已缓存的 worldInfo / world_info 对象
    const cached =
      (ctx && ctx.worldInfo && ctx.worldInfo[worldName]) ||
      (ctx && ctx.world_info && ctx.world_info[worldName]) ||
      (typeof globalThis !== 'undefined' &&
        globalThis.world_info &&
        globalThis.world_info[worldName]);
    if (cached && typeof cached === 'object') {
      return cached;
    }

    // 路径 4：在真实浏览器酒馆环境中回退请求同源 /api/worldinfo/get（带 3 秒短超时）
    if (
      typeof window !== 'undefined' &&
      typeof fetch === 'function' &&
      ctx &&
      typeof ctx.getRequestHeaders === 'function'
    ) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 3000) : null;
      try {
        const headers = ctx.getRequestHeaders();
        const res = await fetch('/api/worldinfo/get', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(headers || {}) },
          body: JSON.stringify({ name: worldName }),
          signal: controller ? controller.signal : undefined,
        });
        if (res.ok) {
          const parsed = await res.json();
          if (parsed && typeof parsed === 'object') return parsed;
        }
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
  } catch {
    // 忽略单个世界书加载失败，绝不阻塞主流程
  }
  return null;
}

/**
 * 判断一条外部世界书条目是否与当前角色相关。
 * @param {{ title: string, keys: string[], content: string, constant: boolean }} entry
 * @param {string} charName
 * @returns {boolean}
 */
function isLoreEntryRelevantToCharacter(entry, charName) {
  if (entry.constant) return true;
  if (!charName) return true;
  const lowerChar = charName.toLowerCase();
  const hay = `${entry.title} ${entry.keys.join(' ')} ${entry.content}`.toLowerCase();
  if (hay.includes(lowerChar)) return true;

  // 若角色名含空格或中点（如 "林夏 · 侦探" / "Alice Lin"），任一有效词段命中即视为相关
  const tokens = lowerChar
    .split(/[\s·•_\-/()（）]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  return tokens.some((tok) => hay.includes(tok));
}

/**
 * 从 SillyTavern 上下文中安全解析当前活跃角色对象（兼容数字下标与字符串 avatar 索引）。
 * @param {Record<string, any> | null} ctx
 * @returns {Record<string, any> | null}
 */
function resolveActiveCharacter(ctx) {
  if (!ctx || !Array.isArray(ctx.characters)) {
    return null;
  }
  const rawId = ctx.characterId;
  if (rawId === undefined || rawId === null || String(rawId).trim() === '' || String(rawId) === '-1') {
    return null;
  }
  const numericIdx = Number(rawId);
  if (Number.isInteger(numericIdx) && numericIdx >= 0 && numericIdx < ctx.characters.length) {
    const byIndex = ctx.characters[numericIdx];
    if (byIndex && typeof byIndex === 'object') {
      return byIndex;
    }
  }
  const idStr = String(rawId).trim();
  const byAvatar = ctx.characters.find(
    (c) => c && typeof c === 'object' && (c.avatar === idStr || c.name === idStr),
  );
  return byAvatar || null;
}

/**
 * 读取当前活跃角色的角色卡信息与关联世界书（内置 character_book + 外部绑定 World Info）中关于该角色的设定。
 *
 * @param {Record<string, any> | null} [contextOverride]
 * @returns {Promise<{
 *   characterId: string,
 *   characterName: string,
 *   description: string,
 *   personality: string,
 *   scenario: string,
 *   worldNames: string[],
 *   loreEntries: Array<{ title: string, keys: string[], content: string, source: 'character_book' | 'world_info' }>,
 *   combinedText: string,
 * } | null>}
 */
export async function getCharacterWorldBookProfile(contextOverride) {
  try {
    const ctx =
      contextOverride && typeof contextOverride === 'object' ? contextOverride : getSTContext();
    const identity = getCurrentSessionIdentity(ctx);
    if (!ctx || !identity) {
      return null;
    }

    const activeChar = resolveActiveCharacter(ctx);
    const dataBlock = activeChar && typeof activeChar.data === 'object' ? activeChar.data : {};

    const characterName =
      toNonEmptyString(activeChar?.name) ||
      toNonEmptyString(dataBlock?.name) ||
      identity.characterName;
    const description =
      toNonEmptyString(activeChar?.description) || toNonEmptyString(dataBlock?.description);
    const personality =
      toNonEmptyString(activeChar?.personality) || toNonEmptyString(dataBlock?.personality);
    const scenario =
      toNonEmptyString(activeChar?.scenario) || toNonEmptyString(dataBlock?.scenario);

    /** @type {Array<{ title: string, keys: string[], content: string, constant: boolean, order: number, source: 'character_book' | 'world_info' }>} */
    const collected = [];

    // 1. V2 角色卡内置 character_book（天然属于该角色）
    const embeddedBook = dataBlock?.character_book || activeChar?.character_book;
    if (embeddedBook && typeof embeddedBook === 'object') {
      collected.push(...normalizeRawLoreEntries(embeddedBook.entries, 'character_book'));
    }

    // 2. 收集角色绑定的外部世界书名称（角色主世界书 + 附加世界书 + 当前聊天世界书）
    /** @type {Set<string>} */
    const worldNameSet = new Set();
    const primaryWorld = toNonEmptyString(dataBlock?.extensions?.world);
    if (primaryWorld) worldNameSet.add(primaryWorld);
    if (Array.isArray(dataBlock?.extensions?.extra_worlds)) {
      for (const w of dataBlock.extensions.extra_worlds) {
        const cleaned = toNonEmptyString(w);
        if (cleaned) worldNameSet.add(cleaned);
      }
    }
    const chatWorld =
      toNonEmptyString(ctx.chatMetadata?.world_info) ||
      toNonEmptyString(ctx.chat_metadata?.world_info);
    if (chatWorld) worldNameSet.add(chatWorld);

    const worldNames = [...worldNameSet];
    for (const worldName of worldNames) {
      const worldData = await safeLoadWorldInfoByName(worldName, ctx);
      if (!worldData || !worldData.entries) continue;
      const entries = normalizeRawLoreEntries(worldData.entries, 'world_info');
      const matched = entries.filter((e) => isLoreEntryRelevantToCharacter(e, characterName));
      // 若该世界书较小（<= 12 条）且没有按角色名命中，保留全部启用条目作为角色背景
      const chosen = matched.length > 0 ? matched : entries.length <= 12 ? entries : [];
      collected.push(...chosen);
    }

    // 按优先级排序并按正文去重
    collected.sort((a, b) => a.order - b.order);
    const seenContent = new Set();
    const loreEntries = [];
    for (const item of collected) {
      const sig = `${item.title}::${item.content.slice(0, 80)}`;
      if (seenContent.has(sig)) continue;
      seenContent.add(sig);
      loreEntries.push({
        title: item.title,
        keys: item.keys,
        content: item.content,
        source: item.source,
      });
    }

    // 拼接紧凑文本供建档引擎消费（上限 5500 字防止撑爆小模型）
    const parts = [];
    if (description) parts.push(`【角色描述】\n${description}`);
    if (personality) parts.push(`【角色性格】\n${personality}`);
    if (scenario) parts.push(`【初始场景】\n${scenario}`);
    if (loreEntries.length > 0) {
      const loreLines = loreEntries.map(
        (e) => `- [${e.title}]（关键词：${e.keys.join('、') || '常驻'}）：${e.content}`,
      );
      parts.push(`【世界书相关设定】\n${loreLines.join('\n')}`);
    }

    const combinedText = parts.join('\n\n').slice(0, 5500);

    return {
      characterId: identity.characterId,
      characterName,
      description,
      personality,
      scenario,
      worldNames,
      loreEntries,
      combinedText,
    };
  } catch (err) {
    console.warn('[HumanMind] getCharacterWorldBookProfile failed safely:', err);
    return null;
  }
}
