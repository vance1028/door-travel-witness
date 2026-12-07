import { deriveConfig } from './contract.mjs';

/**
 * TrialRunner —— 把“实际行程试验”编排成台架上真实收发的本地合成来件序列。
 *
 * 它不做判读（判读在 evidence.mjs 纯函数里），只负责按现场契约的字段形状，
 * 通过控制端 advance/inject 让 legacy/modern/hinge/gap 设备产生：
 *   关门命令（带 id 回执与控制端 commands 留痕）→ 磁接点 → 角度曲线 → 门缝区间
 * 每一步都推进台架整数时钟并记录 scene tick，保证“尝试开始时间和结果阶段都追得到”。
 *
 * 三种合门脚本：
 *   clean           同步开始、回程收敛、无材料回弹、细门缝 → 可证明合测无干涉；
 *   interference    同步但 a2 到位前被推：材料回弹 + 接点断开 + 宽缝，两接点曾都吸合；
 *   unknown-order   不发可关联的同步开始命令，只留独立设备时间戳 → 只能给可核实范围。
 */

export const COMMAND_CHANNEL = {
  a1: 'legacy',
  a2: 'legacy',
  b9: 'modern',
};

/** 构造一条待注入步骤：fieldAt 是 body 内的现场毫秒时间。 */
function step(device, kind, body, fieldAt) {
  return { device, kind, body, fieldAt };
}

function angleSteps(leaf, run, samples, timeOf) {
  return samples.map((s) => step('modern', 'angle',
    { leaf, boot: 2, run, deg: s.deg, direction: s.direction, at: timeOf(s.f) }, timeOf(s.f)));
}

function contactSteps(leaf, items, timeOf) {
  return items.map((c) => step('legacy', 'contact',
    { leaf, boot: 6, count: c.count, engaged: c.engaged, at: timeOf(c.f) }, timeOf(c.f)));
}

function gapSteps(leaf, run, readings, timeOf, kit = 'uk2') {
  return readings.map((r) => step('gap', 'gap',
    { kit, leaf, run, range: r.range, physicalAt: timeOf(r.f) }, timeOf(r.f)));
}

/** 执行东组 a1+a2 合门序列脚本，命令开始时间写入 attempt.starts 供同事件可信度评估。 */
export async function scriptPaired(svc, attempt, scenario) {
  const cfg = deriveConfig(svc.contract);
  const east = cfg.topology.east;
  const t0 = attempt.sceneStartTick;
  const baseMs = attempt.baseMs;
  let off = 1;
  const withTick = (s) => ({ ...s, atTick: t0 + off++ });
  const timeOf = (leafIndex) => (f) => baseMs + leafIndex * 200 + f;

  attempt.commands = [];
  attempt.starts = [];
  attempt.scenario = scenario;

  // —— 尝试开始：已知顺序场景下发两路关门命令并留回执（控制端 commands 也可查）——
  if (scenario !== 'unknown-order') {
    const stagger = scenario === 'interference' ? 0 : 120; // fieldMs，落在 maxCloseUnknownMs=350 内
    for (let i = 0; i < east.length; i += 1) {
      const leaf = east[i];
      await svc.advanceTo(t0 + i);
      const startMs = baseMs + i * stagger;
      const cmdId = `cmd-${attempt.id}-${leaf}`;
      const channel = COMMAND_CHANNEL[leaf] ?? 'legacy';
      let receipt = null;
      let error = null;
      try {
        receipt = await svc.gateway.request(channel, {
          op: 'close', id: cmdId, leaf, attempt: attempt.id, closeAtMs: startMs,
        });
      } catch (err) {
        error = err.message;
      }
      attempt.commands.push({
        id: cmdId, leaf, device: channel,
        sentTick: t0 + i, sentAtMs: startMs,
        receiptType: receipt?.type ?? null,
        receiptBoot: receipt?.boot ?? null,
        receiptAtScene: receipt?.at ?? null,
        error,
        status: error ? 'lost' : 'received',
      });
      attempt.starts.push({ leaf, startMs });
    }
  }

  const rawSteps = [];

  // —— a1（相邻左门，已有实物签收；本次作为合门序列参与者与独立旁证）——
  {
    const t = timeOf(0);
    const leaf = east[0];
    rawSteps.push(...contactSteps(leaf, [{ f: 430, count: 11, engaged: true }], t));
    rawSteps.push(...angleSteps(leaf, attempt.id, [
      { f: 120, deg: 6.0, direction: 'return' },
      { f: 260, deg: 3.4, direction: 'return' },
      { f: 400, deg: 1.5, direction: 'return' },
      { f: 560, deg: 0.5, direction: 'return' },
      { f: 720, deg: 0.12, direction: 'return' },
      { f: 900, deg: 0.0, direction: 'return' },
      { f: 1100, deg: 0.0, direction: 'return' },
    ], t));
    rawSteps.push(...gapSteps(leaf, attempt.id, [{ f: 1200, range: [0.52, 0.78] }], t));
  }

  // —— a2（右铰链，原序列未核验的一扇；三种场景在这里分叉）——
  {
    const t = timeOf(1);
    const leaf = east[1];
    if (scenario === 'interference') {
      // 两个接点都曾吸合“过关”，但 a2 到位前被推：接点断开 + 材料回弹 + 宽缝。
      rawSteps.push(...contactSteps(leaf, [
        { f: 430, count: 21, engaged: true },
        { f: 560, count: 22, engaged: false },
        { f: 900, count: 23, engaged: true },
      ], t));
      rawSteps.push(...angleSteps(leaf, attempt.id, [
        { f: 120, deg: 6.0, direction: 'return' },
        { f: 260, deg: 3.4, direction: 'return' },
        { f: 400, deg: 1.5, direction: 'return' },
        { f: 520, deg: 1.6, direction: 'rebound' },
        { f: 600, deg: 1.2, direction: 'rebound' },
        { f: 760, deg: 1.4, direction: 'return' },
        { f: 920, deg: 0.6, direction: 'return' },
        { f: 1100, deg: 0.12, direction: 'return' },
        { f: 1300, deg: 0.0, direction: 'return' },
        { f: 1500, deg: 0.0, direction: 'return' },
      ], t));
      rawSteps.push(...gapSteps(leaf, attempt.id, [{ f: 1250, range: [0.4, 1.4] }], t));
    } else {
      // clean 与 unknown-order 的物理波形都干净；区别只在命令关联/顺序可追溯性。
      const skew = scenario === 'unknown-order' ? 60 : 0;
      rawSteps.push(...contactSteps(leaf, [{ f: 430 + skew, count: 12, engaged: true }], t));
      rawSteps.push(...angleSteps(leaf, attempt.id, [
        { f: 120 + skew, deg: 6.0, direction: 'return' },
        { f: 260 + skew, deg: 3.4, direction: 'return' },
        { f: 400 + skew, deg: 1.5, direction: 'return' },
        { f: 560 + skew, deg: 0.5, direction: 'return' },
        { f: 720 + skew, deg: 0.12, direction: 'return' },
        { f: 900 + skew, deg: 0.0, direction: 'return' },
        { f: 1100 + skew, deg: 0.0, direction: 'return' },
      ], t));
      rawSteps.push(...gapSteps(leaf, attempt.id, [{ f: 1200 + skew, range: [0.5, 0.8] }], t));
    }
  }

  const stages = [];
  for (const raw of rawSteps) {
    const s = withTick(raw);
    await svc.injectEvent(s.device, s.kind, s.body, s.atTick);
    stages.push({ device: s.device, kind: s.kind, leaf: s.body.leaf, atTick: s.atTick, fieldAt: s.fieldAt });
  }
  attempt.stages = stages;
  attempt.sceneEndTick = t0 + off;
  await svc.gateway.syncAll();
  await svc.reannotate();
  return { starts: attempt.starts, stageCount: stages.length };
}

/** b9 新装机的更细单门停稳核对：更密角度曲线 + 多条细门缝 + 独立 mount 方向。 */
export async function scriptSingleFine(svc, attempt, leaf = 'b9') {
  const t0 = attempt.sceneStartTick;
  const baseMs = attempt.baseMs;
  let off = 1;
  const withTick = (s) => ({ ...s, atTick: t0 + off++ });
  const t = (f) => baseMs + f;

  attempt.commands = [];
  attempt.starts = [];
  const channel = COMMAND_CHANNEL[leaf] ?? 'modern';
  await svc.advanceTo(t0);
  const cmdId = `cmd-${attempt.id}-${leaf}`;
  let receipt = null;
  let error = null;
  try {
    receipt = await svc.gateway.request(channel, { op: 'close', id: cmdId, leaf, attempt: attempt.id, closeAtMs: t(0) });
  } catch (err) {
    error = err.message;
  }
  attempt.commands.push({
    id: cmdId, leaf, device: channel, sentTick: t0, sentAtMs: t(0),
    receiptType: receipt?.type ?? null, receiptBoot: receipt?.boot ?? null,
    receiptAtScene: receipt?.at ?? null, error, status: error ? 'lost' : 'received',
  });
  attempt.starts.push({ leaf, startMs: t(0) });

  const rawSteps = [];
  // 先补一张来自独立 hinge 设备的安装方向来件（登记新门扇的支持方向）。
  rawSteps.push(step('hinge', 'mount', { leaf, hinge: 'left', physicalAt: t(20) }, t(20)));
  // 密集回程曲线：含一次低于阈值的微小回弹(0.3°)，末段稳定跨度 > observationMs(350)。
  const samples = [
    { x: 100, deg: 3.6, direction: 'return' },
    { x: 220, deg: 2.8, direction: 'return' },
    { x: 340, deg: 1.9, direction: 'return' },
    { x: 460, deg: 1.1, direction: 'return' },
    { x: 580, deg: 0.6, direction: 'return' },
    { x: 640, deg: 0.3, direction: 'rebound' },
    { x: 700, deg: 0.3, direction: 'return' },
    { x: 820, deg: 0.12, direction: 'return' },
    { x: 960, deg: 0.05, direction: 'return' },
    { x: 1120, deg: 0.0, direction: 'return' },
    { x: 1300, deg: 0.0, direction: 'return' },
    { x: 1480, deg: 0.0, direction: 'return' },
  ];
  rawSteps.push(...angleSteps(leaf, attempt.id, samples.map((s) => ({ f: s.x, deg: s.deg, direction: s.direction })), t));
  rawSteps.push(...gapSteps(leaf, attempt.id, [
    { f: 1200, range: [0.55, 0.72] },
    { f: 1400, range: [0.58, 0.70] },
  ], t));

  const stages = [];
  for (const raw of rawSteps) {
    const s = withTick(raw);
    await svc.injectEvent(s.device, s.kind, s.body, s.atTick);
    stages.push({ device: s.device, kind: s.kind, leaf: s.body.leaf, atTick: s.atTick, fieldAt: s.fieldAt });
  }
  attempt.stages = stages;
  attempt.sceneEndTick = t0 + off;
  await svc.gateway.syncAll();
  await svc.reannotate();
  return { starts: attempt.starts, stageCount: stages.length };
}
