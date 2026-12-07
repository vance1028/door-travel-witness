import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBench } from '../tools/fixture.mjs';
import { DoorGateway } from '../src/gateway.mjs';
import { InspectionService, JsonFileStore } from '../src/service.mjs';

const contract = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

async function boot(fileStore) {
  const bench = await createBench(contract);
  const gateway = new DoorGateway(contract);
  await gateway.connect(bench.addresses);
  const svc = new InspectionService({ contract, gateway, store: fileStore });
  svc.attach();
  return {
    bench, gateway, svc,
    async close() { await gateway.close(); await bench.close(); },
  };
}

/**
 * 回归独立审计发现的 Blocker：服务重启 + 新台架（设备 boot/index 回到 profile、
 * 循环号重用）后，旧工单 JSON 里的设备信封 id 会与新进程注入事件的确定性 id 相撞。
 * 工单证据去重必须带“服务纪元”，且恢复后地址必须指向当前活台架。
 */
test('持久化工单在新台架纪元恢复后，新试验证据不被去重丢弃且验收结论正确', async () => {
  const file = join(tmpdir(), `door-epoch-${process.pid}-${Date.now()}.json`);
  const h1 = await boot(new JsonFileStore(file));
  try {
    await h1.svc.replayHistory();
    await h1.svc.claimHandover({ team: '一班', operator: '甲' });
    const p1 = await h1.svc.runPairedTrial({ scenario: 'clean' });
    await h1.svc.reviewGroup();
    assert.equal(p1.evaluations.a2.accepted, true);
    assert.equal(h1.svc.state.leaves.a2.status, 'accepted');
    await h1.svc.persist();
  } finally {
    await h1.close();
  }

  // 模拟下一班/进程重启：全新台架端口与初始代次，恢复同一工单文件。
  const h2 = await boot(new JsonFileStore(file));
  try {
    await h2.svc.restore();
    // 地址必须刷新为新台架，而不是 JSON 里的旧端口。
    assert.equal(h2.svc.state.addresses.controller, h2.bench.addresses.controller);
    assert.notEqual(h2.svc.state.addresses.controller, undefined);
    await h2.svc.replayHistory();

    const evidenceBefore = h2.svc.state.evidence.length;
    const run = await h2.svc.runPairedTrial({ scenario: 'clean' });
    // 新纪元的注入事件不得被旧记录的同形 id 吞掉。
    assert.ok(h2.svc.state.evidence.length > evidenceBefore, '新试验证据应进入工单');
    assert.equal(run.evaluations.a2.accepted, true, JSON.stringify(run.evaluations.a2.blockers));
    assert.equal(run.attempt.shared.credible, true);

    const review = await h2.svc.reviewGroup();
    assert.equal(review.review.verdict, 'pass');
    assert.equal(h2.svc.state.leaves.a2.status, 'accepted');
    assert.equal(h2.svc.state.claim.team, '一班'); // 恢复的领取信息仍在
  } finally {
    await h2.close();
    await rm(file, { force: true });
    await rm(`${file}.tmp`, { force: true });
  }
});
