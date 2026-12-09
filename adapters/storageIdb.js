/**
 * @fileoverview HumanMind 浏览器原生 IndexedDB 存储适配层（带 Node/无 IDB 环境内存回退）。
 *
 * 存储结构：
 * - 数据库名：HumanMindDB（version 1）
 * - ObjectStore 1：`sessions`（keyPath: `sessionKey`，按 `${characterId}::${chatId}` 隔离）
 * - ObjectStore 2：`settings`（keyPath: `key`，全局配置存储在 `'global'`）
 *
 * 特性：
 * - 读写均经由 `core/schema.js` 的 `normalizeState` / `normalizeSettings` 严格清洗与防御。
 * - 支持带版本号与时间戳的会话快照导入/导出与格式校验。
 * - 当 `typeof indexedDB === 'undefined'` 或浏览器禁用 IndexedDB 时自动无缝回退至内存 Map 后端。
 */

import {
  SCHEMA_VERSION,
  createDefaultSettings,
  createDefaultState,
  normalizeSettings,
  normalizeState,
} from '../core/schema.js';

/**
 * IndexedDB 数据库名称。
 * @type {string}
 */
export const DB_NAME = 'HumanMindDB';

/**
 * IndexedDB 数据库架构版本。
 * @type {number}
 */
export const DB_VERSION = 1;

/**
 * 会话状态表名。
 * @type {string}
 */
export const STORE_SESSIONS = 'sessions';

/**
 * 全局设置表名。
 * @type {string}
 */
export const STORE_SETTINGS = 'settings';

/**
 * 快照导出格式标识与版本号。
 * @type {string}
 */
export const SNAPSHOT_FORMAT = 'HumanMindSnapshot';
export const SNAPSHOT_VERSION = 1;
export const FULL_BACKUP_FORMAT = 'HumanMindFullBackup';
export const FULL_BACKUP_VERSION = 1;

const GLOBAL_SETTINGS_KEY = 'global';
const DEFAULT_SESSION_KEY = 'default::default';

/**
 * @typedef {import('../core/schema.js').HumanMindState} HumanMindState
 * @typedef {import('../core/schema.js').HumanMindSettings} HumanMindSettings
 *
 * @typedef {Object} SessionSummary
 * @property {string} sessionKey - `${characterId}::${chatId}` 隔离键
 * @property {string} characterId - 角色 ID
 * @property {string} chatId - 会话 ID
 * @property {number} updatedAt - 最近更新时间戳（ms）
 * @property {number} turnCount - 累计交互轮次
 * @property {number} memoryCount - 情景记忆条数
 * @property {string} stage - 关系阶段
 * @property {number} intimacy - 亲密度
 *
 * @typedef {{ ok: true, state: HumanMindState, sessionKey: string } | { ok: false, error: string }} ImportSnapshotResult
 */

/**
 * 判断输入是否为普通键值对象。
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 构造标准会话隔离键 `${characterId}::${chatId}`。
 * @param {unknown} characterId
 * @param {unknown} chatId
 * @returns {string}
 */
export function buildSessionKey(characterId, chatId) {
  const charPart =
    typeof characterId === 'string' && characterId.trim().length > 0
      ? characterId.trim()
      : 'default';
  const chatPart =
    typeof chatId === 'string' && chatId.trim().length > 0
      ? chatId.trim()
      : 'default';
  return `${charPart}::${chatPart}`;
}

/**
 * 归一化并校验会话键字符串，空值回退为 `default::default`。
 * @param {unknown} sessionKey
 * @returns {string}
 */
function normalizeSessionKey(sessionKey) {
  if (typeof sessionKey !== 'string') {
    return DEFAULT_SESSION_KEY;
  }
  const trimmed = sessionKey.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_SESSION_KEY;
}

/**
 * 从 `sessionKey` 解析出 `{ characterId, chatId }`。
 * @param {unknown} sessionKey
 * @returns {{ characterId: string, chatId: string }}
 */
export function parseSessionKey(sessionKey) {
  const normalized = normalizeSessionKey(sessionKey);
  const sepIndex = normalized.indexOf('::');
  if (sepIndex === -1) {
    return { characterId: normalized, chatId: 'default' };
  }
  const characterId = normalized.slice(0, sepIndex).trim() || 'default';
  const chatId = normalized.slice(sepIndex + 2).trim() || 'default';
  return { characterId, chatId };
}

/**
 * 对纯 JSON 数据做安全深拷贝，防止调用方与内存存储共享引用。
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneData(value) {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * 判断原生 IndexedDB 是否在当前运行环境可用。
 * @param {IDBFactory | null | undefined} idbFactory
 * @returns {idbFactory is IDBFactory}
 */
function hasIndexedDb(idbFactory) {
  return (
    idbFactory !== null &&
    idbFactory !== undefined &&
    typeof idbFactory.open === 'function'
  );
}

/**
 * 创建一个独立的 HumanMind 存储适配器实例（支持注入自定义 indexedDB 或强制内存模式便于测试）。
 *
 * @param {Object} [options]
 * @param {string} [options.dbName='HumanMindDB'] - IndexedDB 库名
 * @param {IDBFactory | null} [options.indexedDB] - 可选覆盖的 indexedDB 工厂对象
 * @param {boolean} [options.forceMemory=false] - 是否强制使用内存 Map 后端
 */
export function createStorageAdapter(options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  const dbName =
    typeof safeOptions.dbName === 'string' && safeOptions.dbName.trim().length > 0
      ? safeOptions.dbName.trim()
      : DB_NAME;
  const forceMemory = safeOptions.forceMemory === true;

  /** @type {Map<string, { sessionKey: string, state: HumanMindState, updatedAt: number }>} */
  const memorySessions = new Map();
  /** @type {Map<string, { key: string, settings: HumanMindSettings, updatedAt: number }>} */
  const memorySettings = new Map();

  /** @type {Promise<IDBDatabase | null> | null} */
  let dbPromise = null;
  let idbUnavailable = forceMemory;

  /**
   * 获取或打开 IndexedDB 连接；若环境无 IndexedDB 或打开失败，平滑降级为 null（启用内存 Map）。
   * @returns {Promise<IDBDatabase | null>}
   */
  function getDatabase() {
    if (idbUnavailable) {
      return Promise.resolve(null);
    }
    const idbFactory =
      safeOptions.indexedDB !== undefined
        ? safeOptions.indexedDB
        : typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined'
          ? globalThis.indexedDB
          : null;

    if (!hasIndexedDb(idbFactory)) {
      idbUnavailable = true;
      return Promise.resolve(null);
    }

    if (dbPromise !== null) {
      return dbPromise;
    }

    dbPromise = new Promise((resolve) => {
      try {
        const request = idbFactory.open(dbName, DB_VERSION);

        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
            db.createObjectStore(STORE_SESSIONS, { keyPath: 'sessionKey' });
          }
          if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
            db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
          }
        };

        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };

        request.onerror = () => {
          idbUnavailable = true;
          dbPromise = null;
          resolve(null);
        };

        request.onblocked = () => {
          idbUnavailable = true;
          dbPromise = null;
          resolve(null);
        };
      } catch {
        idbUnavailable = true;
        dbPromise = null;
        resolve(null);
      }
    });

    return dbPromise;
  }

  /**
   * 在指定 ObjectStore 上执行单次 IndexedDB 事务操作。
   * @template T
   * @param {IDBDatabase} db
   * @param {string} storeName
   * @param {'readonly' | 'readwrite'} mode
   * @param {(store: IDBObjectStore) => IDBRequest<T>} operation
   * @returns {Promise<T>}
   */
  function runIdbRequest(db, storeName, mode, operation) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const request = operation(store);

        let resultValue;
        request.onsuccess = () => {
          resultValue = request.result;
        };
        request.onerror = () => {
          reject(request.error || new Error('IndexedDB request failed'));
        };
        tx.oncomplete = () => {
          resolve(resultValue);
        };
        tx.onerror = () => {
          reject(tx.error || new Error('IndexedDB transaction failed'));
        };
        tx.onabort = () => {
          reject(tx.error || new Error('IndexedDB transaction aborted'));
        };
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * 读取指定会话的 HumanMind 状态（经 normalizeState 清洗，缺失时返回全新默认状态）。
   * @param {string} sessionKey
   * @returns {Promise<HumanMindState>}
   */
  async function getSessionState(sessionKey) {
    const key = normalizeSessionKey(sessionKey);
    const { characterId, chatId } = parseSessionKey(key);
    const db = await getDatabase();

    /** @type {unknown} */
    let rawRecord = null;
    if (db !== null) {
      try {
        rawRecord = await runIdbRequest(db, STORE_SESSIONS, 'readonly', (store) =>
          store.get(key),
        );
      } catch {
        idbUnavailable = true;
        rawRecord = memorySessions.get(key) || null;
      }
    } else {
      rawRecord = memorySessions.get(key) || null;
    }

    if (isPlainObject(rawRecord) && isPlainObject(rawRecord.state)) {
      return normalizeState(cloneData(rawRecord.state), { characterId, chatId });
    }
    return createDefaultState({ characterId, chatId });
  }

  /**
   * 清洗并保存指定会话状态至存储后端。
   * @param {string} sessionKey
   * @param {unknown} state
   * @returns {Promise<HumanMindState>}
   */
  async function saveSessionState(sessionKey, state) {
    const key = normalizeSessionKey(sessionKey);
    const { characterId, chatId } = parseSessionKey(key);
    const now = Date.now();
    const normalized = normalizeState(state, { now, characterId, chatId });
    normalized.characterId = normalized.characterId || characterId;
    normalized.chatId = normalized.chatId || chatId;
    normalized.meta.updatedAt = Math.max(normalized.meta.createdAt, now);

    const record = {
      sessionKey: key,
      state: cloneData(normalized),
      updatedAt: normalized.meta.updatedAt,
    };

    const db = await getDatabase();
    if (db !== null) {
      try {
        await runIdbRequest(db, STORE_SESSIONS, 'readwrite', (store) =>
          store.put(record),
        );
      } catch {
        idbUnavailable = true;
        memorySessions.set(key, record);
      }
    } else {
      memorySessions.set(key, record);
    }

    return normalized;
  }

  /**
   * 重置指定会话状态（清除存储记录并返回全新默认状态）。
   * @param {string} sessionKey
   * @returns {Promise<HumanMindState>}
   */
  async function resetSessionState(sessionKey) {
    const key = normalizeSessionKey(sessionKey);
    const { characterId, chatId } = parseSessionKey(key);
    const db = await getDatabase();

    if (db !== null) {
      try {
        await runIdbRequest(db, STORE_SESSIONS, 'readwrite', (store) =>
          store.delete(key),
        );
      } catch {
        idbUnavailable = true;
        memorySessions.delete(key);
      }
    } else {
      memorySessions.delete(key);
    }

    return createDefaultState({ characterId, chatId });
  }

  /**
   * 列出所有已持久化会话的摘要信息（按最近更新时间降序排列）。
   * @returns {Promise<SessionSummary[]>}
   */
  async function listSessions() {
    const db = await getDatabase();
    /** @type {unknown[]} */
    let records = [];

    if (db !== null) {
      try {
        const all = await runIdbRequest(db, STORE_SESSIONS, 'readonly', (store) =>
          store.getAll(),
        );
        records = Array.isArray(all) ? all : [];
      } catch {
        idbUnavailable = true;
        records = Array.from(memorySessions.values());
      }
    } else {
      records = Array.from(memorySessions.values());
    }

    /** @type {SessionSummary[]} */
    const summaries = [];
    for (const item of records) {
      if (!isPlainObject(item) || typeof item.sessionKey !== 'string') {
        continue;
      }
      const { characterId, chatId } = parseSessionKey(item.sessionKey);
      const state = normalizeState(item.state, { characterId, chatId });
      const updatedAt =
        typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
          ? item.updatedAt
          : state.meta.updatedAt;

      summaries.push({
        sessionKey: item.sessionKey,
        characterId: state.characterId || characterId,
        chatId: state.chatId || chatId,
        updatedAt,
        turnCount: state.meta.turnCount,
        memoryCount: state.episodic_memories.length,
        stage: state.relationship.stage,
        intimacy: state.relationship.intimacy,
      });
    }

    summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    return summaries;
  }

  /**
   * 读取全局插件设置（经 normalizeSettings 清洗）。
   * @returns {Promise<HumanMindSettings>}
   */
  async function getSettings() {
    const db = await getDatabase();
    /** @type {unknown} */
    let rawRecord = null;

    if (db !== null) {
      try {
        rawRecord = await runIdbRequest(db, STORE_SETTINGS, 'readonly', (store) =>
          store.get(GLOBAL_SETTINGS_KEY),
        );
      } catch {
        idbUnavailable = true;
        rawRecord = memorySettings.get(GLOBAL_SETTINGS_KEY) || null;
      }
    } else {
      rawRecord = memorySettings.get(GLOBAL_SETTINGS_KEY) || null;
    }

    if (isPlainObject(rawRecord) && isPlainObject(rawRecord.settings)) {
      return normalizeSettings(cloneData(rawRecord.settings));
    }
    return createDefaultSettings();
  }

  /**
   * 清洗并持久化全局插件设置。
   * @param {unknown} settings
   * @returns {Promise<HumanMindSettings>}
   */
  async function saveSettings(settings) {
    const normalized = normalizeSettings(settings);
    const record = {
      key: GLOBAL_SETTINGS_KEY,
      settings: cloneData(normalized),
      updatedAt: Date.now(),
    };

    const db = await getDatabase();
    if (db !== null) {
      try {
        await runIdbRequest(db, STORE_SETTINGS, 'readwrite', (store) =>
          store.put(record),
        );
      } catch {
        idbUnavailable = true;
        memorySettings.set(GLOBAL_SETTINGS_KEY, record);
      }
    } else {
      memorySettings.set(GLOBAL_SETTINGS_KEY, record);
    }

    return normalized;
  }

  /**
   * 导出指定会话的带版本与时间戳 JSON 快照字符串。
   * @param {string} sessionKey
   * @returns {Promise<string>}
   */
  async function exportSessionSnapshot(sessionKey) {
    const key = normalizeSessionKey(sessionKey);
    const state = await getSessionState(key);
    const exportedAt = Date.now();
    const snapshot = {
      format: SNAPSHOT_FORMAT,
      snapshotVersion: SNAPSHOT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      exportedAt,
      exportedAtIso: new Date(exportedAt).toISOString(),
      sessionKey: key,
      state,
    };
    return JSON.stringify(snapshot, null, 2);
  }

  /**
   * 校验并导入会话快照 JSON 字符串至指定 sessionKey（遇损坏 JSON 或非法结构绝不抛错）。
   * 兼容标准 `HumanMindSnapshot` 包装格式以及包含核心字段的原始 `HumanMindState` 对象。
   *
   * @param {string} sessionKey
   * @param {unknown} jsonString
   * @returns {Promise<ImportSnapshotResult>}
   */
  async function importSessionSnapshot(sessionKey, jsonString) {
    if (typeof sessionKey !== 'string' || sessionKey.trim().length === 0) {
      return { ok: false, error: '无效的会话键（sessionKey 不能为空）' };
    }
    if (typeof jsonString !== 'string' || jsonString.trim().length === 0) {
      return { ok: false, error: '导入内容为空，请提供有效的 JSON 快照文本' };
    }

    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(jsonString);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `快照 JSON 解析失败，格式已损坏（${detail}）` };
    }

    if (!isPlainObject(parsed)) {
      return { ok: false, error: '快照根节点必须为 JSON 对象' };
    }

    /** @type {Record<string, unknown> | null} */
    let rawState = null;

    if (parsed.format !== undefined) {
      if (parsed.format !== SNAPSHOT_FORMAT) {
        return {
          ok: false,
          error: `不支持的快照格式标识：${String(parsed.format)}`,
        };
      }
      if (
        typeof parsed.snapshotVersion !== 'number' ||
        !Number.isInteger(parsed.snapshotVersion) ||
        parsed.snapshotVersion < 1 ||
        parsed.snapshotVersion > SNAPSHOT_VERSION
      ) {
        return {
          ok: false,
          error: `不支持的快照版本号：${String(parsed.snapshotVersion)}`,
        };
      }
      if (!isPlainObject(parsed.state)) {
        return { ok: false, error: '快照缺少有效的 state 对象字段' };
      }
      rawState = parsed.state;
    } else if (
      isPlainObject(parsed.self_model) ||
      isPlainObject(parsed.user_model) ||
      isPlainObject(parsed.mood) ||
      Array.isArray(parsed.episodic_memories)
    ) {
      rawState = parsed;
    } else {
      return {
        ok: false,
        error: '无法识别为 HumanMind 会话快照（缺少 format 或核心状态字段）',
      };
    }

    const key = normalizeSessionKey(sessionKey);
    const { characterId, chatId } = parseSessionKey(key);
    const stateToSave = {
      ...rawState,
      characterId,
      chatId,
    };

    const savedState = await saveSessionState(key, stateToSave);
    return {
      ok: true,
      state: savedState,
      sessionKey: key,
    };
  }

  /**
   * 导出整库全量备份 JSON 字符串（含全部角色/会话状态 + 全局多渠道设置）。
   * @returns {Promise<string>}
   */
  async function exportFullBackup() {
    const db = await getDatabase();
    /** @type {unknown[]} */
    let rawRecords = [];
    if (db !== null) {
      try {
        const all = await runIdbRequest(db, STORE_SESSIONS, 'readonly', (store) =>
          store.getAll(),
        );
        rawRecords = Array.isArray(all) ? all : [];
      } catch {
        idbUnavailable = true;
        rawRecords = Array.from(memorySessions.values());
      }
    } else {
      rawRecords = Array.from(memorySessions.values());
    }

    const sessions = [];
    for (const item of rawRecords) {
      if (!isPlainObject(item) || typeof item.sessionKey !== 'string') continue;
      const key = normalizeSessionKey(item.sessionKey);
      const { characterId, chatId } = parseSessionKey(key);
      const normalized = normalizeState(item.state, { characterId, chatId });
      sessions.push({
        sessionKey: key,
        updatedAt:
          typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
            ? item.updatedAt
            : normalized.meta.updatedAt,
        state: normalized,
      });
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);

    const settings = await getSettings();
    const exportedAt = Date.now();
    return JSON.stringify(
      {
        format: FULL_BACKUP_FORMAT,
        backupVersion: FULL_BACKUP_VERSION,
        schemaVersion: SCHEMA_VERSION,
        exportedAt,
        exportedAtIso: new Date(exportedAt).toISOString(),
        settings,
        sessions,
      },
      null,
      2,
    );
  }

  /**
   * 校验并导入整库全量备份（恢复全部会话与全局设置，绝不抛错）。
   * @param {unknown} jsonString
   * @returns {Promise<{ ok: true, importedSessionCount: number, settingsImported: boolean } | { ok: false, error: string }>}
   */
  async function importFullBackup(jsonString) {
    if (typeof jsonString !== 'string' || jsonString.trim().length === 0) {
      return { ok: false, error: '整库备份内容为空' };
    }

    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(jsonString);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `整库备份 JSON 解析失败（${detail}）` };
    }

    if (!isPlainObject(parsed)) {
      return { ok: false, error: '整库备份根节点必须为 JSON 对象' };
    }
    if (parsed.format !== FULL_BACKUP_FORMAT) {
      return {
        ok: false,
        error: `不是有效的整库备份文件（format 应为 ${FULL_BACKUP_FORMAT}）`,
      };
    }
    if (
      typeof parsed.backupVersion !== 'number' ||
      !Number.isInteger(parsed.backupVersion) ||
      parsed.backupVersion < 1 ||
      parsed.backupVersion > FULL_BACKUP_VERSION
    ) {
      return { ok: false, error: `不支持的整库备份版本号：${String(parsed.backupVersion)}` };
    }
    if (!Array.isArray(parsed.sessions)) {
      return { ok: false, error: '整库备份缺少有效的 sessions 数组' };
    }

    let settingsImported = false;
    if (isPlainObject(parsed.settings)) {
      await saveSettings(parsed.settings);
      settingsImported = true;
    }

    let importedSessionCount = 0;
    for (const entry of parsed.sessions) {
      if (!isPlainObject(entry) || typeof entry.sessionKey !== 'string' || !isPlainObject(entry.state)) {
        continue;
      }
      await saveSessionState(entry.sessionKey, entry.state);
      importedSessionCount += 1;
    }

    return {
      ok: true,
      importedSessionCount,
      settingsImported,
    };
  }

  /**
   * 清空内存回退后端数据（用于单测隔离或强制重置本地内存缓存）。
   */
  function clearMemoryBackend() {
    memorySessions.clear();
    memorySettings.clear();
  }

  /**
   * 返回当前实际生效的存储后端类型（'indexeddb' | 'memory'）。
   * @returns {Promise<'indexeddb' | 'memory'>}
   */
  async function getBackendKind() {
    const db = await getDatabase();
    return db !== null ? 'indexeddb' : 'memory';
  }

  return {
    getSessionState,
    saveSessionState,
    resetSessionState,
    listSessions,
    getSettings,
    saveSettings,
    exportSessionSnapshot,
    importSessionSnapshot,
    exportFullBackup,
    importFullBackup,
    clearMemoryBackend,
    getBackendKind,
  };
}

const defaultAdapter = createStorageAdapter();

export const getSessionState = defaultAdapter.getSessionState;
export const saveSessionState = defaultAdapter.saveSessionState;
export const resetSessionState = defaultAdapter.resetSessionState;
export const listSessions = defaultAdapter.listSessions;
export const getSettings = defaultAdapter.getSettings;
export const saveSettings = defaultAdapter.saveSettings;
export const exportSessionSnapshot = defaultAdapter.exportSessionSnapshot;
export const importSessionSnapshot = defaultAdapter.importSessionSnapshot;
export const exportFullBackup = defaultAdapter.exportFullBackup;
export const importFullBackup = defaultAdapter.importFullBackup;
export const clearMemoryBackend = defaultAdapter.clearMemoryBackend;
export const getBackendKind = defaultAdapter.getBackendKind;
