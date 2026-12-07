#!/usr/bin/env node
/**
 * 端到端现场演练驱动（本地合成，无第三方依赖）。
 *
 *   node tools/demo.mjs [A|b]
 *     A（默认）：先做方案 A —— a1+a2 合门互相干扰复验，再串行接管唯一套件做 b9 细核对
 *     B        ：先做方案 B —— b9 单门停稳细核对，再串行接管套件做 a2 指向复验
 *
 * 它会：启动合成台架(真实 TCP/UDP 端口) → DoorGateway 连接 → 回放上一班原始来件 →
 * 领取移交单 → 排程 → 实办试验（真实收发）→ 成组复核 → 套件接管第二段 →
 * 输出中文 trace 与 .runtime/report.md。
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBench } from './fixture.mjs';
import { loadContract, REPO_ROOT } from '../src/contract.mjs';
import { DoorGateway } from '../src/gateway.mjs';
import { InspectionService, MemoryStore } from '../src/service.mjs';

const branch = (process.argv[2] ?? 'A').toUpperCase() === 'B' ? 'single' : 'paired';
const stamp = (s) => `\x1b[36m[${s}]\x1b[0m`;
const line = (s = '') => console.log(s);

function printBoard(board) {
  line(stamp('移交看板'));
  line(`  工单 ${board.orderId}　领取：${board.claim ? `${board.claim.team}/${board.claim.operator} @scene${board.claim.atTick}` : '（未领取）'}`);
  line('  已交范围：');
  for (const l of board.leaves) {
    const sign = l.signoff ? `　实物签收=${l.signoff.ticket}/${l.signoff.team}@${l.signoff.atScene}` : '';
    const src = l.hingeSource ? `　方向=${l.side}(${l.hingeSource.device})` : '　方向=待 mount';
    line(`    - ${l.id} [${l.setId}/${l.role}] 状态=${l.status}${src}${sign}`);
    if (l.openDirectives.length) line(`        未结指令: ${l.openDirectives.join(', ')}`);
  }
  line('  设备：' + board.equipment.map((e) => `${e.id}(${e.mode}${e.port ? ':' + e.port : ''}${e.portable ? '·便携uk2' : ''})`).join('、'));
  if (board.allocation) {
    const a = board.allocation;
    line(`  套件方案 ${a.choice}：首段 ${a.first.startTick}→${a.first.endTick}；排队段 ${a.queued.startTick}→${a.queued.endTick}`);
    line(`  接管：${a.takeover.note}`);
    line(`  合同串行模板：${a.canonical.arithmetic}，恰至 lateUntil=${a.canonical.endsAtLateUntil}`);
    line(`  选择后果：${a.consequence}`);
  }
}

async function main() {
  const contract = await loadContract();
  line(stamp('启动合成台架（仅 127.0.0.1）'));
  const bench = await createBench(contract);
  line('  地址 ' + JSON.stringify(bench.addresses));
  const gateway = new DoorGateway(contract, { logger: (m) => process.env.DEBUG_GW && console.error(m) });
  await gateway.connect(bench.addresses);
  const svc = new InspectionService({ contract, gateway, store: new MemoryStore(), logger: (m) => process.env.DEBUG_SVC && console.error(m) });
  svc.attach();

  try {
    line(stamp('1) 回放上一班原始现场来件（fixtures/session.json 8 条）'));
    const replay = await svc.replayHistory();
    line(`  归一化证据 ${replay.events} 条，台架时钟 scene@${replay.sceneClock}`);
    line('  循环号注记：' + (svc.state.cycleNotes.map((n) => n.detail).join(' / ') || '无'));

    line(stamp('2) 本班在 scene@43 领取带两扇东组门的移交单'));
    const claimed = await svc.claimHandover({ team: '下一班验收组', operator: '夜班验收员·林' });
    printBoard(claimed.board);
    const hist = svc.state.historicalAssessment;
    line(`  旧证据判读：a2/q4 accepted=${hist.a2.accepted} blockers=${hist.a2.blockers.join('|')}；b9/q6 accepted=${hist.b9.accepted} blockers=${hist.b9.blockers.join('|')}`);

    line(stamp(`3) 唯一便携套件 uk2 分配决策：方案 ${branch === 'paired' ? 'A（先合门干扰复验）' : 'B（先 b9 细门稳）'}`));
    const plan = svc.planKit(branch);
    line(`  排程（实时钟 now=${plan.claimTick}）：` + plan.segments.map((s) => `${s.key}[${s.startTick}→${s.endTick}]${s.position}`).join(' → '));

    if (branch === 'paired') {
      line(stamp('4A) 实办 a1+a2 合门互相干扰复验（clean 脚本，真实命令+来件）'));
      const { attempt, evaluations } = await svc.runPairedTrial({ scenario: 'clean' });
      line(`  尝试 ${attempt.id} / ${attempt.trialNo}：阶段 ${attempt.stages.length}；命令 ${attempt.commands.map((c) => `${c.leaf}:${c.status}/b${c.receiptBoot}`).join(', ')}`);
      for (const leaf of attempt.participants) {
        const ev = evaluations[leaf];
        line(`  - ${leaf}: accepted=${ev.accepted} 停稳=${ev.waveform.settled}(${ev.waveform.stableForMs}ms) 回弹=${ev.waveform.materialRebounds.length} 门缝=${ev.gap.best ? ev.gap.best.range.join('~') + '/' + ev.gap.best.grade : '-'} 阻断=[${ev.blockers.join(',')}]`);
      }
      const reviewed = await svc.reviewGroup();
      line(stamp('5) 成组复核'));
      line(`  复核 ${reviewed.review.id} 结论=${reviewed.review.verdict}；同一闭合事件可信=${reviewed.review.sharedCloseCredible}；顺序=${reviewed.review.order}`);
      reviewed.review.reasons.forEach((r) => line(`    · ${r}`));
      line(`  a1 状态=${svc.state.leaves.a1.status}（签收 ${svc.state.leaves.a1.signoff.ticket} 保留）；a2 状态=${svc.state.leaves.a2.status}`);

      line(stamp('6) 套件释放 → 接管另一段：b9 单门停稳细核对'));
      const fine = await svc.runSingleFine({ leaf: 'b9' });
      const accepted = svc.acceptSingleFine('b9');
      line(`  尝试 ${fine.attempt.id} / ${fine.attempt.trialNo}：accepted=${accepted.accepted}；依据=${accepted.evaluation.basis.join('；')}`);
      line(`  门号计数：trialSeq=${svc.state.counters.trialSeq}（a1 重复确认不占号）`);
      svc.recordConfirmation('a1', { note: '领取时核对实物签收，重复确认留痕' });
      line(`  重复确认 a1 后：confirmationSeq=${svc.state.counters.confirmationSeq}，trialSeq 仍=${svc.state.counters.trialSeq}`);
    } else {
      line(stamp('4B) 先完整办新件 b9 的单门停稳细核对'));
      const fine = await svc.runSingleFine({ leaf: 'b9' });
      const accepted = svc.acceptSingleFine('b9');
      line(`  尝试 ${fine.attempt.id} / ${fine.attempt.trialNo}：accepted=${accepted.accepted}；停稳=${accepted.evaluation.waveform.settled}(${accepted.evaluation.waveform.stableForMs}ms)；门缝=${accepted.evaluation.gap.best.range.join('~')}`);

      line(stamp('5B) 套件释放 → 接管原序列未核验的 a2：有明确指向的合门复验'));
      const { attempt, evaluations } = await svc.runPairedTrial({ scenario: 'clean' });
      line(`  尝试 ${attempt.id} / ${attempt.trialNo}：阶段 ${attempt.stages.length}；同事件可信=${attempt.shared.credible}`);
      for (const leaf of attempt.participants) {
        const ev = evaluations[leaf];
        line(`  - ${leaf}: accepted=${ev.accepted} 停稳=${ev.waveform.settled} 回弹=${ev.waveform.materialRebounds.length} 门缝=${ev.gap.best ? ev.gap.best.range.join('~') + '/' + ev.gap.best.grade : '-'}`);
      }
      const reviewed = await svc.reviewGroup();
      line(stamp('6) 成组复核'));
      line(`  复核 ${reviewed.review.id} 结论=${reviewed.review.verdict}；a1=${svc.state.leaves.a1.status}(${svc.state.leaves.a1.signoff.ticket})；a2=${svc.state.leaves.a2.status}；b9=${svc.state.leaves.b9.status}`);
    }

    line(stamp('7) 最终工单状态'));
    for (const l of Object.values(svc.state.leaves)) {
      line(`  - ${l.id}: ${l.status}${l.acceptance ? `　依据[${l.acceptance.kind}] ${(l.acceptance.basis ?? []).join('；')}` : ''}`);
    }
    const report = svc.buildReport();
    await mkdir(join(REPO_ROOT, '.runtime'), { recursive: true });
    await writeFile(join(REPO_ROOT, '.runtime', 'report.md'), report, 'utf8');
    await writeFile(join(REPO_ROOT, '.runtime', 'demo-work-order.json'), JSON.stringify(svc.state, null, 2), 'utf8');
    line(stamp('报告已写入 .runtime/report.md 与 .runtime/demo-work-order.json'));
    line('\n' + report.split('\n').slice(0, 12).join('\n') + '\n  …（完整报告见 .runtime/report.md）');
    line('\x1b[32m演练完成：所有结论均由本地合成设备真实收发的证据经规则判读产生。\x1b[0m');
  } finally {
    await gateway.close();
    await bench.close();
  }
}

main().catch((err) => { console.error('演练失败:', err); process.exitCode = 1; });
