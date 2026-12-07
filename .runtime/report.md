# 本地模拟楼层 门扇验收与维保移交报告

- 工单：WO-FLOOR-001　楼层：空置模拟楼层 · 本地合成验收台　生成：2026/12/7 12:39:02
- 本班领取：下一班验收组 / 夜班验收员·林　领取场景钟 scene@43
- 系统边界：仅连接本地合成门、测量器与验收台（127.0.0.1），不接真实防火设备。

## 1. 已交范围（领取时可见）
- **a1**（east/东组相邻左门）：状态 `signed-off`，方向 left（来源 hinge）；实物签收 h2（y2，scene@18，来源 handover）
- **a2**（east/东组相邻右门）：状态 `accepted`，方向 right（来源 hinge）
  - 验收依据：安装方向来自 hinge/right；角度曲线末段稳定 380ms（阈值容差 0.2°）；门缝细测区间 0.5~0.8mm（宽 0.3）；磁接点吸合 1 次（仅阶段旁证）
- **b9**（new/另一个新装独立门）：状态 `accepted`，方向 left（来源 hinge）
  - 验收依据：安装方向来自 hinge/left；角度曲线末段稳定 660ms（阈值容差 0.2°）；门缝细测区间 0.58~0.7mm（宽 0.12）

## 2. 需要的设备
- legacy（line，端口 33855）：老门磁接点终端（contact，只报吸合有无；循环号会重用）
- modern（binary，端口 37989）：新门角度曲线终端（angle，回弹/回程波形）
- hinge（udp，端口 49861）：铰链/安装方向独立测量终端（mount，UDP 推送）
- gap（line，端口 38283）：门缝测量器通道（承载唯一便携套件 uk2 的 gap 区间读数）　**唯一便携、不可并行**
- handover（binary，端口 35725）：移交单/实物签收终端（handover ticket/stage）

## 3. 唯一门缝套件的分配与接管时刻
- 本次选择：**A 互相干扰复验（合门序列）**
- 实时排程（领取 scene@43 起）：首段 东组相邻门互相干扰复验（a1+a2 同一合门序列）　scene 43→62
- 排队段：新装机 b9 单门停稳细核对（贴门缝便携装置）　scene 62→80
- 接管：套件 uk2 在 paired-interference 段于 scene@62 释放；接班方可在该时刻贴装并接管「新装机 b9 单门停稳细核对（贴门缝便携装置）」，预计 scene@80 出结果。
- 合同模板（freeFrom=scene@20）：20 + 19 + 18 = 57；串行终点 57 是否恰至 lateUntil(57)：是。模板顺序：paired-interference → single-fine-stop。
- 实时排程是否在 lateUntil 前结束：否（合成时钟下以实际尝试 tick 为准，模板时间用于交接预期）；首段落在套件窗口 [20,46]：否。
- 选择后果：留下 a1+a2 同一合门序列的互相干扰证据；新件 b9 在本分配窗口只能拿到范围较宽的独立观测，细门稳核对排入套件释放后的接管段。

## 4. 实际行程试验与阶段追溯
- **PAIR-TRIAL-001**（TRIAL-001，paired-close，脚本=clean，目标=a2）scene 45→64，阶段 18，状态=completed
  - 命令 cmd-PAIR-TRIAL-001-a1 → a1@legacy：sent scene@45 / field 3100000ms；回执=received(b2)
  - 命令 cmd-PAIR-TRIAL-001-a2 → a2@legacy：sent scene@46 / field 3100120ms；回执=received(b2)
  - 回读判读 a1：accepted=true；停稳=true(380ms)；材料回弹=0；门缝=0.52~0.78mm/fine；阻断=[无]
  - 回读判读 a2：accepted=true；停稳=true(380ms)；材料回弹=0；门缝=0.5~0.8mm/fine；阻断=[无]
- **SINGLE-TRIAL-002**（TRIAL-002，single-fine-stop，脚本=fine，目标=b9）scene 65→81，阶段 15，状态=completed
  - 命令 cmd-SINGLE-TRIAL-002-b9 → b9@modern：sent scene@65 / field 4200000ms；回执=received(b3)
  - 回读判读 b9：accepted=true；停稳=true(660ms)；材料回弹=0；门缝=0.58~0.7mm/fine；阻断=[无]

## 5. 成组复核结论
### 复核组 east / attempt PAIR-TRIAL-001：通过（合测干涉已排除，各扇以独立证据证明到位）
- 同一闭合事件可信：是（两路关门开始相差 120ms ≤ 350ms，且有独立设备回读，可按同一合门事件复核干涉。）
- 先后顺序：a1-before-a2；可核实范围：无（命令已关联）
  - a1: 磁合@3100430 保持=true；停稳=true（380ms）；门缝=0.52,0.78(fine)；最终位置证明=true
  - a2: 磁合@3100630 保持=true；停稳=true（380ms）；门缝=0.5,0.8(fine)；最终位置证明=true
- 说明：两路同事件时间可信，且各成员均以角度停稳+细门缝独立证明最终位置；合测干涉已排除。

## 6. 未结与指向复验
- 无未结指令。

## 7. 变更与断接 reconcile

## 8. 审计轨迹（最近）
- scene@29 验收台 replay-history：回放契约原始来件 8 条至 scene@29
- scene@43 验收台 adopt-signoff：认养 a1 的实物签收 h2（y2，来源 handover）；该门可独立继续用，不参与本次门号消耗。
- scene@43 验收台 assess-history：a2/q4 判定未完成取证：回弹+宽缝+接点先吸后断，开立有明确指向的合门复验指令。
- scene@43 验收台 assess-history：b9/q6 仅为初步一致，开立便携套件细门稳核对指令。
- scene@43 验收台 claim-handover：下一班验收组/夜班验收员·林 领取带两扇东组门的移交单；acceptPart=true，已交 a1 实物签收 h2 予以保留。
- scene@43 验收台 plan-kit：选择套件方案 A 合门干扰复验；首段 scene 43→62，接管段 62→80
- scene@45 验收台 start-paired-trial：安排东组合门实际行程试验 TRIAL-001（PAIR-TRIAL-001，脚本=clean）；目标 a2 取证，a1 为同事件参与者。
- scene@44 验收台 record-mount：门扇 a1 安装方向 left 经独立设备 hinge 回读（scene@44）
- scene@63 验收台 finish-paired-trial：PAIR-TRIAL-001 完成 18 个结果阶段；同事件可信=true；顺序=a1-before-a2
- scene@63 验收台 group-review：成组复核 RV-001：a1 维持实物签收 h2 的独立移交结论；本次共享事件仅用于干涉旁证，不重新签发、不消耗门号。
- scene@63 验收台 group-review：成组复核 RV-001 通过：a2 以本次合门序列的角度停稳+细门缝独立证明最终位置，验收成立。
- scene@65 验收台 start-single-fine：安排 b9 单门停稳细核对 TRIAL-002（SINGLE-TRIAL-002），占用唯一套件 uk2。
- scene@80 验收台 finish-single-fine：SINGLE-TRIAL-002 完成；停稳=true；门缝=0.58~0.7(fine)；accepted=true
- scene@80 验收台 accept-single：b9 单门停稳细核对 TRIAL-002 验收通过：安装方向来自 hinge/left；角度曲线末段稳定 660ms（阈值容差 0.2°）；门缝细测区间 0.58~0.7mm（宽 0.12）
- scene@80 验收台 confirm-signed-off：对已签收门 a1（h2）做重复确认 #1：领取时核对实物签收，重复确认留痕；不分配试验门号，不消耗 a2/b9 的未结束编号。
