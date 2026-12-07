import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createBench } from '../tools/fixture.mjs';
import { DoorGateway } from '../src/gateway.mjs';

const contract = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

async function startGateway() {
  const bench = await createBench(contract);
  const gateway = new DoorGateway(contract);
  await gateway.connect(bench.addresses);
  const received = [];
  gateway.on('evidence', (rec) => received.push(rec));
  return {
    bench, gateway, received,
    async close() { await gateway.close(); await bench.close(); },
    async waitFor(predicate, { timeout = 1500, label = 'condition' } = {}) {
      const until = Date.now() + timeout;
      while (Date.now() < until) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`等待超时: ${label}`);
    },
  };
}

test('网关经真实端口回放 8 条契约来件，归一化身份与代次游标正确', async () => {
  const env = await startGateway();
  try {
    await env.gateway.control({ op: 'advance', to: 29 });
    await env.waitFor(() => env.received.length >= 8, { label: '8 条 push' });
    await env.gateway.syncAll();
    await new Promise((r) => setTimeout(r, 30));
    const byId = new Map();
    for (const rec of env.received) byId.set(rec.id, rec);
    assert.equal(byId.size, 8);
    // 五个设备都有事件/链路；a2 的 mount 来自 udp hinge，contact 来自 line legacy。
    const mount = [...byId.values()].find((r) => r.kind === 'mount' && r.leaf === 'a2');
    assert.equal(mount.sourceDevice, 'hinge');
    assert.equal(mount.hinge, 'right');
    assert.equal(mount.transportBoot, 4);
    const contact = [...byId.values()].find((r) => r.kind === 'contact' && r.count === 65535);
    assert.equal(contact.sourceDevice, 'legacy');
    assert.equal(contact.engaged, true);
    assert.equal(contact.fieldBoot, 6); // body 内模块代次与外层 boot=2 是两个命名空间
    const gap = [...byId.values()].find((r) => r.kind === 'gap' && r.leaf === 'b9');
    assert.deepEqual(gap.range, [0.6, 0.9]);
    assert.equal(gap.kit, 'uk2');
    // 游标记录当前代次与最大 index。
    assert.equal(env.gateway.gen.get('legacy').boot, 2);
    assert.equal(env.gateway.gen.get('legacy').lastIndex, 2);
  } finally {
    await env.close();
  }
});

test('inject 新观察经控制端进入设备并实时推送，read 可回填同一事件', async () => {
  const env = await startGateway();
  try {
    await env.gateway.control({ op: 'advance', to: 30 });
    await env.gateway.syncAll();
    await new Promise((r) => setTimeout(r, 60)); // 等所有 push 落地
    env.received.length = 0; // 清空历史，只看本次 inject
    await env.gateway.control({ op: 'inject', device: 'modern', kind: 'angle', body: {
      leaf: 'b9', boot: 2, run: 'q8-probe', deg: 0.0, direction: 'return', at: 9999,
    } });
    await env.waitFor(() => env.received.some((r) => r.run === 'q8-probe'), { label: 'inject 推送' });
    const rec = env.received.find((r) => r.run === 'q8-probe');
    assert.equal(rec.sourceDevice, 'modern');
    // read 当前代次 after=0 能取到（缓存上限内）。
    const reply = await env.gateway.read('modern', { after: 0 });
    assert.equal(reply.type, 'history');
    assert.ok(reply.events.some((e) => e.body.run === 'q8-probe'));
  } finally {
    await env.close();
  }
});

test('设备重启后外层 boot 递增、index 重置；旧代次 read 返回 gap 且无事件/收据', async () => {
  const env = await startGateway();
  try {
    await env.gateway.control({ op: 'advance', to: 29 });
    await env.gateway.syncAll();
    const oldBoot = contract.devices.find((d) => d.id === 'modern').boot; // 3
    const ack = await env.gateway.control({ op: 'restart', device: 'modern' });
    assert.equal(ack.boot, oldBoot + 1);
    await new Promise((r) => setTimeout(r, 40));
    await env.gateway.reconnectDevice('modern');
    await env.gateway.syncAll();
    assert.equal(env.gateway.gen.get('modern').boot, oldBoot + 1);
    assert.equal(env.gateway.gen.get('modern').lastIndex, 0);
    const old = await env.gateway.readGeneration('modern', oldBoot, 0);
    assert.equal(old.gap, true);
    assert.deepEqual(old.events, []);
    assert.deepEqual(old.receipts, []);
    // 新代次注入一条新循环号事件，index 从 1 重新起算。
    await env.gateway.control({ op: 'inject', device: 'modern', kind: 'angle', body: {
      leaf: 'a2', boot: 9, run: 'new-gen', deg: 0.1, direction: 'return', at: 1,
    } });
    await new Promise((r) => setTimeout(r, 30));
    const cur = await env.gateway.read('modern', { after: 0 });
    assert.equal(cur.boot, oldBoot + 1);
    assert.equal(cur.events[0].index, 1);
    assert.equal(cur.events[0].body.run, 'new-gen');
  } finally {
    await env.close();
  }
});

test('drop-reply 丢回执+断链后，网关自动重连并用同一 id 幂等取回收据', async () => {
  const env = await startGateway();
  try {
    await env.gateway.control({ op: 'drop-reply', device: 'legacy' });
    const reply = await env.gateway.request('legacy', { op: 'close', id: 'lost-cmd-1', leaf: 'a2', attempt: 'P' });
    assert.equal(reply.type, 'received');
    assert.equal(reply.id, 'lost-cmd-1');
    assert.equal(reply.device, 'legacy');
    // 控制端 commands 留下了该请求及收到时的设备代次。
    const commands = await env.gateway.controlCommands();
    const found = commands.commands.find((c) => c.request.id === 'lost-cmd-1');
    assert.ok(found);
    assert.equal(found.device, 'legacy');
    assert.equal(found.boot, 2);
  } finally {
    await env.close();
  }
});

test('UDP hinge 链路 listen 注册后能收到 inject 推送', async () => {
  const env = await startGateway();
  try {
    const seen = new Promise((resolve) => env.gateway.once('evidence', resolve));
    await env.gateway.control({ op: 'inject', device: 'hinge', kind: 'mount', body: {
      leaf: 'b9', hinge: 'left', physicalAt: 500,
    } });
    const rec = await seen;
    assert.equal(rec.sourceDevice, 'hinge');
    assert.equal(rec.hinge, 'left');
  } finally {
    await env.close();
  }
});
