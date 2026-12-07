import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// 仓库根目录（src/ 的上一级）。
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_PATH = join(REPO_ROOT, 'fixtures', 'session.json');

/**
 * 读取现场契约 fixtures/session.json。
 * 该文件同时是合成台架的设备/来件脚本和本服务的参数来源：
 * parameters 中的每个数字都对应任务里的一条硬约束，业务逻辑只从这里取阈值，
 * 不在代码里另写一套魔法数字。
 */
export async function loadContract(path = FIXTURE_PATH) {
  const raw = await readFile(path, 'utf8');
  return JSON.parse(raw);
}

export function deviceById(contract, id) {
  return contract.devices.find((d) => d.id === id) ?? null;
}

/**
 * 把 parameters 整理成带语义的配置视图。
 * 时间有两个命名空间，切勿相减：
 *  - sceneTick：台架时钟（advance/to、外层 envelope.at、排程窗口），整数；
 *  - fieldMs：现场来件 body.at / physicalAt 里的毫秒波形时间（observationMs 等）。
 */
export function deriveConfig(contract) {
  const p = contract.parameters;
  const evidence = p.evidence ?? {};
  const east = [...p.set.east];
  return {
    raw: p,
    kit: {
      id: 'uk2',
      count: p.kit.count,
      slotStart: p.kit.slot[0],
      slotEnd: p.kit.slot[1],
      mountTicks: p.kit.mount,
      pairMeasureTicks: p.kit.pair,
      oneMeasureTicks: p.kit.one,
    },
    topology: {
      east,
      eastLeft: east[0],
      eastRight: east[1],
      standalone: p.set.new,
      independentlyVerified: [...p.set.verified],
    },
    rebound: {
      zeroBaselineDeg: p.rebound.min[0],
      materialReboundDeg: p.rebound.min[1],
      observationMs: p.rebound.observationMs,
      // 末段稳定判据：终端角度绝对值不超过契约 evidence.settleEpsDeg（缺省取回弹阈值 1/4）。
      settleEpsDeg: evidence.settleEpsDeg ?? p.rebound.min[1] / 4,
    },
    handoff: {
      atTick: p.handoff.at,
      receiveAtTick: p.receiveAt,
      acceptPart: p.handoff.acceptPart === true,
      lateUntilTick: p.handoff.lateUntil,
      receivingTeam: '本班验收组',
    },
    limits: {
      pairedRequires: [...p.limits.pairedTrialRequires],
      standaloneRequires: [...p.limits.standaloneRequires],
      maxCloseUnknownMs: p.limits.maxCloseUnknownMs,
    },
    alternatives: {
      freeFromTick: p.alternatives.freeFrom,
      pairedDurationTicks: p.alternatives.pairedDuration,
      singleDurationTicks: p.alternatives.singleDuration,
      declaredGapLowMm: p.alternatives.declaredGap[0],
      declaredGapHighMm: p.alternatives.declaredGap[1],
      declaredGap: [...p.alternatives.declaredGap],
    },
    // 细门缝读数的宽度判据：区间宽度 <= evidence.fineGapWidthMm 视为细测；否则只是范围级观测。
    fineGapWidthMm: evidence.fineGapWidthMm ?? 0.3,
  };
}

/** 两种占用唯一便携套件的作业段定义。duration 必须等于 mount + 量测，便于追溯。 */
export function segmentDefinitions(cfg) {
  return {
    paired: {
      key: 'paired-interference',
      label: '东组相邻门互相干扰复验（a1+a2 同一合门序列）',
      kind: 'paired',
      requires: [...cfg.limits.pairedRequires],
      durationTicks: cfg.alternatives.pairedDurationTicks,
      mountTicks: cfg.kit.mountTicks,
      measureTicks: cfg.kit.pairMeasureTicks,
      tradeoffIfFirst:
        '留下 a1+a2 同一合门序列的互相干扰证据；新件 b9 在本分配窗口只能拿到范围较宽的独立观测，细门稳核对排入套件释放后的接管段。',
    },
    single: {
      key: 'single-fine-stop',
      label: '新装机 b9 单门停稳细核对（贴门缝便携装置）',
      kind: 'single',
      requires: [...cfg.limits.standaloneRequires],
      durationTicks: cfg.alternatives.singleDurationTicks,
      mountTicks: cfg.kit.mountTicks,
      measureTicks: cfg.kit.oneMeasureTicks,
      tradeoffIfFirst:
        '先完整办新件 b9 的细门稳核对；原合门序列中未核验的 a2 仍须办理有明确指向（右铰链/东组/回弹 run q4）的复验。',
    },
  };
}
