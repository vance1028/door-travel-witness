import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBench } from '../tools/fixture.mjs';
import { DoorGateway } from '../src/gateway.mjs';
import { InspectionService, MemoryStore, JsonFileStore } from '../src/service.mjs';

const contract = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

async function harness({ store = new MemoryStore() } = {}) {
  const bench = await createBench(contract);
  const gateway = new DoorGateway(contract);
  await gateway.connect(bench.addresses);
  const svc = new InspectionService({ contract, gateway, store });
  svc.attach();
  return {
    contract, bench, gateway, svc, store,
    async close() { await gateway.close(); await bench.close(); },
  };
}

test('规范路径 A：领取→保留 a1 签收→合门复验通过→成组复核→套件接管 b9 细核对→全部门处置正确且门号不被重复确认消耗', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    const claimed = await h.svc.claimHandover({ team: '下一班验收组', operator: '林' });
    const b = claimed.board;
    assert.equal(b.leaves.find((l) => l.id === 'a1').status, 'signed-off');
    assert.equal(b.leaves.find((l) => l.id === 'a1').signoff.ticket, 'h2');
    assert.equal(b.leaves.find((l) => l.id === 'a2').status, 'evidence-pending');
    assert.equal(b.leaves.find((l) => l.id === 'b9').status, 'evidence-pending');
    assert.equal(h.svc.state.counters.trialSeq, 0);

    // 上一班已独立确认的 a1 重复核对两次：只留确认审计，不分配门号。
    h.svc.recordConfirmation('a1');
    h.svc.recordConfirmation('a1', { note: '领取时再核对' });
    assert.equal(h.svc.state.counters.trialSeq, 0);
    assert.equal(h.svc.state.counters.confirmationSeq, 2);

    h.svc.planKit('paired');
    const paired = await h.svc.runPairedTrial({ scenario: 'clean' });
    assert.equal(paired.evaluations.a2.accepted, true, JSON.stringify(paired.evaluations.a2.blockers));
    assert.equal(paired.evaluations.a1.accepted, true, JSON.stringify(paired.evaluations.a1.blockers));
    assert.equal(paired.attempt.shared.credible, true);
    assert.equal(paired.attempt.orderResolution, 'a1-before-a2');
    assert.ok(paired.attempt.commands.every((c) => c.status === 'received'));
    assert.equal(h.svc.state.counters.trialSeq, 1); // 只有 a2 的真实合门试验占号

    const reviewed = await h.svc.reviewGroup();
    assert.equal(reviewed.review.verdict, 'pass');
    assert.equal(h.svc.state.leaves.a2.status, 'accepted');
    assert.equal(h.svc.state.leaves.a2.acceptance.kind, 'fresh-paired-evidence');
    assert.equal(h.svc.state.leaves.a2.acceptance.reviewId, reviewed.review.id);
    // a1 维持实物签收，不被组复核重新签发。
    assert.equal(h.svc.state.leaves.a1.status, 'signed-off');
    assert.equal(h.svc.state.leaves.a1.signoff.ticket, 'h2');
    assert.equal(h.svc.state.leaves.a1.acceptance, null);
    assert.equal(h.svc.state.leaves.a1.witnessedAttempt, paired.attempt.id);

    // 套件释放后串行接管第二段：b9 细门稳。
    const fine = await h.svc.runSingleFine({ leaf: 'b9' });
    const accepted = h.svc.acceptSingleFine('b9');
    assert.equal(accepted.accepted, true, JSON.stringify(accepted.evaluation.blockers));
    assert.equal(h.svc.state.leaves.b9.status, 'accepted');
    assert.equal(h.svc.state.leaves.b9.acceptance.kind, 'fine-stop-stability');
    assert.equal(h.svc.state.counters.trialSeq, 2);

    const allocs = h.svc.state.kit.allocations;
    assert.equal(allocs.length, 2);
    assert.ok(allocs[0].endTick <= allocs[1].startTick, '两段套件占用不得重叠');
    assert.equal(allocs[0].segment, 'paired-interference');
    assert.equal(allocs[1].segment, 'single-fine-stop');

    const md = h.svc.buildReport();
    for (const token of ['h2', 'TRIAL-001', 'TRIAL-002', 'uk2', '接管', '成组复核', '已交范围', 'scene@43']) {
      assert.ok(md.includes(token), `报告应包含 ${token}`);
    }
    // 原始 8 条 + 新试验证据都在工单证据库，循环注记保留 uint16 回绕。
    assert.ok(h.svc.state.evidence.length >= 8);
    assert.ok(h.svc.state.cycleNotes.some((n) => n.code === 'COUNT_WRAP_UINT16'));
  } finally {
    await h.close();
  }
});

test('方案 B 只先办 b9：b9 完整验收，a2 仍挂明确指向的合门复验；套件接管后可补齐', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    const claimed = await h.svc.claimHandover({});
    h.svc.planKit('single');
    const fine = await h.svc.runSingleFine({ leaf: 'b9' });
    const acc = h.svc.acceptSingleFine('b9');
    assert.equal(acc.accepted, true);
    assert.equal(h.svc.state.leaves.b9.status, 'accepted');
    assert.equal(h.svc.state.counters.trialSeq, 1);

    // 此时 a2 未被本次套件段覆盖，仍是待取证且指令明确。
    assert.equal(h.svc.state.leaves.a2.status, 'evidence-pending');
    assert.ok(h.svc.state.leaves.a2.directives.some((d) => d.open && d.code === 'PAIRED_DIRECTED_RETEST'));
    const plans = claimed.plans;
    assert.equal(plans.single.first.key, 'single-fine-stop');
    assert.equal(plans.single.queued.key, 'paired-interference');
    assert.equal(plans.single.canonical.endsAtLateUntil, true);
    assert.match(plans.single.consequence, /a2/);

    // “另一段接过来”：串行执行 a2 指向复验并成组复核通过。
    const paired = await h.svc.runPairedTrial({ scenario: 'clean' });
    assert.equal(paired.evaluations.a2.accepted, true);
    const rv = await h.svc.reviewGroup();
    assert.equal(rv.review.verdict, 'pass');
    assert.equal(h.svc.state.leaves.a2.status, 'accepted');
    assert.equal(h.svc.state.counters.trialSeq, 2);
  } finally {
    await h.close();
  }
});

test('方案 A 只先办合门：a2 凭同序列证据闭环，b9 本窗口仍待细查且套件接管时刻明确', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    const claimed = await h.svc.claimHandover({});
    const plan = h.svc.planKit('paired');
    assert.equal(plan.first.key, 'paired-interference');
    assert.equal(plan.queued.key, 'single-fine-stop');
    assert.equal(plan.takeover.kitReleasedAtTick, plan.first.endTick);
    assert.match(plan.consequence, /b9/);

    await h.svc.runPairedTrial({ scenario: 'clean' });
    const rv = await h.svc.reviewGroup();
    assert.equal(rv.review.verdict, 'pass');
    assert.equal(h.svc.state.leaves.a2.status, 'accepted');
    assert.equal(h.svc.state.leaves.a1.status, 'signed-off');

    // 本分配窗口套件已用于合门段：b9 未做细门稳，仍挂 FINE_STOP_CHECK；
    // 只有合门一段占用记录，第二段在队列里等待接管。
    assert.equal(h.svc.state.leaves.b9.status, 'evidence-pending');
    assert.ok(h.svc.state.leaves.b9.directives.some((d) => d.open && d.code === 'FINE_STOP_CHECK'));
    assert.equal(h.svc.state.kit.allocations.length, 1);
    assert.equal(h.svc.state.kit.allocations[0].segment, 'paired-interference');
    const board = claimed.board;
    assert.ok(board.equipment.some((e) => e.id === 'gap' && e.portable));
    assert.ok(claimed.plans.paired.takeover.earliestResultAtTick > plan.first.endTick);
  } finally {
    await h.close();
  }
});

test('干涉负例：两个接点都曾吸合也不能过关；成组复核判 interference-detected 并新开指向复验', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    await h.svc.claimHandover({});
    const r = await h.svc.runPairedTrial({ scenario: 'interference' });
    assert.equal(r.evaluations.a1.accepted, true);
    assert.equal(r.evaluations.a2.accepted, false);
    assert.ok(r.evaluations.a2.blockers.includes('MATERIAL_REBOUND'));
    assert.ok(r.evaluations.a2.blockers.includes('CONTACT_DROPPED_BEFORE_SEAT'));

    // 叙事条件：尝试窗内相邻两门的磁接点都报告过 engaged。
    const win = r.attempt;
    const engaged = h.svc.state.evidence.filter((e) => e.kind === 'contact'
      && e.sceneAt >= win.sceneStartTick - 2 && e.sceneAt <= win.sceneEndTick + 2 && e.engaged === true);
    assert.ok(engaged.some((e) => e.leaf === 'a1'));
    assert.ok(engaged.some((e) => e.leaf === 'a2'));

    const rv = await h.svc.reviewGroup();
    assert.equal(rv.review.verdict, 'interference-detected');
    assert.ok(rv.review.interference.some((i) => i.leaf === 'a2'));
    assert.equal(h.svc.state.leaves.a2.status, 'evidence-pending');
    assert.ok(h.svc.state.leaves.a2.directives.some((d) => d.open && d.code === 'PAIRED_INTERFERENCE_RETEST'));
    // a1 仍凭实物签收独立成立。
    assert.equal(h.svc.state.leaves.a1.status, 'signed-off');
  } finally {
    await h.close();
  }
});

test('顺序未知：不伪造先后，给出可核实范围与独立证据，组结论 sequence-unverified 并要求同步复验', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    await h.svc.claimHandover({});
    const r = await h.svc.runPairedTrial({ scenario: 'unknown-order' });
    assert.equal(r.attempt.commands.length, 0); // 无可关联的同步开始命令
    assert.equal(r.attempt.shared.credible, false);
    assert.equal(r.attempt.orderAnalysis.order, 'unknown');
    assert.ok(r.attempt.orderAnalysis.range);
    assert.ok(r.attempt.orderAnalysis.independentEvidence.length >= 4);
    assert.match(r.attempt.orderAnalysis.directive, /同步开始/);
    const rv = await h.svc.reviewGroup();
    assert.equal(rv.review.verdict, 'sequence-unverified');
    assert.ok(h.svc.state.leaves.a2.directives.some((d) => d.open && d.code === 'PAIRED_SYNC_RETEST'));
  } finally {
    await h.close();
  }
});

test('换铰链是影响旧证据与下次验收的调整；门盒重启对账能区分已结束与在途并识别跨代次 gap', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    await h.svc.claimHandover({});
    await h.svc.runPairedTrial({ scenario: 'clean' });
    await h.svc.reviewGroup();
    assert.equal(h.svc.state.leaves.a2.status, 'accepted');

    const hr = await h.svc.replaceHinge({ leaf: 'a2', newHinge: 'left', restartHinge: true });
    assert.equal(hr.change.revision, 1);
    assert.equal(h.svc.state.leaves.a2.status, 'change-pending');
    assert.equal(h.svc.state.leaves.a2.acceptance, null);
    assert.ok(hr.impact.oldEvidenceIds.length > 5);
    assert.ok(hr.impact.nextRequired.join('|').includes('合门序列'));
    assert.equal(h.svc.state.leaves.a2.mount.hinge, 'left');
    assert.equal(h.svc.state.leaves.a2.mount.transportBoot, 5); // hinge profile boot 4 + restart
    const stale = h.svc.state.evidence.filter((r) => r.leaf === 'a2' && r.staleForRevision === 1);
    assert.ok(stale.length > 0);
    // 旧证据仍可查（reviewableOldEvidence），只是对新修订失效。
    assert.equal(hr.impact.reviewableOldEvidence, true);

    // legacy 门盒重启对账：已闭环试验的命令属于“已真实结束”，旧代次读回 gap。
    const rep = await h.svc.reconcileDevice('legacy', { action: 'restart' });
    assert.equal(rep.generation.indexReset, true);
    assert.equal(rep.generation.oldGenerationGap, true);
    assert.ok(rep.ended.some((x) => x.includes('PAIR-TRIAL-001')));
    assert.equal(rep.inFlight.length, 0);

    // 丢回执场景：探针经网关自动重连幂等取回。
    const probe = await h.svc.reconcileDevice('gap', { action: 'drop-reply' });
    assert.equal(probe.probe.replyType, 'received');
    assert.equal(probe.probe.error ?? null, null);
  } finally {
    await h.close();
  }
});

test('工单 JSON 持久化与恢复（跨重启保留领取状态与门号计数）', async () => {
  const file = join(tmpdir(), `door-work-order-${process.pid}-${Date.now()}.json`);
  const store = new JsonFileStore(file);
  const h = await harness({ store });
  try {
    await h.svc.replayHistory();
    await h.svc.claimHandover({ team: '持久化班组', operator: '阿序' });
    h.svc.recordConfirmation('a1');
    await h.svc.persist();
    const loaded = await store.load();
    assert.equal(loaded.id, h.svc.state.id);
    assert.equal(loaded.claim.team, '持久化班组');
    assert.equal(loaded.counters.confirmationSeq, 1);
    const svc2 = new InspectionService({ contract, gateway: h.gateway, store });
    await svc2.restore();
    assert.equal(svc2.state.claim.operator, '阿序');
    assert.equal(svc2.state.leaves.a1.signoff.ticket, 'h2');
  } finally {
    await h.close();
    await rm(file, { force: true });
    await rm(`${file}.tmp`, { force: true });
  }
});

test('套件互斥：并发的第二个试验被 409 拒绝，门号只分配给获胜动作', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    await h.svc.claimHandover({});
    const results = await Promise.allSettled([
      h.svc.runPairedTrial({ scenario: 'clean' }),
      h.svc.runSingleFine({ leaf: 'b9' }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.status, 409);
    assert.equal(h.svc.state.counters.trialSeq, 1); // 被拒动作不消耗门号
    assert.equal(h.svc.state.kit.allocations.length, 1);
  } finally {
    await h.close();
  }
});

test('reset 经 reset-bench 重建台架纪元并回放：重置后领取仍认养 h2，新试验与门号正常', async () => {
  const h = await harness();
  try {
    await h.svc.replayHistory();
    await h.svc.claimHandover({});
    await h.svc.runPairedTrial({ scenario: 'clean' });
    await h.svc.reviewGroup();
    assert.equal(h.svc.state.leaves.a2.status, 'accepted');

    const reset = await h.svc.reset();
    assert.equal(reset.board.leaves.find((l) => l.id === 'a1').status, 'registered');
    assert.equal(h.svc.state.evidence.length, 8); // 契约 8 条重新回放
    assert.equal(h.svc.state.counters.trialSeq, 0);

    const claimed = await h.svc.claimHandover({});
    assert.equal(claimed.board.leaves.find((l) => l.id === 'a1').signoff.ticket, 'h2');
    const r = await h.svc.runPairedTrial({ scenario: 'clean' });
    assert.equal(r.evaluations.a2.accepted, true, JSON.stringify(r.evaluations.a2.blockers));
    const rv = await h.svc.reviewGroup();
    assert.equal(rv.review.verdict, 'pass');
    assert.equal(h.svc.state.leaves.a2.status, 'accepted');
  } finally {
    await h.close();
  }
});
