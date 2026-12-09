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
