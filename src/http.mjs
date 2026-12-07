import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_BODY = 1 << 20;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * 验收台 HTTP 服务：只监听 127.0.0.1，提供 JSON API 与本地控制台静态页。
 * 所有业务动作都走 InspectionService（与 demo / 测试同一套编排）。
 */
export function createHttpServer(svc, { host = '127.0.0.1', port = 0 } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? '127.0.0.1'}`);
      const pathname = url.pathname;
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return serveStatic(res, 'index.html');
      }
      if (req.method === 'GET' && (pathname === '/app.js' || pathname === '/styles.css')) {
        return serveStatic(res, pathname.slice(1));
      }
      if (pathname.startsWith('/api/')) return handleApi(req, res, url, svc);
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not-found', path: pathname }));
    } catch (err) {
      sendJson(res, 500, { error: err.message, name: err.name });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        host,
        port: typeof address === 'object' && address ? address.port : port,
        async close() { await new Promise((r) => server.close(r)); },
      });
    });
  });
}

async function serveStatic(res, name) {
  const safe = normalize(name).replace(/^(\.\.[/\\])+/, '');
  const file = join(PUBLIC_DIR, safe);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('forbidden');
  }
  const data = await readFile(file);
  const ext = name.includes('.') ? `.${name.split('.').pop()}` : '';
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
  res.end(data);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function handleApi(req, res, url, svc) {
  const route = `${req.method} ${url.pathname}`;
  const q = url.searchParams;
  try {
    switch (route) {
      case 'GET /api/health': {
        const gen = {};
        for (const [id, g] of svc.gateway?.gen ?? new Map()) gen[id] = g;
        return sendJson(res, 200, {
          ok: true, orderId: svc.state.id, sceneClock: svc.state.sceneClock,
          claimed: !!svc.state.claim, addresses: svc.state.addresses, generations: gen,
          evidenceCount: svc.state.evidence.length,
        });
      }
      case 'GET /api/contract':
        return sendJson(res, 200, svc.contract);
      case 'GET /api/board':
        return sendJson(res, 200, svc.boardWithPlans());
      case 'GET /api/state':
        return sendJson(res, 200, svc.state);
      case 'GET /api/evidence':
        return sendJson(res, 200, {
          records: svc.evidenceFilter({
            leaf: q.get('leaf') ?? null, run: q.get('run') ?? null,
            kind: q.get('kind') ?? null, device: q.get('device') ?? null,
          }),
          cycleNotes: svc.state.cycleNotes,
        });
      case 'GET /api/report':
        return sendJson(res, 200, { markdown: svc.buildReport(), board: svc.board() });

      case 'POST /api/handover/claim': {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await svc.claimHandover(body));
      }
      case 'POST /api/leaves/register': {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await svc.registerLeaf(body));
      }
      case 'POST /api/confirm': {
        const body = await readJsonBody(req);
        return sendJson(res, 200, svc.recordConfirmation(body.leaf, body));
      }
      case 'POST /api/kit/plan': {
        const body = await readJsonBody(req);
        const plan = svc.planKit(body.choice ?? 'paired', body);
        return sendJson(res, 200, { plan, board: svc.board() });
      }
      case 'POST /api/trials/paired': {
        const body = await readJsonBody(req);
        const result = await svc.runPairedTrial({ scenario: body.scenario ?? 'clean' });
        return sendJson(res, 200, {
          attempt: publicAttempt(result.attempt),
          evaluations: summarizeEvaluations(result.evaluations),
          board: svc.board(),
        });
      }
      case 'POST /api/trials/single': {
        const body = await readJsonBody(req);
        const result = await svc.runSingleFine({ leaf: body.leaf ?? 'b9' });
        const accepted = svc.acceptSingleFine(body.leaf ?? 'b9');
        return sendJson(res, 200, {
          attempt: publicAttempt(result.attempt),
          evaluation: summarizeEvaluation(result.evaluation),
          accept: { accepted: accepted.accepted },
          board: svc.board(),
        });
      }
      case 'POST /api/review': {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await svc.reviewGroup({ setId: body.setId ?? 'east' }));
      }
      case 'POST /api/hinge/replace': {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await svc.replaceHinge(body));
      }
      case 'POST /api/device/reconcile': {
        const body = await readJsonBody(req);
        if (!body.device) throw new Error('需要 device');
        return sendJson(res, 200, await svc.reconcileDevice(body.device, { action: body.action ?? 'sync' }));
      }
      case 'POST /api/reset': {
        return sendJson(res, 200, await svc.reset());
      }
      default:
        return sendJson(res, 404, { error: 'unknown-route', route });
    }
  } catch (err) {
    return sendJson(res, err.status === 409 ? 409 : 400, { error: err.message });
  }
}

function publicAttempt(a) {
  return {
    id: a.id, trialNo: a.trialNo, kind: a.kind, scenario: a.scenario,
    targets: a.targets, participants: a.participants, status: a.status,
    sceneStartTick: a.sceneStartTick, sceneEndTick: a.sceneEndTick,
    commands: a.commands, stages: a.stages.length,
    shared: a.shared, orderAnalysis: a.orderAnalysis, orderResolution: a.orderResolution,
  };
}

function summarizeEvaluations(map) {
  const out = {};
  for (const [leaf, ev] of Object.entries(map ?? {})) out[leaf] = summarizeEvaluation(ev);
  return out;
}

function summarizeEvaluation(ev) {
  if (!ev) return null;
  return {
    leaf: ev.leaf, accepted: ev.accepted, finalPositionProven: ev.finalPositionProven,
    blockers: ev.blockers, warnings: ev.warnings, basis: ev.basis,
    waveform: {
      settled: ev.waveform.settled, stableForMs: ev.waveform.stableForMs,
      terminalDeg: ev.waveform.terminalDeg, observationMs: ev.waveform.observationMs,
      materialRebounds: ev.waveform.materialRebounds, samples: ev.waveform.samples, sufficient: ev.waveform.sufficient,
    },
    gap: ev.gap.best ? { best: ev.gap.best, readings: ev.gap.readings } : { readings: [] },
    contact: {
      firstEngagedAtMs: ev.contact.firstEngagedAtMs, persisted: ev.contact.persisted,
      falsePassRisk: ev.contact.falsePassRisk, engagedMoments: ev.contact.engagedMoments, dropMoments: ev.contact.dropMoments,
    },
    direction: { ok: ev.direction.ok, checks: ev.direction.checks },
  };
}
