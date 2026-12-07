#!/usr/bin/env node
/**
 * 启动本地门端 + 检查工单 + 验收台 HTTP 服务。
 *   node tools/serve.mjs [port]
 * 默认端口 8787，仅监听 127.0.0.1；同时在进程内启动合成台架（真实本地端口）。
 * 可选环境变量 DOOR_STATE_FILE 指定工单 JSON 持久化路径（默认 .runtime/work-order.json）。
 */
import { createBench } from './fixture.mjs';
import { loadContract, REPO_ROOT } from '../src/contract.mjs';
import { DoorGateway } from '../src/gateway.mjs';
import { InspectionService, JsonFileStore } from '../src/service.mjs';
import { createHttpServer } from '../src/http.mjs';
import { join } from 'node:path';

const port = Number(process.argv[2] ?? process.env.PORT ?? 8787);
const stateFile = process.env.DOOR_STATE_FILE ?? join(REPO_ROOT, '.runtime', 'server-work-order.json');

const contract = await loadContract();
const bench = await createBench(contract);
const gateway = new DoorGateway(contract, {
  logger: (m) => process.env.DEBUG_GW && console.error(m),
});
await gateway.connect(bench.addresses);

const store = new JsonFileStore(stateFile);
const svc = new InspectionService({ contract, gateway, store, logger: (m) => process.env.DEBUG_SVC && console.error(m) });
svc.attach();
await svc.restore();
// 新进程里台架事件缓存为空：回放契约原始来件，保证看板与设备侧一致。
await svc.replayHistory();

const http = await createHttpServer(svc, { port });
const urls = [
  `验收台/看板:        http://127.0.0.1:${http.port}/`,
  `健康检查:          http://127.0.0.1:${http.port}/api/health`,
  `移交看板+A/B排程:  http://127.0.0.1:${http.port}/api/board`,
  `验收报告(Markdown): http://127.0.0.1:${http.port}/api/report`,
  `合成台架控制端口:  ${bench.addresses.controller}`,
  `工单持久化:        ${stateFile}`,
];
process.stdout.write('\n' + urls.join('\n') + '\n\n按 Ctrl+C 停止。\n');

const shutdown = async () => {
  try { await http.close(); } catch {}
  try { await gateway.close(); } catch {}
  try { await bench.close(); } catch {}
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
