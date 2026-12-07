import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createBench } from '../tools/fixture.mjs';
import { DoorGateway } from '../src/gateway.mjs';
import { InspectionService, MemoryStore } from '../src/service.mjs';
import { createHttpServer } from '../src/http.mjs';

const contract = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

/**
 * 前端冒烟：环境里没有浏览器，用极简 DOM 桩在 vm 中真实执行 public/app.js，
 * 并依次触发绑定在按钮上的处理函数（它们会 fetch 同进程 HTTP 服务），
 * 验证看板渲染、SVG 波形生成、复核横幅与换铰链结果字符串无运行时错误。
 */
test('验收台控制台脚本在真实 API 数据下完成领取/试验/复核/细查/换铰链渲染', async () => {
  const bench = await createBench(contract);
  const gateway = new DoorGateway(contract);
  await gateway.connect(bench.addresses);
  const svc = new InspectionService({ contract, gateway, store: new MemoryStore() });
  svc.attach();
  await svc.replayHistory();
  const http = await createHttpServer(svc, { port: 0 });
  const base = `http://127.0.0.1:${http.port}`;

  const elements = new Map();
  const defaults = {
    '#claim-team': '冒烟组', '#claim-operator': '冒烟员',
    '#hinge-leaf': 'a2', '#hinge-side': 'left',
    '#reg-leaf-id': 'c7', '#reg-hinge': 'left',
  };
  const makeEl = (sel) => {
    if (elements.has(sel)) return elements.get(sel);
    const el = {
      _listeners: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      style: {}, dataset: {},
      value: sel === '#hinge-restart' ? true : (defaults[sel] ?? ''),
      checked: sel === '#hinge-restart',
      textContent: '', innerHTML: '', className: '', disabled: false, href: '',
      addEventListener(type, fn) { this._listeners[type] = fn; },
    };
    elements.set(sel, el);
    return el;
  };
  const documentStub = { querySelector: (sel) => makeEl(sel), querySelectorAll: () => [] };
  const sandbox = {
    document: documentStub, console,
    // 控制台的 5s 健康轮询在桩环境里不启动真实定时器，避免测试进程被常驻句柄挂住。
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    fetch: (path, opts) => globalThis.fetch(new URL(path, base), opts),
  };
  vm.createContext(sandbox);
  const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'public/app.js' });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (pred, label, timeout = 4000) => {
    const until = Date.now() + timeout;
    while (Date.now() < until) { if (pred()) return; await sleep(20); }
    assert.fail(`前端冒烟等待超时: ${label}`);
  };
  const click = async (sel) => {
    const el = makeEl(sel);
    assert.ok(el._listeners.click, `按钮 ${sel} 未绑定 click`);
    await el._listeners.click();
    const toast = makeEl('#toast');
    assert.ok(!toast.className.includes('error'), `${sel} 触发前端错误: ${toast.textContent}`);
  };

  try {
    await waitFor(() => makeEl('#health-text').textContent.includes('服务在线'), 'init health');
    await click('#btn-claim');
    await waitFor(() => makeEl('#leaves').innerHTML.includes('h2'), 'claim render');
    const boardHtml = makeEl('#handover-board').innerHTML;
    assert.ok(boardHtml.includes('契约锚点'));
    assert.ok(boardHtml.includes('h2'));
    assert.ok(boardHtml.includes('uk2'));

    await click('#btn-paired-clean');
    await waitFor(() => makeEl('#trial-results').innerHTML.includes('<svg'), 'waveform render');
    const trialHtml = makeEl('#trial-results').innerHTML;
    assert.ok(trialHtml.includes('材料回弹阈值 0.8°'));
    assert.ok(!trialHtml.includes('rebound-dot'), '干净序列不应出现材料回弹红点');
    assert.ok(trialHtml.includes('a2'));

    await click('#btn-review');
    await waitFor(() => makeEl('#review-result').innerHTML.includes('verdict-banner pass'), 'review banner');
    assert.ok(makeEl('#review-result').innerHTML.includes('同一闭合事件可信'));

    await click('#btn-single-b9');
    await waitFor(() => makeEl('#trial-results').innerHTML.includes('b9 单门停稳细核对'), 'single card');
    assert.ok(makeEl('#trial-results').innerHTML.includes('660ms'));

    await click('#btn-hinge');
    await waitFor(() => makeEl('#hinge-result').innerHTML.includes('CHG-001'), 'hinge result');
    assert.ok(makeEl('#hinge-result').innerHTML.includes('旧证据'));

    await click('#btn-register-leaf');
    await waitFor(() => makeEl('#leaves').innerHTML.includes('c7'), 'register leaf render');
    assert.ok(makeEl('#register-result').textContent.includes('c7'));
    assert.ok(makeEl('#leaves').innerHTML.includes('left（来源 hinge）') || makeEl('#leaves').innerHTML.includes('hinge'));
  } finally {
    await http.close();
    await gateway.close();
    await bench.close();
  }
});
