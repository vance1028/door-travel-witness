import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createBench } from '../tools/fixture.mjs';
import { DoorGateway } from '../src/gateway.mjs';
import { InspectionService, MemoryStore } from '../src/service.mjs';
import { createHttpServer } from '../src/http.mjs';

const contract = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

async function startHttp() {
  const bench = await createBench(contract);
  const gateway = new DoorGateway(contract);
  await gateway.connect(bench.addresses);
  const svc = new InspectionService({ contract, gateway, store: new MemoryStore() });
  svc.attach();
  await svc.replayHistory();
  const http = await createHttpServer(svc, { host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${http.port}`;
  return {
    base, svc, http, bench, gateway,
    async close() { await http.close(); await gateway.close(); await bench.close(); },
    async call(path, options = {}) {
      const res = await fetch(base + path, {
        headers: { 'content-type': 'application/json' },
        ...options,
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, json, contentType: res.headers.get('content-type') };
    },
  };
}

test('验收台静态页与资源按正确 MIME 提供，未知路由 404，非法动作 400', async () => {
  const env = await startHttp();
  try {
    const html = await fetch(`${env.base}/`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type'), /text\/html/);
    const htmlText = await html.text();
    assert.ok(htmlText.includes('门扇验收与维保移交台'));
    assert.ok(htmlText.includes('/app.js'));

    const js = await fetch(`${env.base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /text\/javascript/);
    const css = await fetch(`${env.base}/styles.css`);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const missing = await env.call('/api/nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'unknown-route');

    const bad = await env.call('/api/trials/paired', { method: 'POST', body: { scenario: 'bogus' } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /未知合门脚本/);
  } finally {
    await env.close();
  }
});

test('HTTP 全流程：领取看板→A 排程→合门试验→成组复核→b9 细核对→报告', async () => {
  const env = await startHttp();
  try {
    const health = await env.call('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(Object.keys(health.json.addresses.devices).length, 5);

    const claim = await env.call('/api/handover/claim', { method: 'POST', body: { team: 'HTTP 班组', operator: '接口验收' } });
    assert.equal(claim.status, 200);
    assert.equal(claim.json.board.leaves.find((l) => l.id === 'a1').signoff.ticket, 'h2');
    assert.ok(claim.json.plans.paired && claim.json.plans.single);

    const plan = await env.call('/api/kit/plan', { method: 'POST', body: { choice: 'paired' } });
    assert.equal(plan.json.plan.choice, 'paired');
    assert.equal(plan.json.plan.canonical.endTick, 57);

    const paired = await env.call('/api/trials/paired', { method: 'POST', body: { scenario: 'clean' } });
    assert.equal(paired.status, 200);
    assert.equal(paired.json.evaluations.a2.accepted, true, JSON.stringify(paired.json.evaluations.a2.blockers));
    assert.equal(paired.json.attempt.shared.credible, true);
    assert.ok(paired.json.attempt.stages >= 10);

    const review = await env.call('/api/review', { method: 'POST', body: { setId: 'east' } });
    assert.equal(review.status, 200);
    assert.equal(review.json.review.verdict, 'pass');
    assert.equal(env.svc.state.leaves.a2.status, 'accepted');
    assert.equal(env.svc.state.leaves.a1.status, 'signed-off');

    const single = await env.call('/api/trials/single', { method: 'POST', body: { leaf: 'b9' } });
    assert.equal(single.status, 200);
    assert.equal(single.json.accept.accepted, true);
    assert.equal(env.svc.state.leaves.b9.status, 'accepted');

    const report = await env.call('/api/report');
    assert.equal(report.status, 200);
    assert.match(report.json.markdown, /本地模拟楼层/);
    assert.match(report.json.markdown, /h2/);
    assert.match(report.json.markdown, /成组复核/);

    const evidence = await env.call('/api/evidence?kind=angle');
    assert.ok(evidence.json.records.length >= 4);
    assert.ok(Array.isArray(evidence.json.cycleNotes));
  } finally {
    await env.close();
  }
});

test('HTTP 设备对账与换铰链接口返回影响范围', async () => {
  const env = await startHttp();
  try {
    await env.call('/api/handover/claim', { method: 'POST', body: {} });
    await env.call('/api/trials/paired', { method: 'POST', body: { scenario: 'clean' } });
    await env.call('/api/review', { method: 'POST', body: {} });

    const rec = await env.call('/api/device/reconcile', { method: 'POST', body: { device: 'legacy', action: 'restart' } });
    assert.equal(rec.status, 200);
    assert.equal(rec.json.generation.indexReset, true);
    assert.equal(rec.json.generation.oldGenerationGap, true);
    assert.ok(rec.json.ended.length >= 1);

    const hinge = await env.call('/api/hinge/replace', {
      method: 'POST', body: { leaf: 'a2', newHinge: 'left', restartHinge: true },
    });
    assert.equal(hinge.status, 200);
    assert.equal(hinge.json.impact.revision, 1);
    assert.ok(hinge.json.impact.oldEvidenceIds.length > 0);
    assert.equal(env.svc.state.leaves.a2.status, 'change-pending');
  } finally {
    await env.close();
  }
});
