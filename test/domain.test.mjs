import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  normalizeEnvelope, annotateContactCycles, evaluateWaveform, evaluateGap,
  evaluateLeafTrial, assessSharedCloseEvent, verifiableCloseOrder,
  reviewPairedSequence, ISSUE,
} from '../src/evidence.mjs';
import { deriveConfig, loadContract, segmentDefinitions } from '../src/contract.mjs';
import { planKitAllocation, buildHandoverBoard } from '../src/planning.mjs';

const contract = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const cfg = deriveConfig(contract);

function env(device, boot, index, kind, body, at = index) {
  return { device, at, boot, index, kind, body };
}
const norm = (e) => normalizeEnvelope(e);
const contacts = (leaf, items, device = 'legacy', boot = 2) =>
  items.map(([count, engaged, at, bodyBoot = 6]) =>
    norm(env(device, boot, Math.floor(Math.random() * 1e9), 'contact', { leaf, boot: bodyBoot, count, engaged, at }, at)));
const angles = (leaf, run, samples, device = 'modern', boot = 3) =>
  samples.map(([deg, direction, at]) =>
    norm(env(device, boot, Math.floor(Math.random() * 1e9), 'angle', { leaf, boot: 2, run, deg, direction, at }, at)));
const gaps = (leaf, run, readings, device = 'gap', boot = 5) =>
  readings.map(([range, physicalAt, kit = 'uk2']) =>
    norm(env(device, boot, Math.floor(Math.random() * 1e9), 'gap', { kit, leaf, run, range, physicalAt }, physicalAt)));
const mount = (leaf, hinge, device = 'hinge', boot = 4, at = 3) =>
  norm(env(device, boot, 1, 'mount', { leaf, hinge, physicalAt: at }, at));

test('契约参数被完整解释：时长分解、拓扑、阈值与排程锚点', () => {
  assert.equal(cfg.kit.count, 1);
  assert.equal(cfg.kit.mountTicks + cfg.kit.pairMeasureTicks, cfg.alternatives.pairedDurationTicks);
  assert.equal(cfg.kit.mountTicks + cfg.kit.oneMeasureTicks, cfg.alternatives.singleDurationTicks);
  assert.deepEqual(cfg.topology.east, ['a1', 'a2']);
  assert.equal(cfg.topology.standalone, 'b9');
  assert.deepEqual(cfg.topology.independentlyVerified, ['a1']);
  assert.equal(cfg.rebound.materialReboundDeg, 0.8);
  assert.equal(cfg.rebound.observationMs, 350);
  assert.equal(cfg.handoff.receiveAtTick, 43);
  assert.equal(cfg.handoff.lateUntilTick, 57);
  assert.equal(cfg.alternatives.freeFromTick + cfg.alternatives.pairedDurationTicks + cfg.alternatives.singleDurationTicks, 57);
  const segs = segmentDefinitions(cfg);
  assert.deepEqual(segs.paired.requires, ['a1', 'a2']);
  assert.deepEqual(segs.single.requires, ['b9']);
});

test('循环号 65535→0 识别为 uint16 回绕；跨代次重用识别为重启重用', () => {
  const seeded = [
    norm(env('legacy', 2, 1, 'contact', { leaf: 'a2', boot: 6, count: 65535, engaged: true, at: 6 }, 6)),
    norm(env('legacy', 2, 2, 'contact', { leaf: 'a2', boot: 6, count: 0, engaged: false, at: 7 }, 7)),
  ];
  const r1 = annotateContactCycles(seeded);
  assert.ok(r1.notes.some((n) => n.code === 'COUNT_WRAP_UINT16'));
  assert.equal(seeded[1].countWrap, true);

  // 本地重启：外层 boot 2→3、index 重算；上一代末循环号 11，新一代又从 1 起（重用）。
  const rebooted = [
    norm(env('legacy', 2, 10, 'contact', { leaf: 'a2', boot: 6, count: 10, engaged: true, at: 90 }, 90)),
    norm(env('legacy', 2, 11, 'contact', { leaf: 'a2', boot: 6, count: 11, engaged: false, at: 91 }, 91)),
    norm(env('legacy', 3, 1, 'contact', { leaf: 'a2', boot: 6, count: 1, engaged: true, at: 100 }, 100)),
    norm(env('legacy', 3, 2, 'contact', { leaf: 'a2', boot: 6, count: 2, engaged: false, at: 101 }, 101)),
  ];
  const r2 = annotateContactCycles(rebooted);
  assert.ok(r2.notes.some((n) => n.code === ISSUE.CYCLE_REUSE), r2.notes.map((n) => n.code).join(','));
  // 事件身份稳定为 device#boot#index，不会因 count 重用而合并。
  assert.match(rebooted[2].id, /^legacy#b3#i1$/);
  assert.match(rebooted[0].id, /^legacy#b2#i10$/);
});

test('磁接点吸合 alone 不能证明最终位置（CONTACT_ONLY 阻断）', () => {
  const ev = evaluateLeafTrial({
    leaf: 'a2', mountRec: mount('a2', 'right'),
    contacts: contacts('a2', [[10, true, 400]]),
    angleSamples: [], gapRecs: [], cfg,
  });
  assert.equal(ev.accepted, false);
  assert.ok(ev.blockers.includes(ISSUE.CONTACT_ONLY));
  assert.ok(ev.blockers.includes(ISSUE.WAVEFORM_UNSTABLE));
  assert.ok(ev.blockers.includes(ISSUE.INSUFFICIENT_EVIDENCE));
});

test('材料回弹阈值 0.8°：1.2° 判故障，0.3° 为可收敛微抖', () => {
  const bad = evaluateWaveform(angles('a2', 'q4', [[1.2, 'rebound', 520]]), cfg);
  assert.equal(bad.materialRebounds.length, 1);
  assert.equal(bad.materialRebounds[0].magnitude, 1.2);
  const mild = evaluateWaveform(angles('b9', 'q8', [[0.3, 'rebound', 640], [0.1, 'return', 900], [0.0, 'return', 1300], [0.0, 'return', 1700]]), cfg);
  assert.equal(mild.materialRebounds.length, 0);
});

test('末段稳定必须在 350ms 观察窗内保持近零，单点终点不算停稳', () => {
  const tooShort = evaluateWaveform(angles('x', 'r', [
    [2.0, 'return', 100], [0.5, 'return', 500], [0.1, 'return', 900], [0.0, 'return', 1000],
  ]), cfg); // 稳定后缀 900→1000 仅 100ms
  assert.equal(tooShort.settled, false);
  const stable = evaluateWaveform(angles('x', 'r', [
    [6.0, 'return', 120], [1.5, 'return', 400], [0.12, 'return', 720],
    [0.0, 'return', 900], [0.0, 'return', 1100],
  ]), cfg); // 720→1100 = 380ms
  assert.equal(stable.settled, true);
  assert.ok(stable.stableForMs >= 350);
  const single = evaluateWaveform(angles('b9', 'q6', [[2.8, 'return', 11]]), cfg);
  assert.equal(single.settled, false);
  assert.equal(single.sufficient, false);
});

test('门缝区间分级与声明范围：宽区间不能证明终位，细区间可以', () => {
  const wide = evaluateGap(gaps('a2', 'q4', [[[0.4, 1.4], 15]]), cfg);
  assert.equal(wide.best.withinDeclared, true);
  assert.equal(wide.best.grade, 'wide-range');
  assert.equal(wide.provesFinalStop, false);
  const seededFine = evaluateGap(gaps('b9', 'q6', [[[0.6, 0.9], 29]]), cfg);
  assert.equal(seededFine.best.width, 0.3);
  assert.equal(seededFine.provesFinalStop, true); // 宽度恰好等于细测阈值
  const finer = evaluateGap(gaps('b9', 'q8', [[[0.55, 0.72], 1200], [[0.58, 0.7], 1400]]), cfg);
  assert.equal(finer.best.width, 0.12);
  assert.equal(finer.provesFinalStop, true);
  const out = evaluateGap(gaps('x', 'r', [[[1.5, 2.2], 10]]), cfg);
  assert.equal(out.best.withinDeclared, false);
});

test('方向三源一致：mount 方向必须佐证组内左右顺序；回弹与宽缝互相印证', () => {
  const ok = evaluateLeafTrial({
    leaf: 'a2', mountRec: mount('a2', 'right'),
    contacts: contacts('a2', [[12, true, 430]]),
    angleSamples: angles('a2', 'q7', [[6, 'return', 120], [1.5, 'return', 400], [0.12, 'return', 720], [0, 'return', 900], [0, 'return', 1100]]),
    gapRecs: gaps('a2', 'q7', [[[0.5, 0.8], 1200]]), cfg,
  });
  assert.equal(ok.accepted, true, JSON.stringify(ok.blockers));
  assert.ok(ok.direction.ok);

  const mismatch = evaluateLeafTrial({
    leaf: 'a2', mountRec: mount('a2', 'left'), // 契约顺序推定 a2=right
    contacts: [], angleSamples: [], gapRecs: [], cfg,
  });
  assert.ok(mismatch.blockers.includes(ISSUE.ORDER_NOT_CORROBORATED));

  const reboundWide = evaluateLeafTrial({
    leaf: 'a2', mountRec: mount('a2', 'right'),
    contacts: contacts('a2', [[21, true, 430], [22, false, 560]]),
    angleSamples: angles('a2', 'q4', [[1.6, 'rebound', 520], [1.2, 'rebound', 600]]),
    gapRecs: gaps('a2', 'q4', [[[0.4, 1.4], 1250]]), cfg,
  });
  assert.ok(reboundWide.blockers.includes(ISSUE.MATERIAL_REBOUND));
  assert.ok(reboundWide.blockers.includes(ISSUE.CONTACT_DROPPED));
  // 回弹+宽缝的方向交叉检查本身是“一致印证”，问题在故障而非方向矛盾。
  assert.ok(reboundWide.direction.checks.some((c) => c.code === 'ANGLE_GAP_CORROBORATE_REBOUND' && c.ok));
});

test('同闭合事件可信度以 350ms 同步开始与独立回读为界', () => {
  const cred = assessSharedCloseEvent({ attemptId: 'P1', starts: [{ leaf: 'a1', startMs: 0 }, { leaf: 'a2', startMs: 120 }], correlated: true, independentReadbacks: 3, cfg });
  assert.equal(cred.credible, true);
  assert.equal(cred.startDeltaMs, 120);
  const tooFar = assessSharedCloseEvent({ attemptId: 'P2', starts: [{ leaf: 'a1', startMs: 0 }, { leaf: 'a2', startMs: 400 }], correlated: true, independentReadbacks: 3, cfg });
  assert.equal(tooFar.credible, false);
  const noStarts = assessSharedCloseEvent({ attemptId: 'P3', starts: [], correlated: false, independentReadbacks: 1, cfg });
  assert.equal(noStarts.credible, false);
});

test('不知道先关哪面时给出可核实范围与独立证据；稀疏证据给不出紧范围', () => {
  const tight = verifiableCloseOrder([
    { leaf: 'a1', side: 'left', motionStartMs: 1000, seatMs: 2200, evidence: [{ sourceDevice: 'modern', kind: 'angle', atMs: 1120 }] },
    { leaf: 'a2', side: 'right', motionStartMs: 1060, seatMs: 2200, evidence: [{ sourceDevice: 'modern', kind: 'angle', atMs: 1180 }, { sourceDevice: 'gap', kind: 'gap', atMs: 2200 }] },
  ], cfg);
  assert.equal(tight.order, 'unknown');
  assert.ok(tight.range.tightEnough);
  assert.equal(tight.independentEvidence.length, 3);
  assert.match(tight.directive, /同步开始/);

  const sparse = verifiableCloseOrder([
    { leaf: 'a1', side: 'left', motionStartMs: null, seatMs: null, evidence: [] },
    { leaf: 'a2', side: 'right', motionStartMs: 6, seatMs: 29, evidence: [{ sourceDevice: 'legacy', kind: 'contact', atMs: 6 }] },
  ], cfg);
  assert.equal(sparse.order, 'unknown');
  assert.equal(sparse.range.tightEnough, false);
});

test('成组复核：合测共享窗内的回弹/断接使整组判干涉，单测通过不能拼出通过', () => {
  const a1 = evaluateLeafTrial({
    leaf: 'a1', mountRec: mount('a1', 'left', 'hinge', 4, 20),
    contacts: contacts('a1', [[11, true, 430]]),
    angleSamples: angles('a1', 'Q', [[6, 'return', 120], [1.5, 'return', 400], [0.12, 'return', 720], [0, 'return', 900], [0, 'return', 1100]]),
    gapRecs: gaps('a1', 'Q', [[[0.52, 0.78], 1200]]), cfg,
  });
  const a2 = evaluateLeafTrial({
    leaf: 'a2', mountRec: mount('a2', 'right'),
    contacts: contacts('a2', [[21, true, 430], [22, false, 560], [23, true, 900]]),
    angleSamples: angles('a2', 'Q', [[1.6, 'rebound', 520], [1.2, 'rebound', 600], [0, 'return', 1300], [0, 'return', 1500]]),
    gapRecs: gaps('a2', 'Q', [[[0.4, 1.4], 1250]]), cfg,
  });
  const shared = assessSharedCloseEvent({ attemptId: 'Q', starts: [{ leaf: 'a1', startMs: 0 }, { leaf: 'a2', startMs: 0 }], correlated: true, independentReadbacks: 4, cfg });
  const review = reviewPairedSequence({
    attemptId: 'Q', members: ['a1', 'a2'],
    memberEvaluations: new Map([['a1', a1], ['a2', a2]]), shared, cfg,
  });
  assert.equal(review.verdict, 'interference-detected');
  assert.ok(review.interference.some((i) => i.leaf === 'a2'));
  assert.equal(review.acceptanceTargets.includes('a1'), true);
  assert.equal(review.acceptanceTargets.includes('a2'), false);
});

test('排程：唯一套件串行无重叠，A/B 两方案的接管 ETA 与合同模板正确', () => {
  const planA = planKitAllocation(contract, { choice: 'paired', nowTick: 43 });
  assert.equal(planA.kit.count, 1);
  assert.equal(planA.first.key, 'paired-interference');
  assert.equal(planA.queued.key, 'single-fine-stop');
  assert.equal(planA.first.endTick, planA.queued.startTick); // 释放即接管，无并行
  assert.equal(planA.takeover.kitReleasedAtTick, planA.first.endTick);
  assert.equal(planA.canonical.endTick, 57);
  assert.equal(planA.canonical.endsAtLateUntil, true);
  assert.equal(planA.segments[0].durationTicks, 19);
  assert.equal(planA.segments[1].durationTicks, 18);

  const planB = planKitAllocation(contract, { choice: 'single', nowTick: 43 });
  assert.equal(planB.first.key, 'single-fine-stop');
  assert.equal(planB.queued.key, 'paired-interference');
  assert.equal(planB.first.endTick, planB.queued.startTick);
  assert.match(planB.consequence, /a2/); // B 方案后果点名未核验的 a2
  assert.match(planA.consequence, /b9/);  // A 方案后果点名新件 b9 仅宽观测

  // 从领取时刻 43 实时锚定：首段也占用 18/19，第二段 ETA 可算。
  assert.equal(planA.live.startTick, 43);
  assert.equal(planA.live.serialEndTick, 43 + 19 + 18);
});

test('交班看板包含已交范围、设备清单与接管信息', () => {
  const state = {
    id: 'WO-T', floor: 'f', claim: { team: 't', operator: 'o', atTick: 43 },
    addresses: { devices: { legacy: { mode: 'line', port: 1 }, modern: { mode: 'binary', port: 2 }, hinge: { mode: 'udp', port: 3 }, gap: { mode: 'line', port: 4 }, handover: { mode: 'binary', port: 5 } } },
    leaves: {
      a1: { id: 'a1', setId: 'east', role: 'r', side: 'left', mount: { device: 'hinge', hinge: 'left', sceneAt: 20, transportBoot: 4 }, installRevision: 0, status: 'signed-off', signoff: { ticket: 'h2', team: 'y2', stage: 'received', atScene: 18, sourceDevice: 'handover' }, acceptance: null, latestGrade: null, directives: [] },
      a2: { id: 'a2', setId: 'east', role: 'r', side: 'right', mount: { device: 'hinge', hinge: 'right', sceneAt: 3, transportBoot: 4 }, installRevision: 0, status: 'evidence-pending', signoff: null, acceptance: null, latestGrade: 'wide-range', directives: [{ code: 'PAIRED_DIRECTED_RETEST', open: true, leaf: 'a2', target: 'q4', direction: 'right', reason: 'r', required: 'd' }] },
      b9: { id: 'b9', setId: 'new', role: 'r', side: null, mount: null, installRevision: 0, status: 'evidence-pending', signoff: null, acceptance: null, latestGrade: null, directives: [] },
    },
    audit: [],
  };
  const board = buildHandoverBoard(contract, state, planKitAllocation(contract, { choice: 'paired' }));
  assert.equal(board.handedScope.signedOff[0].id, 'a1');
  assert.equal(board.handedScope.openForEvidence.map((l) => l.id).join(','), 'a2,b9');
  assert.ok(board.equipment.some((e) => e.id === 'gap' && e.portable));
  assert.equal(board.equipment.length, 5);
  assert.ok(board.allocation.takeover.earliestResultAtTick > board.allocation.first.endTick);
  assert.ok(board.directives.some((d) => d.leaf === 'a2' && d.code === 'PAIRED_DIRECTED_RETEST'));
});
