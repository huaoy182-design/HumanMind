# HumanMind (类人记忆与动态情绪引擎) 项目规格说明书

> **项目定位**：面向 SillyTavern（酒馆）的第三方纯前端扩展插件，实现具备双向心智模型、动态情绪与心理抑制、时序知识图谱、记忆衰退与模糊化、混合检索与双通道记忆巩固的类人认知引擎。用户可直接通过 SillyTavern「安装扩展程序」粘贴 GitHub 仓库链接一键导入并使用，无需 Python 后端，无需本地构建步骤，兼容桌面端与手机竖屏浏览器。

---

## 1. 全项目硬性红线

所有阶段的开发与代码审查必须严格遵守以下三条红线：

1. **零构建直跑（Zero-Build Native ESM）**
   - 所有生产代码采用浏览器原生 ES6 Modules（`.js` + 完整 JSDoc 类型注释）。
   - 所有相对模块导入路径**必须显式包含 `.js` 后缀**（例如 `import { clamp } from './schema.js';`）。
   - 不引入 TypeScript 编译流水线或前端打包器；`package.json` 仅用于本地运行 `vitest` 单元测试，终端用户安装插件无需执行任何构建命令。
2. **核心彻底解耦（Strict Core Isolation）**
   - `core/` 目录下所有文件**严禁引用** `window`、`document`、`IndexedDB`、`localStorage` 或 `SillyTavern` 等浏览器宿主/全局对象。
   - `core/` 仅依赖标准 ECMAScript 能力，时间与随机标识支持注入（如 `options.now`），确保核心逻辑可直接复用于 Node.js、自动化单元测试及独立 A/B 盲测网页。
3. **禁止偷工减料（No Stubs & Defensive Implementation）**
   - 严禁出现 `// TODO`、`// simplified`、`// implement later`、空壳函数或写死的假返回。
   - 每个公开与内部函数必须提供完整实现、数值边界裁剪（`clamp`）、类型归一化与非法输入防御；任何损坏、缺失或越界的外部状态在进入系统前均应被安全修复而不抛出未捕获异常。
4. **反硬编码与连续涌现（Continuous Orthogonal Dynamics）**
   - 人格模型统一表达于 **6 维正交连续空间**（`warmth`、`reactivity`、`dominance`、`guard`、`empathy`、`expressiveness` ∈ `[0, 1]`）与连续亲近意图（`approachIntent` ∈ `[-1, 1]`），辅以静态基础锚点（`profile`: `coreValues` / `speechStyle` / 自定义 `sleepSchedule`）与二阶镜像自我认知（`mirrorCognition`）。
   - 严禁为特定性格标签编写 `if/else` 专属分支（例如禁止针对“高冷/易怒”写死判断）；严禁依赖写死的中文关键词数组作为核心判断逻辑（本地轻量估算仅作为未接入后台 LLM 信号时的 fallback）。
   - 各类典型人际现象（高冷补偿、敏感避险、双高冷僵局、易怒自知、高冷劝退自知、口是心非嘴硬、高冷亲密阻力、易怒反刍慢消气等）必须作为连续数学公式在边界输入下的自然涌现结果。

---

## 2. 整体系统架构图

```mermaid
flowchart TB
    subgraph Host["SillyTavern 宿主环境（桌面端 / 手机竖屏浏览器）"]
        MANIFEST["manifest.json\n插件声明与拦截器注册"]
        ENTRY["index.js + style.css\n扩展生命周期入口与响应式样式"]
        UI["ui/panel.html & ui/panelController.js\n可视化状态面板 / 渠道配置 / 调试与时间模拟"]
    end

    subgraph Adapters["adapters/ 宿主与外部能力适配层"]
        ST["stBridge.js\nhumanMindIntercept 拦截器 / 事件监听 / 聊天作用域"]
        IDB["storageIdb.js\nIndexedDB 持久化 / 导入导出 / 状态迁移"]
        API["apiRouter.js\n多渠道 OpenAI 兼容路由 / 超时控制 / 槽位复用"]
    end

    subgraph Core["core/ 纯前端无关认知内核（零 DOM / 零宿主依赖）"]
        SCHEMA["schema.js\n数据结构工厂 / 枚举常量 / clamp / normalizeState"]
        EMO["emotionEngine.js\n动态情绪演化 / 抑制阈值 / 压抑记忆门控"]
        DYN["dynamicsEngine.js\n连续人际力学 / 自我归因 / 互动立场合成"]
        GRAPH["graphStore.js\n时序三元组图谱 / 事实版本替代与溯源"]
        DECAY["decayEngine.js\n遗忘曲线衰退 / 复述强化 / 记忆模糊化"]
        RET["retriever.js\n向量+词法+图谱+情绪一致性混合检索"]
        PROMPT["promptBuilder.js\n预算受控的上下文编排与系统提示注入"]
        CONS["consolidator.js\n快速提取与冷场深度巩固双通道管线"]
    end

    MANIFEST --> ENTRY
    ENTRY --> UI
    ENTRY --> ST
    UI --> IDB
    UI --> API
    ST --> IDB
    ST --> API
    ST --> Core
    IDB --> SCHEMA
    API --> SCHEMA

    SCHEMA --> EMO
    SCHEMA --> DYN
    SCHEMA --> GRAPH
    SCHEMA --> DECAY
    SCHEMA --> RET
    SCHEMA --> PROMPT
    SCHEMA --> CONS

    EMO --> DYN
    GRAPH --> RET
    DECAY --> RET
    DYN --> PROMPT
    RET --> PROMPT
    CONS --> GRAPH
    CONS --> DECAY
    CONS --> EMO
```

---

## 3. 目录树规范

```text
HumanMind/
├── manifest.json             # SillyTavern 扩展元数据与 generate_interceptor 声明
├── index.js                  # 插件主入口：初始化适配器、UI 与全局拦截器挂载
├── style.css                 # 桌面端侧栏与移动端竖屏自适应样式
├── PROJECT_SPEC.md           # 架构规格说明书与模块契约
├── package.json              # 仅用于本地 vitest 单元测试，生产运行零依赖
├── core/                     # 纯认知内核（禁止引用浏览器或 SillyTavern 全局对象）
│   ├── schema.js             # 数据模型、枚举、clamp、工厂函数与 normalizeState/normalizeSettings
│   ├── emotionEngine.js      # 效价-唤醒-脆弱度稳态衰减、情绪阻尼更新、抑制阈值与压抑记忆评估
│   ├── dynamicsEngine.js     # 连续人际力学引擎：本地信号降级估算、通用自我归因与互动立场合成
│   ├── graphStore.js         # 时序知识图谱存储、冲突消解与多跳关联查询
│   ├── decayEngine.js        # 记忆强度衰退、提取强化与低强度模糊化转换
│   ├── retriever.js          # 多信号融合检索引擎（语义/词法/图谱/情绪/时效）
│   ├── promptBuilder.js      # 字符预算约束下的结构化认知提示词构建器
│   └── consolidator.js       # 对话快速提取与冷场深度巩固编排器
├── adapters/                 # 宿主与基础设施适配层
│   ├── storageIdb.js         # IndexedDB 按角色/会话隔离持久化与状态备份
│   ├── apiRouter.js          # 多 Provider 渠道调度、请求头注入与槽位降级/复用
│   └── stBridge.js           # SillyTavern 事件桥接与 humanMindIntercept 生成拦截器
├── ui/                       # 可视化交互界面
│   ├── panel.html            # 面板模板（状态总览、人格/图谱、记忆库、API 渠道、实验工具）
│   └── panelController.js    # 面板状态绑定、表单校验、移动端抽屉与交互控制
└── tests/                    # 分阶段 Vitest 单元测试
    ├── phase0.test.js        # 阶段 0：数据模型工厂、边界裁剪与 v1/v2->v3 状态迁移修复测试
    ├── phase1.test.js        # 阶段 1：动态情绪状态机与连续人际力学涌现验证测试
    ├── phase2.test.js        # 阶段 2：时序图谱扩散、遗忘曲线与混合检索引擎测试
    ├── phase3.test.js        # 阶段 3：容错 JSON 解析、提示词编排、信念修正与睡眠巩固测试
    ├── phase4.test.js        # 阶段 4：IndexedDB 持久化与多渠道 API 路由测试
    ├── e2e.patch.test.js     # 上线前全链路 E2E 冒烟测试与全仓库静态守卫
    └── phase7_v030.test.js   # v0.3.0 理想版全量能力验收（6 维特质/怒气/精力/作息/二阶认知/第5槽位/整库备份）
```

---

## 4. 六大功能模块契约

### 模块 1：数据模型与状态归一化（`core/schema.js`）
- **职责**：作为全系统的单一真相源（Single Source of Truth，当前 `SCHEMA_VERSION = 3`），定义 **6 维正交连续双向人格模型**（`warmth`、`reactivity`、`dominance`、`guard`、`empathy`、`expressiveness`）、静态基础锚点（`profile`: `coreValues` / `speechStyle` / `sleepSchedule`）、二阶镜像自我认知（`mirrorCognition`）、连续意图（`approachIntent`）、抽象对话信号（`lastSignals` 含 `emotionalSupply ∈ [-1, 1]`）与多轮 EMA 统计（`signalStats`）、多维情绪（`valence / arousal / vulnerability / anger / energy`）、情景记忆、时序图谱边、关系与程序性规则、隐性压抑记忆及多渠道 5 槽位 + 全局默认文本 API 配置。
- **核心契约**：
  - 统一数值范围约定（详见 `FIELD_BOUNDS`）：
    - `traits.{warmth, reactivity, dominance, guard, empathy, expressiveness}`、`lastSignals.{userWarmth, userCaution, friction, encouragement}`、`facts[].confidence`、`episodic_memories[].importance`、`episodic_memories[].strength`、`graph_edges[].weight`、`relationship.intimacy`、`mood.{arousal, baselineArousal, vulnerability, anger, baselineAnger, energy, lastInhibitionThreshold}`、`suppressed_memories[].{minIntimacy, requiredLowInhibition}` 均归一于 `[0, 1]`。
    - `self_model.approachIntent`、`lastSignals.emotionalSupply`、`signalStats.emaSupply`、`mood.{valence, baselineValence}`、`episodic_memories[].emotionTag.valence` 归一于 `[-1, 1]`。
  - `normalizeState(raw, options)` 必须做到**无副作用（不修改入参）**、**全字段防御**、**越界裁剪**、**非法枚举回退**，并将旧版字段（`aloofness`、`irritability`、`caution`、`defensiveness`、`goalTowardUser`）平滑迁移为连续坐标。
  - `createDefaultSettings()` 与 `normalizeSettings(raw)` 提供多 Provider 渠道池、全局默认后台文本后端（`defaultTextBackend`）、5 槽位独立路由（`quickEvaluator` / `embedding` / `reranker` / `fastExtractor` / `deepConsolidator`）与行为参数。

### 模块 2：动态情绪与连续人际力学引擎（`core/emotionEngine.js`, `core/dynamicsEngine.js`）
- **职责**：维护角色连续的心理状态、心理防线与无硬编码的通用人际力学涌现。
- **核心契约**：
  - `emotionEngine.js`：
    - `applyTimeDecay(mood, elapsedHours, options)`：按指数衰减将 `valence`、`arousal`、`vulnerability`、`anger`、`energy` 平滑拉回各自基准值；其中 `anger` 半衰期受 `reactivity`（易怒反刍拉长消气时间）与 `empathy`（心软加速消气）连续调制。
    - `updateMood(state, delta, options)`：支持 `valenceDelta / arousalDelta / vulnerabilityDelta / angerDelta / energyDelta` 与事件旗标 `isOffended / isEncouragedInLowMood / isApologyOrWeakness`，结合 `reactivity` 与 `empathy` 连续调制，并严格采用阻尼公式 `next = current * (1 - alpha) + target * alpha` 防止单步跳变。
    - `derivePreGenMoodDelta(...)`：生成前当轮即时情绪冲击估算，踩雷/示弱/低落受安慰可在发送当轮即刻更新情绪与防线。
    - `calculateInhibitionThreshold(state, currentDate)`：融合 `guard` 与 `(1 - warmth)` 基础防线、角色自定义作息 `sleepSchedule` 昼夜折扣、脆弱度、高唤醒度、怒气突破临界点（`anger > 0.45`）与低精力疲惫（`energy < 0.45`）修正，输出 `[0.05, 0.98]` 抑制阈值与完整 `breakdown`。
    - `evaluateSuppressedMemories(state, currentDate)`：执行关系亲密度与低防线双门控解锁，并在已表达后 `4~36` 小时且防线回升至 `>= 0.60` 时生成次日反差余波提示 `aftermathHints`。
  - `dynamicsEngine.js`：
    - `estimateFallbackSignals(userMessage, userModel)`：无后台 LLM 抽取时的轻量降级估算，产出 `{ userWarmth, userCaution, friction, encouragement, emotionalSupply }`。
    - `updateSignalStats(prevStats, currentSignals, alpha)`：以指数移动平均（EMA）平滑追踪多轮互动姿态趋势。
    - `modulateIntimacyDelta(rawDelta, selfModel, signals)`：以高冷度 `(1 - warmth)` 与 `guard` 构造连续社交阻力调制亲密度增速，对方持续高热情/情绪供给可穿透阻力。
    - `computeSelfAttribution(selfModel, currentSignals)`：当对方戒备升高或热情骤降时，统一扫描核心施压维度中最显著的极端轴，结合 `selfAwareness` 生成通用自知归因。
    - `computeInteractionStance(state, currentSignals, emotionReport)`：通过连续耦合公式计算 `stanceVector`（含 `directness` 外露直率度与 `irritabilityPressure` 烦躁发火压力）并按权重汇总生成不超过 4 条自然口语化中文 `guidanceLines[]`。

### 模块 3：时序知识图谱与记忆衰退引擎（`core/graphStore.js`, `core/decayEngine.js`）
- **职责**：模拟人类对事实更新的时序追踪以及对往事的渐进遗忘与模糊化。
- **核心契约**：
  - `graphStore.js`：支持三元组 `{ source, relation, target }` 的写入、加权强化、冲突检测与时序废止（将旧边置为 `outdated` 并保留历史，而非硬删除），支持从任意实体出发的 N 跳活跃子图检索，并与 `facts[]` 的 `replacedBy` 机制保持一致。
  - `decayEngine.js`：依据时间间隔、`importance`、`recallCount` 与情绪显著性（`|valence|`、`arousal`）衰减情景记忆的 `strength`；被检索命中时增强 `strength`、递增 `recallCount` 并更新 `lastRecalledAt`；当 `strength` 跌破模糊阈值时标记 `isFuzzed = true`，优先输出 `fuzzySummary`。

### 模块 4：混合检索与上下文编排引擎（`core/retriever.js`, `core/promptBuilder.js`）
- **职责**：在有限的上下文预算内，按类人联想机制筛选最相关的记忆与自我认知并注入提示词。
- **核心契约**：
  - `retriever.js`：融合向量余弦相似度（可选 Embedding 槽位）、关键词与词法匹配、图谱关联传播、情绪一致性加权（Mood-Congruent Recall）、记忆强度与新鲜度评分；在启用 Reranker 槽位时支持二次重排，未启用时自动降级为纯本地混合打分。
  - `promptBuilder.js`：将 `self_model`、`user_model`、活跃 `interactionRules`、当前 `mood` 与抑制状态、已浮现的压抑记忆、检索命中的情景记忆（按 `isFuzzed` 切换精简/模糊表述）及图谱事实按优先级拼装，严格遵守 `behavior.maxPromptChars` 预算上限。

### 模块 5：记忆巩固与双通道提取引擎（`core/consolidator.js`）
- **职责**：将原始对话转化为结构化记忆，并在对话冷场期间完成类似睡眠巩固的高阶归纳。
- **核心契约**：
  - **快速提取通道（Fast Extractor）**：每轮对话后提取增量事实、情绪变化、情景摘要、关键实体三元组与潜在触发器；结果必须经由 `schema.js` 校验与归一化后写入状态。
  - **深度巩固通道（Deep Consolidator）**：当距上次活跃超过 `idleConsolidationMinutes` 时触发（支持 `reuseFastExtractor` 复用快速通道模型），合并重复情景记忆、生成缺失的 `fuzzySummary`、审视并演化 `selfAwareness` / `interactionRules` / `traits` 细微漂移，以及消解过时事实与图谱冲突。

### 模块 6：宿主适配、持久化与响应式交互层（`adapters/*`, `ui/*`, `index.js`, `style.css`）
- **职责**：将纯认知内核无缝接入 SillyTavern，提供可靠本地存储、灵活 API 路由与跨端交互界面。
- **核心契约**：
  - `adapters/stBridge.js`：在全局注册 `humanMindIntercept` 作为 SillyTavern `generate_interceptor`，在生成前执行时间推进、情绪更新、混合检索与提示词注入；在回复生成后异步执行快速提取与冷场巩固检查，不阻塞聊天主流程。
  - `adapters/storageIdb.js`：基于 IndexedDB 按 `(characterId, chatId)` 命名空间持久化状态，读取时始终经过 `normalizeState`，支持单会话快照与整库全量备份（`exportFullBackup` / `importFullBackup`）的导入导出与损坏恢复。
  - `adapters/apiRouter.js`：统一封装 OpenAI 兼容协议，支持任意数量的自定义 `providers[]`、全局默认后台文本配置（`defaultTextBackend`）与 5 槽位独立路由（`quickEvaluator`、`embedding`、`reranker`、`fastExtractor`、`deepConsolidator`），支持自定义 `extraHeaders`、超时中断、瞬态 429/503 自动重试与槽位无感降级。
  - `ui/panel.html` & `ui/panelController.js` & `style.css`：桌面端与手机竖屏自适应布局，提供情绪/怒气/精力/姿态实时仪表、双向 6 维人格与静态人设锚点编辑、Token 估算透视镜、记忆原地编辑/增删改查、多渠道 API 测试、单会话与整库备份以及模拟时间覆写控制。

---

## 5. 通用性设计原则

- **角色与题材无关**：所有人格维度、关系阶段、互动规则、触发器与事实键值均以通用结构表达，核心引擎不针对任何特定角色设定、语言或世界观写死规则；内置核心维度（如 `traits` 四轴）与开放式扩展字段（如 `customTraits`、`interactionRules`、`facts`、`triggers`）协同工作。
- **模型供应商无关**：`providers[]` 与 `routing` 采用完全解耦的渠道池 + 功能槽位模式，任意 OpenAI 兼容接口（云端或本地 Ollama / vLLM / LM Studio）均可按需插拔；当部分或全部外部槽位关闭时，核心引擎仍可依靠纯本地算法正常运行。
- **可测试性与可迁移性**：所有时间相关计算均支持显式传入时间戳（及模拟时间覆写），确保遗忘、稳态回归与冷场巩固在单元测试及 A/B 盲测环境中完全可复现。
