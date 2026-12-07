# 本地门端与检查工单服务

在 `tools/fixture.mjs` 提供的本机合成台架（5 台设备 + 控制端，TCP line/binary 与 UDP）之上，
`src/` 实现了一套无第三方依赖的 Node.js 22 服务：

- **门端采集/命令网关** `src/gateway.mjs`：连接真实本地端口，按 `id` 配对请求/回应，
  归一化设备事件，跟踪外层代次 `boot` 与 `index` 游标，支持断链重连与旧代次 `gap` 读回。
- **证据判据域** `src/evidence.mjs`：全部为纯函数——循环号/代次身份、磁合≠到位、
  回弹阈值与 350ms 停稳窗、门缝分级、角度-门缝-铰链方向三源一致、同闭合事件可信度、
  未知先后的可核实范围、成组干涉复核。
- **排程与交班看板** `src/planning.mjs`：唯一便携套件 `uk2`（count=1）的串行 A/B 排程、
  接管 ETA、移交看板与中文 Markdown 报告。
- **试验脚本** `src/runner.mjs`：把实际行程编排成台架上真实收发的关门命令与
  contact/angle/gap/mount 来件（clean / interference / unknown-order / fine 四种脚本）。
- **检查工单服务** `src/service.mjs`：`InspectionService` 持有工单状态机、门扇台账、
  尝试与阶段追溯、门号分配、实物签收认养与保留、成组复核落账、换铰链修订影响、
  断接对账、JSON 持久化。
- **验收台 HTTP 服务** `src/http.mjs` + `public/`：仅监听 `127.0.0.1` 的 JSON API 与
  中文控制台（含角度曲线 SVG 与样本表）。
- **入口**：`tools/serve.mjs`（起服务+台架）、`tools/demo.mjs`（端到端演练 A/B 分支）。

系统只连接本地合成门、测量器与验收台；不连接任何真实防火设备或外部网络。

## 运行

```bash
npm test                 # node --test：7 个测试文件、33 个用例（含原台架契约测试）
npm run demo -- A        # 端到端：方案 A 先合门复验，再串行接管 uk2 做 b9 细查（默认 A）
npm run demo -- B        # 端到端：方案 B 先办 b9 细门稳，再接管 uk2 做 a2 指向复验
npm run serve            # 启动验收台 http://127.0.0.1:8787/ （同时在进程内启动合成台架）
# 可选：PORT=8801 DOOR_STATE_FILE=/tmp/order.json npm run serve
```

Demo 产物：`.runtime/report.md`（完整中文移交/验收报告）、`.runtime/demo-work-order.json`。

## 现场契约参数如何被使用

`fixtures/session.json` 的 `parameters` 是唯一阈值来源，代码不另写魔法数字：

| 参数 | 含义 | 消费位置 |
| --- | --- | --- |
| `kit.count=1` | 唯一贴门缝便携套件，两需求不可并行 | `planning.planKitAllocation`、看板/控制台 |
| `kit.slot=[20,46]`、`mount=4`、`pair=15`、`one=14` | 套件窗口与“贴装+量测”时长分解（4+15=19，4+14=18） | `contract.segmentDefinitions`、排程 |
| `set.east=[a1,a2]`、`set.new=b9`、`set.verified=[a1]` | 东组相邻对、新装机、已实物签收门 | 工单初始化、复核处置、签收保留 |
| `rebound.min=[0,0.8]`、`observationMs=350` | 材料回弹角度阈值；末段稳定观察窗 | `evidence.evaluateWaveform`、控制台阈值线 |
| `handoff.at=receiveAt=43`、`acceptPart=true`、`lateUntil=57` | 领取时刻、可领取部分交接、截止 | `claimHandover`、看板锚点、合同模板 20+19+18=57 |
| `limits.pairedTrialRequires=[a1,a2]`、`standaloneRequires=[b9]`、`maxCloseUnknownMs=350` | 两类试验的成员要求与同事件时间界 | 排程、`assessSharedCloseEvent`、顺序范围 |
| `alternatives.freeFrom=20`、`pairedDuration=19`、`singleDuration=18`、`declaredGap=[0.4,1.4]` | 合同串行模板与宽声明门缝区间 | 排程 canonical、`evaluateGap` |

时间有两个命名空间：`sceneTick`（台架整数时钟、外层 `at`、排程窗口）与 `fieldMs`
（body 的 `at/physicalAt` 波形毫秒）。判据只在同一命名空间内做差，不跨单位相减。

## 证据判据（任务书规则的代码落点）

1. **事件身份与循环号**：身份是 `device#transportBoot#index`；`contact.count` 只是门盒循环号，
   本地重启/uint16 回绕都会重用。`annotateContactCycles` 标注 `COUNT_WRAP_UINT16` 与
   `CYCLE_REUSE`；跨代次读回由网关 `readGeneration` 得到 `gap=true, events=[]`，不跨代次解释。
2. **磁合不是到位**：`evaluateContactTimeline` 区分吸合/断开时刻与保持性；
   只有 contact 而无“角度停稳 + 细门缝”时阻断码 `CONTACT_ONLY_NOT_FINAL`；
   吸合后断开为 `CONTACT_DROPPED_BEFORE_SEAT`（对应“两个接点都报告过关过”的假通过）。
3. **波形**：`direction==='rebound'` 且 `|deg|>=0.8°` 记为材料回弹；末段近零后缀跨度
   必须 ≥350ms（单终点样本不算停稳）；0.3° 微抖不触发。
4. **门缝**：区间须落在声明 `[0.4,1.4]`；宽度 ≤0.30mm 为 `fine`（可证明终位），
   否则仅 `wide-range`。多条读数取最窄。
5. **方向三源一致**：`hinge/mount`（UDP 独立设备）给安装铰链侧；组顺序 `east=[a1,a2]`
   要求 a2=right 并被 mount 佐证；波形相位（return 收敛 / rebound 反向）必须与门缝宽窄
   互相印证，否则 `ANGLE_GAP_DIRECTION_MISMATCH` / `ORDER_NOT_CORROBORATED`。
6. **同闭合事件**：共享 attempt + 两路命令开始差 ≤350ms + ≥2 个独立设备回读，
   `assessSharedCloseEvent` 才判可信；否则只能给 `verifiableCloseOrder` 的可核实范围与
   独立证据清单，并要求带同步开始的复验。
7. **成组复核**：`reviewPairedSequence` 在同一 attempt 窗口内逐扇评估；任一成员出现
   材料回弹/接点断开/方向矛盾即 `interference-detected`，杜绝“单测各自到位、合测先后干涉”
   的拼合通过；不可信同事件/顺序未知判 `sequence-unverified`。
8. **门号纪律**：`counters.trialSeq` 只在为未结门扇实办新试验时 +1；对已签收 a1 的
   重复确认只增加 `confirmationSeq` 并写审计，绝不消耗 a2/b9 的编号。

## HTTP API（`tools/serve.mjs`，默认 8787）

| 方法/路径 | 作用 |
| --- | --- |
| `GET /`、`/app.js`、`/styles.css` | 验收台控制台 |
| `GET /api/health` | 服务、台架地址、各设备代次游标、证据数 |
| `GET /api/contract` | 现场契约原文 |
| `GET /api/board` | 交班看板 + A/B 两套排程 |
| `POST /api/handover/claim` | 领取移交单（推进到 scene@43，认养 a1/h2 签收，判读 q4/q6 并开指向指令） |
| `POST /api/leaves/register` | 登记新合成门扇（可带 hinge 并实发 mount 来件） |
| `POST /api/confirm` | 对已签收门做重复确认留痕（不占门号） |
| `POST /api/kit/plan` | 登记套件方案 `{choice:'paired'|'single'}`，返回排程与接管 ETA（含合同模板固定窗口与实时锚定的窗口/截止适配标志） |
| `POST /api/trials/paired` | 实办合门序列 `{scenario:'clean'|'interference'|'unknown-order'}`，返回逐扇判读；试验/复核全局互斥，并发返回 409 |
| `POST /api/trials/single` | 实办 b9 单门停稳细核对并落验收；同样受套件互斥锁保护 |
| `POST /api/review` | 东组成组复核并更新门扇处置/指令；复核降级会清除旧验收依据 |
| `POST /api/hinge/replace` | 换铰链：可选重启 hinge 门盒、发新 mount、修订号 +1、旧证据标记失效并给影响面（change 记录归属 device=hinge） |
| `POST /api/device/reconcile` | `{device, action:'sync'|'restart'|'disconnect'|'drop-reply'}` 重连对账 |
| `GET /api/evidence?leaf=&run=&kind=&device=` | 归一化证据与循环注记 |
| `GET /api/report` | 中文 Markdown 报告 + 看板 |
| `POST /api/reset` | 经台架 `reset-bench` 控制操作把台架恢复到初始代次、重连网关、清空并重建工单后重新回放 8 条契约来件 |

### 一致性与跨重启身份

- 设备事件身份是 `device#transportBoot#index`（设备代次内唯一）；工单证据去重键是
  `服务纪元 epoch + 设备身份`（`storeKey`）。台架/进程重启后 boot/index/循环号重用，
  新进程的新纪元不会把新试验证据误判为旧记录而丢弃；恢复 JSON 时看板地址强制刷新为
  当前活台架端口。回归见 `test/persistence-epoch.test.mjs`。
- 唯一套件 `uk2` 的 count=1 不只体现在排程：服务用互斥锁串行化所有试验/复核动作，
  并在写入占用前校验时间窗不重叠，并发请求得到 409；控制台在动作进行时禁用整个
  试验操作区按钮。
- 排程区分两条时间线：合同模板（`freeFrom=20` 起 A/B 串行 19+18，终点恰为 lateUntil=57，
  每段固定窗口在 `plan.canonical.segments`）与领取时刻（scene@43）锚定的实时排程；
  控制台与报告如实显示实时排程是否落在套件窗口 `[20,46]` 与 `lateUntil=57` 内，
  实际尝试 tick 以 `attempt.sceneStartTick/sceneEndTick` 和阶段记录为准。

## 需求 → 实现 → 测试 追溯

| 任务书要点 | 实现 | 测试 |
| --- | --- | --- |
| 本地门端 + 检查工单服务 | `src/gateway.mjs`、`src/service.mjs`、`src/http.mjs`、`tools/serve.mjs` | `test/http.test.mjs`、`test/console.test.mjs` |
| 登记新合成门扇 | `InspectionService._freshState/registerLeaf/recordMount` | `test/scenario.test.mjs` 全流程、HTTP 测试 |
| 实际行程试验 / 独立观察 / 成组复核 | `src/runner.mjs`、`runPairedTrial/runSingleFine`、`reviewGroup` | `test/scenario.test.mjs` 1–4 |
| a1 实物签收保留、a2 须实际取证 | `_adoptSignoffs`、`_assessHistoricalEvidence`（q4 判失败开指令） | scenario 1/2、domain 契约测试 |
| 方向/左右顺序/回读来自不同设备 | `checkDirectionConsistency`、mount 认养、设备看板 | `test/domain.test.mjs` 7、`test/gateway.test.mjs` 1 |
| 重启重用循环号、跨代次不可解释 | 信封身份、`annotateContactCycles`、网关 gen/gap | domain 2、gateway 3、scenario 5 |
| 磁合≠最终位置 | contact 时间线 + `CONTACT_ONLY` 阻断 | domain 3、scenario 3 |
| 波形与门缝/方向相符 | `evaluateWaveform/evaluateGap/checkDirectionConsistency` | domain 4–7、console 测试渲染 SVG |
| 排除单测到位、合测干涉 | `reviewPairedSequence` + interference 脚本 | domain 10、scenario 3 |
| 尝试开始时间与结果阶段可追 | `attempt.commands/stages`、报告第 4 节 | scenario 1 断言命令回执/阶段数、HTTP 测试 |
| 叉开重测保留上一班可确认门 | a1 `signed-off` 贯穿 claim/review | scenario 1 |
| 相邻门同一闭合事件是否可信 | `assessSharedCloseEvent` | domain 8、scenario 1/4 |
| 重复确认不消耗未结束门号 | `recordConfirmation` 与 `counters.trialSeq` 分离 | scenario 1（两次确认后 trialSeq=0→1→2） |
| 不知先关哪面给范围与独立证据 | `verifiableCloseOrder` + unknown-order 脚本 | domain 9、scenario 4 |
| 下一班领两扇门移交单、一扇可独立继续 | `claimHandover`（at=43, acceptPart）+ A/B 排程 | HTTP 全流程、console 测试 |
| 唯一装置二选一、不可并行、接管时刻 | `planKitAllocation` 串行队列/ETA/后果 | domain 11/12、scenario 1/2/7（A-only） |
| A/B 取舍的后果与指向复验 | `segmentDefinitions.tradeoffIfFirst`、复核开指令 | domain 11、scenario 2/7 |
| 领取时可见已交范围/设备/接管 | `buildHandoverBoard` + `public/` 控制台 | domain 12、HTTP、console 测试 |
| 新关门来件/换铰链实办与回证 | runner inject、`replaceHinge` | scenario 5、HTTP 对账/换铰链测试、console 测试 |
| 断线门盒区分已结束/在途、调整影响旧证据与下次验收 | `reconcileDevice`（ended/inFlight/generation/adjustmentImpact） | gateway 4、scenario 5、HTTP 3 |
| 只接本地合成设备 | 全部地址 127.0.0.1，零第三方依赖 | 现有 `test/fixture.test.mjs` 保持绿色 |
| 套件不可并行的强制（不止排程） | `_withTrialLock` 互斥 + `_assertKitWindowFree` + 控制台按钮禁用 | scenario「套件互斥 409」 |
| 重置后世界可重建 | 台架 `reset-bench` 控制操作 + `gateway.resetBench` + `svc.reset` 重放 | scenario「reset 重建纪元」、HTTP |
| 跨进程重启的证据身份 | 服务纪元 `storeKey` 去重 + restore 刷新活地址 | `test/persistence-epoch.test.mjs` |
| 控制台登记新门扇 | ②区登记表单 → `POST /api/leaves/register` | `test/console.test.mjs` 点击登记 c7、HTTP 流程 |
| 复核降级后旧验收失效 | 非 pass 分支清除/标记 `acceptance` | scenario 干涉/未知用例 + 代码审查 |

## 测试布局

- `test/fixture.test.mjs`：台架编解码与真实端口断接/代次（仓库原有，未改）。
- `test/domain.test.mjs`：12 个纯规则/排程/看板用例。
- `test/gateway.test.mjs`：5 个真实端口网关用例（回放、inject 推送、重启 gap、丢回执幂等、UDP）。
- `test/scenario.test.mjs`：9 个端到端工单流程（A 全链路、B-only+接管、A-only 取舍、干涉负例、顺序未知、换铰链+对账、JSON 持久化、套件并发互斥 409、reset 重建纪元）。
- `test/http.test.mjs`：3 个 HTTP/静态资源/API 流程用例。
- `test/console.test.mjs`：DOM 桩中执行 `public/app.js` 并驱动真实按钮流程（领取/合门波形/复核/b9/换铰链/登记 c7）。
- `test/persistence-epoch.test.mjs`：两阶段“进程重启 + 新台架 + 同一工单 JSON”纪元身份回归。

合计 `npm test`：33 个用例，全部通过且退出码 0。
