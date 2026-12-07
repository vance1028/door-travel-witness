# 防火门演练记录的扇位匹配与维保移交

供门端位置观测、驱动回读与检查工单使用的本机合成台架与验收服务。
从 [终端通讯](docs/terminals.md) 可以查来件格式、操作端，以及现有材料各自的作用；
服务架构、判据规则与需求追溯见 [服务说明](docs/service.md)。

场景：空置模拟楼层验收两扇新换的东组相邻门 `a1`（左，已由上一班实物签收，签收单 `h2`）
与 `a2`（右铰链，历史 run `q4` 出现到位前回弹与宽门缝，尚须实际取证）；
另有新装机 `b9` 需要更细的单门停稳核对。唯一可贴门缝的便携套件 `uk2` 不能并行，
系统用同一套真实本地设备链路安排合门干扰复验 / 单门细核对的串行试验、独立观察、
成组复核与跨班移交。全部为合成场地，不连接真实防火设备。

使用 Node.js 22.14.0，无第三方依赖。

```bash
npm test                 # 运行全部 node:test 用例（台架契约 + 判据 + 网关 + 端到端 + HTTP + 控制台）
npm run fixture         # 仅启动合成终端，首行公布各端口，Ctrl+C 停止
npm run demo -- A       # 端到端演练：方案 A（先 a1+a2 合门复验，再接管 uk2 办 b9）
npm run demo -- B       # 端到端演练：方案 B（先完整办 b9，再接管 uk2 办 a2 指向复验）
npm run serve           # 启动验收台 http://127.0.0.1:8787/ （进程内同时启动合成台架）
```

- `fixtures/session.json` 描述现场配置、阈值参数、五台设备与原始来件。
- `tools/fixture.mjs` 是合成台架（TCP JSON-line / 2 字节长度前缀 binary / UDP + 控制端）。
- `src/gateway.mjs` 是门端网关；`src/evidence.mjs` 是取证判据；`src/planning.mjs` 是排程与交班看板；
  `src/runner.mjs` 编排实际行程来件；`src/service.mjs` 是检查工单服务；`src/http.mjs` + `public/` 是验收台。
- Demo 报告产物：`.runtime/report.md` 与 `.runtime/demo-work-order.json`（`.runtime/` 已 gitignore）。

`npm test` 会检查本机端口和设备通信，并覆盖：循环号跨代次重用、磁合≠到位、
回弹阈值与 350ms 停稳窗、角度-门缝-铰链方向一致、合测干涉识别、未知先后的可核实范围、
唯一套件串行接管、签收门保留与门号纪律、换铰链影响、断线对账、HTTP 与控制台渲染。
