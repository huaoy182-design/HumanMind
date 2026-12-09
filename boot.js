/**
 * @fileoverview HumanMind v0.4.0 浏览器缓存自愈引导入口（SillyTavern `manifest.json` 主入口）。
 *
 * 解决痛点：移动端浏览器（Android Chrome / iOS Safari）会对 ES6 子模块（`index.js`、
 * `ui/panelController.js`、`core/*.js`、`style.css`）做强持久化磁盘缓存，导致用户在酒馆点击
 * “更新扩展”并普通刷新后仍运行旧版脚本、看不到新增悬浮窗。
 *
 * 机制：
 * 1. 顶层同步注册 `globalThis.humanMindIntercept` 代理，确保酒馆拦截器零时序丢失；
 * 2. 检测到新版本号时，通过标准 Web Fetch `{ cache: 'reload' }` 一次性强制刷新全部子模块与样式的浏览器磁盘缓存；
 * 3. 动态挂载带版本号的新版 `style.css` 与 `index.js`。
 */

export const HUMANMIND_BUILD_VERSION = '0.4.0';

const SUBMODULE_ASSETS = Object.freeze([
  './style.css',
  './index.js',
  './ui/panel.html',
  './ui/panelController.js',
  './adapters/apiRouter.js',
  './adapters/stBridge.js',
  './adapters/storageIdb.js',
  './core/schema.js',
  './core/emotionEngine.js',
  './core/dynamicsEngine.js',
  './core/graphStore.js',
  './core/decayEngine.js',
  './core/retriever.js',
  './core/promptBuilder.js',
  './core/consolidator.js',
]);

/** @type {Promise<any> | null} */
let coreModulePromise = null;

/**
 * 加载并初始化最新版本的 `index.js`。
 * @returns {Promise<any>}
 */
async function bootLatestHumanMind() {
  const isBrowserHttp =
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    (import.meta.url.startsWith('http://') || import.meta.url.startsWith('https://'));

  if (isBrowserHttp) {
    // 1. 强制挂载带版本号的样式表，绕过移动端旧 style.css 缓存
    try {
      const cssId = 'humanmind-versioned-stylesheet';
      if (!document.getElementById(cssId) && document.head) {
        const cssUrl = new URL('./style.css', import.meta.url);
        cssUrl.searchParams.set('v', HUMANMIND_BUILD_VERSION);
        const link = document.createElement('link');
        link.id = cssId;
        link.rel = 'stylesheet';
        link.href = cssUrl.href;
        document.head.appendChild(link);
      }
    } catch {
      // 忽略样式附加异常
    }

    // 2. 每次版本升级时，用 fetch({ cache: 'reload' }) 覆盖浏览器中全部旧 ES6 子模块磁盘缓存
    try {
      const cacheFlagKey = 'hm_module_cache_ver';
      const lastVer =
        typeof localStorage !== 'undefined' ? localStorage.getItem(cacheFlagKey) : null;
      if (lastVer !== HUMANMIND_BUILD_VERSION && typeof fetch === 'function') {
        await Promise.allSettled(
          SUBMODULE_ASSETS.map((relPath) =>
            fetch(new URL(relPath, import.meta.url).href, { cache: 'reload' }),
          ),
        );
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(cacheFlagKey, HUMANMIND_BUILD_VERSION);
        }
      }
    } catch {
      // 忽略缓存预热异常，继续加载主模块
    }

    const entryUrl = new URL('./index.js', import.meta.url);
    entryUrl.searchParams.set('v', HUMANMIND_BUILD_VERSION);
    return import(entryUrl.href);
  }

  // Node.js / Vitest 本地测试环境直接加载
  const localUrl = new URL('./index.js', import.meta.url);
  return import(localUrl.href);
}

// 顶层同步挂载拦截器代理（当 index.js 加载完成后会被直接替换为真实拦截器函数）
if (typeof globalThis !== 'undefined' && typeof globalThis.humanMindIntercept !== 'function') {
  globalThis.humanMindIntercept = async function humanMindInterceptBootProxy(
    chat,
    contextSize,
    abort,
    type,
  ) {
    try {
      if (!coreModulePromise) {
        coreModulePromise = bootLatestHumanMind();
      }
      const mod = await coreModulePromise;
      if (mod && typeof mod.humanMindIntercept === 'function') {
        return await mod.humanMindIntercept(chat, contextSize, abort, type);
      }
    } catch (err) {
      console.warn('[HumanMind] boot proxy bypassed error safely:', err);
    }
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  coreModulePromise = bootLatestHumanMind().catch((err) => {
    console.warn('[HumanMind] bootLatestHumanMind error:', err);
    return null;
  });
}
