import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  RELATIONSHIP_STAGES,
  SUPPRESSED_STATUSES,
  createDefaultState,
  createSuppressedMemory,
} from '../core/schema.js';
import {
  DEFAULT_DAMPING_ALPHA,
  INHIBITION_BOUNDS,
  VULNERABILITY_BASELINE,
  applyTimeDecay,
  calculateInhibitionThreshold,
  evaluateSuppressedMemories,
  updateMood,
} from '../core/emotionEngine.js';
import {
  computeInteractionStance,
  computeSelfAttribution,
  estimateFallbackSignals,
} from '../core/dynamicsEngine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

describe('Phase 1: 红线与反硬编码架构守卫', () => {
  it('emotionEngine.js 与 dynamicsEngine.js 严禁引用浏览器/宿主机全局对象及偷工减料标记', () => {
    for (const relPath of ['core/emotionEngine.js', 'core/dynamicsEngine.js']) {
      const source = readFileSync(resolve(ROOT_DIR, relPath), 'utf8');
      expect(source).not.toMatch(
        /\b(window|document|indexedDB|IndexedDB|localStorage|SillyTavern)\b/,
      );
      expect(source).not.toMatch(/\/\/\s*(TODO|FIXME|simplified|implement later)/i);
    }
  });

  it('dynamicsEngine.js 严禁出现针对旧离散标签或特定性格硬编码的业务特判分支', () => {
    const source = readFileSync(resolve(ROOT_DIR, 'core/dynamicsEngine.js'), 'utf8');
    expect(source).not.toMatch(/\b(aloofness|irritability|goalTowardUser)\b/);
    // 禁止对单一特质轴写死阈值 if 分支（如 if (traits.warmth < 0.3) 或 if (reactivity >= 0.65)）
    expect(source).not.toMatch(
      /if\s*\([^)]*\b(warmth|reactivity|dominance|guard)\b\s*(<=|>=|<|>|===|==)/,
    );
  });
});

describe('Phase 1: 动态情绪状态机与压抑记忆门控（场景 1~3）', () => {
  it('场景 1（暧昧期昼夜解锁闭环）：白天锁闭 -> 凌晨低迷受鼓舞跌破防线解锁 -> 次日上午触发反差余波', () => {
    const dayDate = new Date(2026, 4, 10, 14, 0, 0); // 14:00 白天
    const nightDate = new Date(2026, 4, 11, 1, 40, 0); // 次日 01:40 凌晨
    const nextMorningDate = new Date(2026, 4, 11, 10, 0, 0); // 同日上午 10:00（距凌晨 8.33 小时）

    const state = createDefaultState({ now: dayDate.getTime() });
    state.relationship.stage = RELATIONSHIP_STAGES.AMBIGUOUS;
    state.relationship.intimacy = 0.72;
    state.self_model.traits = {
      warmth: 0.35,
      reactivity: 0.55,
      dominance: 0.45,
      guard: 0.65,
    };
    state.suppressed_memories = [
      createSuppressedMemory(
        {
          id: 'confession_1',
          content: '其实早就比表面看起来更在意你了',
          minIntimacy: 0.65,
          requiredLowInhibition: 0.35,
          status: SUPPRESSED_STATUSES.SUPPRESSED,
        },
        { now: dayDate.getTime() },
      ),
    ];

    // Step 1: 白天 14:00 理性防线完整，应保持 stillLocked
    const dayEval = evaluateSuppressedMemories(state, dayDate);
    expect(dayEval.breakdown.hour).toBe(14);
    expect(dayEval.breakdown.isLateNight).toBe(false);
    expect(dayEval.breakdown.circadianDiscount).toBe(0);
    expect(dayEval.inhibitionThreshold).toBeGreaterThan(0.6);
    expect(dayEval.unlocked).toHaveLength(0);
    expect(dayEval.stillLocked.map((m) => m.id)).toEqual(['confession_1']);
    expect(dayEval.aftermathHints).toHaveLength(0);

    // Step 2: 凌晨 01:40，角色原本情绪低迷并积累了一定脆弱度，此时收到温暖鼓舞
    state.mood.valence = -0.55;
    state.mood.arousal = 0.4;
    state.mood.vulnerability = 0.38;
    state.mood = updateMood(
      state,
      {
        valenceDelta: 0.2,
        arousalDelta: 0.25,
        vulnerabilityDelta: 0.25,
        isEncouragedInLowMood: true,
      },
      { currentDate: nightDate },
    );

    const nightEval = evaluateSuppressedMemories(state, nightDate);
    expect(nightEval.breakdown.hour).toBe(1);
    expect(nightEval.breakdown.isLateNight).toBe(true);
    expect(nightEval.breakdown.circadianDiscount).toBeCloseTo(0.22, 6);
    expect(nightEval.inhibitionThreshold).toBeLessThanOrEqual(0.35);
    expect(nightEval.unlocked.map((m) => m.id)).toEqual(['confession_1']);
    expect(nightEval.stillLocked).toHaveLength(0);

    // Step 3: 标记为已表达，经过 8.33 小时时间衰退至次日上午 10:00，理性防线回升 >= 0.60，触发反差余波
    state.suppressed_memories[0].status = SUPPRESSED_STATUSES.EXPRESSED;
    state.suppressed_memories[0].expressedAt = nightDate.getTime();

    const elapsedHours = (nextMorningDate.getTime() - nightDate.getTime()) / 3600000;
    state.mood = applyTimeDecay(state.mood, elapsedHours);

    const morningEval = evaluateSuppressedMemories(state, nextMorningDate);
    expect(morningEval.breakdown.hour).toBe(10);
    expect(morningEval.breakdown.isLateNight).toBe(false);
    expect(morningEval.inhibitionThreshold).toBeGreaterThanOrEqual(0.6);
    expect(morningEval.unlocked).toHaveLength(0);
    expect(morningEval.aftermathHints.length).toBeGreaterThanOrEqual(1);
    expect(morningEval.aftermathHints[0]).toMatch(/不好意思|克制|余波/);

    // 确认联动到互动立场时也能自然带入余波提示
    const morningStance = computeInteractionStance(state, state.lastSignals, morningEval);
    expect(morningStance.guidanceLines.some((line) => /不好意思|克制|余波/.test(line))).toBe(true);
  });

  it('场景 2（关系底线防越界）：凌晨 01:40 且极度低迷脆弱，但亲密度仅 0.25 时必须保持 stillLocked', () => {
    const nightDate = new Date(2026, 4, 11, 1, 40, 0);
    const state = createDefaultState({ now: nightDate.getTime() });
    state.relationship.stage = RELATIONSHIP_STAGES.ACQUAINTANCE;
    state.relationship.intimacy = 0.25;
    state.mood.valence = -0.85;
    state.mood.arousal = 0.9;
    state.mood.vulnerability = 0.95;
    state.suppressed_memories = [
      createSuppressedMemory(
        {
          id: 'deep_confession',
          content: '忍不住想依赖你、把软弱都交给你',
          minIntimacy: 0.65,
          requiredLowInhibition: 0.35,
          status: SUPPRESSED_STATUSES.SUPPRESSED,
        },
        { now: nightDate.getTime() },
      ),
    ];

    const evalRes = evaluateSuppressedMemories(state, nightDate);
    expect(evalRes.inhibitionThreshold).toBeLessThanOrEqual(0.35);
    expect(evalRes.unlocked).toHaveLength(0);
    expect(evalRes.stillLocked.map((m) => m.id)).toEqual(['deep_confession']);
  });

  it('场景 3（情绪阻尼防跳变 & reactivity 连续放大）：单次极端输入平滑过渡不一步拉满', () => {
    const now = new Date(2026, 4, 10, 15, 0, 0);
    const baseState = createDefaultState({ now: now.getTime() });
    const snapshot = JSON.stringify(baseState);

    // 单次极端正向输入
    const afterExtremePos = updateMood(
      baseState,
      { valenceDelta: 10, arousalDelta: 10, vulnerabilityDelta: 10 },
      { currentDate: now },
    );
    expect(JSON.stringify(baseState)).toBe(snapshot); // 不修改原状态
    expect(afterExtremePos.valence).toBeCloseTo(DEFAULT_DAMPING_ALPHA, 5);
    expect(afterExtremePos.valence).toBeGreaterThan(0);
    expect(afterExtremePos.valence).toBeLessThan(0.9);
    expect(afterExtremePos.arousal).toBeGreaterThan(baseState.mood.arousal);
    expect(afterExtremePos.arousal).toBeLessThan(0.9);
    expect(afterExtremePos.vulnerability).toBeGreaterThan(baseState.mood.vulnerability);
    expect(afterExtremePos.vulnerability).toBeLessThan(0.9);

    // 单次极端负向/冒犯输入：平滑下探但绝不一步拉满至 -1
    const afterExtremeNeg = updateMood(
      baseState,
      { valenceDelta: -10, arousalDelta: 5, isOffended: true },
      { currentDate: now },
    );
    expect(afterExtremeNeg.valence).toBeCloseTo(-DEFAULT_DAMPING_ALPHA, 5);
    expect(afterExtremeNeg.valence).toBeGreaterThan(-0.9);
    expect(afterExtremeNeg.valence).toBeLessThan(0);

    // 同一中等负向/冒犯冲击下，reactivity 越高负向效价与唤醒度偏移越显著（连续单调）
    const lowReactState = createDefaultState({ now: now.getTime() });
    lowReactState.self_model.traits.reactivity = 0.1;
    const highReactState = createDefaultState({ now: now.getTime() });
    highReactState.self_model.traits.reactivity = 0.9;

    const delta = { valenceDelta: -0.25, arousalDelta: 0.15, isOffended: true };
    const lowReactMood = updateMood(lowReactState, delta, { currentDate: now });
    const highReactMood = updateMood(highReactState, delta, { currentDate: now });

    expect(highReactMood.valence).toBeLessThan(lowReactMood.valence);
    expect(highReactMood.arousal).toBeGreaterThan(lowReactMood.arousal);
  });

  it('applyTimeDecay 与 calculateInhibitionThreshold 应正确处理时间稳态衰减与极端边界裁剪', () => {
    const startMs = Date.UTC(2026, 4, 10, 12, 0, 0);
    const stressedMood = {
      valence: -0.9,
      arousal: 0.95,
      vulnerability: 0.9,
      baselineValence: 0.1,
      baselineArousal: 0.3,
      lastUpdatedAt: startMs,
      lastInhibitionThreshold: 0.2,
    };

    const decayed0 = applyTimeDecay(stressedMood, -5);
    expect(decayed0.valence).toBe(-0.9);

    const decayed4h = applyTimeDecay(stressedMood, 4);
    const decayed24h = applyTimeDecay(stressedMood, 24);
    const decayedInf = applyTimeDecay(stressedMood, Infinity);

    expect(decayed4h.valence).toBeGreaterThan(stressedMood.valence);
    expect(decayed24h.valence).toBeGreaterThan(decayed4h.valence);
    expect(decayedInf.valence).toBeCloseTo(0.1, 6);
    expect(decayedInf.arousal).toBeCloseTo(0.3, 6);
    expect(decayedInf.vulnerability).toBeCloseTo(VULNERABILITY_BASELINE, 6);

    // 抑制阈值严格裁剪在 [0.05, 0.98]
    const openState = createDefaultState({ now: startMs });
    openState.self_model.traits = { warmth: 1, reactivity: 0.5, dominance: 0.5, guard: 0 };
    openState.mood.vulnerability = 1;
    openState.mood.arousal = 1;
    const minInhib = calculateInhibitionThreshold(openState, new Date(2026, 4, 11, 2, 0, 0));
    expect(minInhib.inhibitionThreshold).toBeGreaterThanOrEqual(INHIBITION_BOUNDS.min);
    expect(minInhib.inhibitionThreshold).toBeLessThanOrEqual(INHIBITION_BOUNDS.max);
  });
});

describe('Phase 1: 通用连续人际力学涌现验证（场景 4~8 及泛化验证）', () => {
  it('场景 4（涌现 1 — 高冷补偿）：user.warmth=0.15 + self.approachIntent=0.8 -> 涌现高 approachEffort 与高 shortReplyTolerance', () => {
    const state = createDefaultState();
    state.user_model.traits.warmth = 0.15;
    state.self_model.approachIntent = 0.8;

    const warmUserControl = createDefaultState();
    warmUserControl.user_model.traits.warmth = 0.85;
    warmUserControl.self_model.approachIntent = 0.8;

    const distancingControl = createDefaultState();
    distancingControl.user_model.traits.warmth = 0.15;
    distancingControl.self_model.approachIntent = -0.8;

    const result = computeInteractionStance(state);
    const warmUserRes = computeInteractionStance(warmUserControl);
    const distancingRes = computeInteractionStance(distancingControl);

    expect(result.stanceVector.approachEffort).toBeGreaterThanOrEqual(0.7);
    expect(result.stanceVector.shortReplyTolerance).toBeGreaterThanOrEqual(0.7);

    // 对方越冷淡且我方越想主动亲近时，补偿度与简短回复容忍度显著高于对照组
    expect(result.stanceVector.approachEffort).toBeGreaterThan(
      warmUserRes.stanceVector.approachEffort,
    );
    expect(result.stanceVector.shortReplyTolerance).toBeGreaterThan(
      warmUserRes.stanceVector.shortReplyTolerance,
    );
    expect(result.stanceVector.approachEffort).toBeGreaterThan(
      distancingRes.stanceVector.approachEffort,
    );
    expect(result.guidanceLines.length).toBeGreaterThan(0);
    expect(result.guidanceLines.length).toBeLessThanOrEqual(4);
  });

  it('场景 5（涌现 2 — 易怒/敏感避险）：user.reactivity=0.85 -> 涌现高 cautionLevel', () => {
    const reactiveUserState = createDefaultState();
    reactiveUserState.relationship.intimacy = 0.5;
    reactiveUserState.user_model.traits.reactivity = 0.85;

    const calmUserState = createDefaultState();
    calmUserState.relationship.intimacy = 0.5;
    calmUserState.user_model.traits.reactivity = 0.15;

    const strangerReactiveState = createDefaultState();
    strangerReactiveState.relationship.intimacy = 0.05;
    strangerReactiveState.user_model.traits.reactivity = 0.85;

    const reactiveRes = computeInteractionStance(reactiveUserState);
    const calmRes = computeInteractionStance(calmUserState);
    const strangerRes = computeInteractionStance(strangerReactiveState);

    expect(reactiveRes.stanceVector.cautionLevel).toBeGreaterThanOrEqual(0.65);
    expect(reactiveRes.stanceVector.cautionLevel).toBeGreaterThan(
      calmRes.stanceVector.cautionLevel + 0.25,
    );
    // 亲密度越低（刚认识）进一步推高谨慎度
    expect(strangerRes.stanceVector.cautionLevel).toBeGreaterThan(
      reactiveRes.stanceVector.cautionLevel,
    );
    expect(reactiveRes.guidanceLines.some((line) => /敏感|分寸|摩擦|雷区/.test(line))).toBe(true);
  });

  it('场景 6（涌现 3 — 双高冷僵局）：双方 warmth=0.15 -> 涌现高 deadlockRisk', () => {
    const dualColdState = createDefaultState();
    dualColdState.self_model.traits.warmth = 0.15;
    dualColdState.user_model.traits.warmth = 0.15;

    const oneWarmState = createDefaultState();
    oneWarmState.self_model.traits.warmth = 0.85;
    oneWarmState.user_model.traits.warmth = 0.15;

    const dualWarmState = createDefaultState();
    dualWarmState.self_model.traits.warmth = 0.85;
    dualWarmState.user_model.traits.warmth = 0.85;

    const dualColdRes = computeInteractionStance(dualColdState);
    const oneWarmRes = computeInteractionStance(oneWarmState);
    const dualWarmRes = computeInteractionStance(dualWarmState);

    expect(dualColdRes.stanceVector.deadlockRisk).toBeGreaterThanOrEqual(0.65);
    expect(dualColdRes.stanceVector.deadlockRisk).toBeGreaterThan(
      oneWarmRes.stanceVector.deadlockRisk + 0.3,
    );
    expect(dualColdRes.stanceVector.deadlockRisk).toBeGreaterThan(
      dualWarmRes.stanceVector.deadlockRisk + 0.5,
    );
    expect(dualColdRes.guidanceLines.some((line) => /僵局|冷场|破冰/.test(line))).toBe(true);
  });

  it('场景 7（涌现 4 — 易怒自知）：self.reactivity=0.85 + userCaution=0.8 -> 归因自动指向自身敏感/易怒特质', () => {
    const state = createDefaultState();
    state.self_model.traits.reactivity = 0.85;
    state.self_model.selfAwareness = '知道自己有时脾气来得快';

    const signals = {
      userWarmth: 0.45,
      userCaution: 0.8,
      friction: 0.25,
      encouragement: 0.1,
    };

    const attribution = computeSelfAttribution(state.self_model, signals);
    expect(attribution.triggered).toBe(true);
    expect(attribution.dominantAxis).toBe('reactivity');
    expect(attribution.deviation).toBeCloseTo(0.35, 6);
    expect(attribution.label).toMatch(/敏感|易怒/);
    expect(attribution.description).toMatch(/敏感|易怒|急躁/);
    expect(attribution.description).toContain('知道自己有时脾气来得快');

    const stance = computeInteractionStance(state, signals);
    expect(stance.selfAttribution.dominantAxis).toBe('reactivity');
    expect(stance.guidanceLines[0]).toContain(attribution.label);
  });

  it('场景 8（涌现 5 — 泛化加测：高冷劝退自知）：self.warmth=0.1 + userWarmth=0.15 + userCaution=0.75 -> 自动归因指向自身疏离冷淡', () => {
    const state = createDefaultState();
    state.self_model.traits.warmth = 0.1;
    state.self_model.selfAwareness = '习惯保持距离不怎么主动寒暄';

    const signals = {
      userWarmth: 0.15,
      userCaution: 0.75,
      friction: 0.15,
      encouragement: 0.05,
    };

    const attribution = computeSelfAttribution(state.self_model, signals);
    expect(attribution.triggered).toBe(true);
    expect(attribution.dominantAxis).toBe('warmth');
    expect(attribution.deviation).toBeCloseTo(-0.4, 6);
    expect(attribution.label).toMatch(/疏离|冷淡/);
    expect(attribution.description).toMatch(/冷淡|疏离|缺乏温度/);
    expect(attribution.description).toContain('习惯保持距离不怎么主动寒暄');

    const stance = computeInteractionStance(state, signals);
    expect(stance.selfAttribution.dominantAxis).toBe('warmth');
    expect(stance.guidanceLines.some((line) => /疏离|冷淡/.test(line))).toBe(true);
  });

  it('正交轴泛化扩展：dominance 与 guard 极端偏离同样无需特判即可触发对应自知归因，且主导张力随 dominance 与 friction 连续上升', () => {
    const dominantSelf = createDefaultState().self_model;
    dominantSelf.traits.dominance = 0.92;
    const domAttr = computeSelfAttribution(dominantSelf, { userCaution: 0.82, userWarmth: 0.35 });
    expect(domAttr.triggered).toBe(true);
    expect(domAttr.dominantAxis).toBe('dominance');

    const guardedSelf = createDefaultState().self_model;
    guardedSelf.traits.guard = 0.92;
    const guardAttr = computeSelfAttribution(guardedSelf, { userCaution: 0.72, userWarmth: 0.2 });
    expect(guardAttr.triggered).toBe(true);
    expect(guardAttr.dominantAxis).toBe('guard');

    // 中庸性格（四轴均为 0.5）不应虚假归因
    const balancedSelf = createDefaultState().self_model;
    const noAttr = computeSelfAttribution(balancedSelf, { userCaution: 0.85, userWarmth: 0.1 });
    expect(noAttr.triggered).toBe(false);
    expect(noAttr.dominantAxis).toBeNull();

    // powerTension 连续耦合 self.dominance * user.dominance * (0.5 + friction)
    const clashState = createDefaultState();
    clashState.self_model.traits.dominance = 0.9;
    clashState.user_model.traits.dominance = 0.9;
    const lowFriction = computeInteractionStance(clashState, { friction: 0.1 });
    const highFriction = computeInteractionStance(clashState, { friction: 0.8 });
    expect(highFriction.stanceVector.powerTension).toBeGreaterThan(
      lowFriction.stanceVector.powerTension,
    );
    expect(highFriction.stanceVector.powerTension).toBeGreaterThanOrEqual(0.75);
  });

  it('estimateFallbackSignals 应结合消息长度、标点韵律与角色 triggers 给出稳定合法的 [0, 1] 降级估算', () => {
    const userModel = createDefaultState().user_model;
    userModel.triggers.landmines = ['deadline', '爽约'];
    userModel.triggers.soothers = ['热可可', '散步'];

    const warmMsg = estimateFallbackSignals(
      '今天忙完啦~ 要不要一起去散步喝杯热可可呀！😊',
      userModel,
    );
    const terseMsg = estimateFallbackSignals('嗯。', userModel);
    const landmineMsg = estimateFallbackSignals('你又爽约了？！deadline 都要到了！！', userModel);
    const emptyMsg = estimateFallbackSignals('', userModel);

    for (const sig of [warmMsg, terseMsg, landmineMsg, emptyMsg]) {
      for (const key of ['userWarmth', 'userCaution', 'friction', 'encouragement']) {
        expect(sig[key]).toBeGreaterThanOrEqual(0);
        expect(sig[key]).toBeLessThanOrEqual(1);
      }
      expect(sig.emotionalSupply).toBeGreaterThanOrEqual(-1);
      expect(sig.emotionalSupply).toBeLessThanOrEqual(1);
    }

    expect(warmMsg.userWarmth).toBeGreaterThan(terseMsg.userWarmth);
    expect(warmMsg.encouragement).toBeGreaterThan(terseMsg.encouragement);
    expect(terseMsg.userCaution).toBeGreaterThan(warmMsg.userCaution);
    expect(landmineMsg.friction).toBeGreaterThan(warmMsg.friction + 0.4);
    expect(landmineMsg.userWarmth).toBeLessThan(warmMsg.userWarmth);
  });
});
