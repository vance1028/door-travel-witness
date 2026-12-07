import { deriveConfig, segmentDefinitions } from './contract.mjs';

/**
 * 唯一贴门缝便携套件 uk2 的排程与交班看板。
 * 约束（全部来自 fixtures/session.json parameters）：
 *  - kit.count = 1：两个读数需求占同一装置，严禁并行；
 *  - 每段时长 = mount(贴装) + 量测(pair/one)，与 alternatives.*Duration 对齐；
 *  - slot [20,46] 是本批套件可执行窗口；freeFrom=20 起算的串行两段
 *    19+18=37，20+37=57 恰为 handoff.lateUntil；
 *  - 领取时刻 receiveAt=handoff.at=43，acceptPart=true 表示可领取“已交部分+未结指令”。
 * 时间单位均为 sceneTick（台架整数时钟），与波形 fieldMs 无关。
 */

export function planKitAllocation(contract, { choice = 'paired', nowTick = null, startTick = null } = {}) {
  const cfg = deriveConfig(contract);
  const segs = segmentDefinitions(cfg);
  if (!segs[choice]) throw new Error(`未知套件分配选择: ${choice}`);
  const first = segs[choice];
  const secondKey = choice === 'paired' ? 'single' : 'paired';
  const second = segs[secondKey];

  const claimTick = nowTick ?? cfg.handoff.receiveAtTick;
  // 计划起点：显式指定 > 当前台架时钟/领取时刻 > 契约 freeFrom（合同模板用）。
  const t0 = startTick ?? Math.max(claimTick, cfg.alternatives.freeFromTick);

  const build = (seg, start, position) => {
    const mountEnd = start + seg.mountTicks;
    const end = mountEnd + seg.measureTicks;
    return {
      key: seg.key,
      label: seg.label,
      kind: seg.kind,
      requires: seg.requires,
      position, // 'first' | 'queued'
      startTick: start,
      mountStartTick: start,
      mountEndTick: mountEnd,
      measureStartTick: mountEnd,
      endTick: end,
      durationTicks: seg.durationTicks,
      mountTicks: seg.mountTicks,
      measureTicks: seg.measureTicks,
      tradeoff: seg.tradeoffIfFirst,
      fitsKitSlot: end <= cfg.kit.slotEnd && start >= cfg.kit.slotStart,
    };
  };

  const firstPlan = build(first, t0, 'first');
  // 串行：第二段必须等第一段释放套件（含其贴装与量测）后才能贴装。
  const secondPlan = build(second, firstPlan.endTick, 'queued');

  const serialEnd = secondPlan.endTick;
  const canonicalStart = cfg.alternatives.freeFromTick;
  const canonicalSerialEnd = canonicalStart + first.durationTicks + second.durationTicks;
  let canonCursor = canonicalStart;
  const canonicalSegments = [first, second].map((segDef) => {
    const seg = { key: segDef.key, label: segDef.label, startTick: canonCursor, endTick: canonCursor + segDef.durationTicks, durationTicks: segDef.durationTicks };
    canonCursor = seg.endTick;
    return seg;
  });

  return {
    kit: { id: cfg.kit.id, count: cfg.kit.count, portable: true, slotStart: cfg.kit.slotStart, slotEnd: cfg.kit.slotEnd },
    choice,
    claimTick,
    horizon: { slotStart: cfg.kit.slotStart, slotEnd: cfg.kit.slotEnd, lateUntil: cfg.handoff.lateUntilTick, freeFrom: cfg.alternatives.freeFromTick },
    segments: [firstPlan, secondPlan],
    first: firstPlan,
    queued: secondPlan,
    takeover: {
      segmentKey: secondPlan.key,
      kitReleasedAtTick: firstPlan.endTick,
      earliestAttachTick: firstPlan.endTick,
      earliestResultAtTick: secondPlan.endTick,
      note: `套件 ${cfg.kit.id} 在 ${firstPlan.key} 段于 scene@${firstPlan.endTick} 释放；接班方可在该时刻贴装并接管「${second.label}」，预计 scene@${secondPlan.endTick} 出结果。`,
    },
    noParallel: true,
    overlap: null,
    // 合同模板：从 freeFrom 串行两段，结束是否恰好落在 lateUntil。
    canonical: {
      order: [first.key, second.key],
      startTick: canonicalStart,
      endTick: canonicalSerialEnd,
      segments: canonicalSegments,
      endsAtLateUntil: canonicalSerialEnd === cfg.handoff.lateUntilTick,
      arithmetic: `${canonicalStart} + ${first.durationTicks} + ${second.durationTicks} = ${canonicalSerialEnd}`,
    },
    live: {
      startTick: t0,
      serialEndTick: serialEnd,
      fitsLateDeadline: serialEnd <= cfg.handoff.lateUntilTick,
      firstFitsSlot: firstPlan.fitsKitSlot,
      queuedAfterSlot: !secondPlan.fitsKitSlot,
    },
    consequence: first.tradeoffIfFirst,
  };
}

/**
 * 构造交班看板（领取时一眼可见：已交范围 / 需要设备 / 另一段何时接过来）。
 * state 为 InspectionService 的工单状态；plan 为 planKitAllocation 结果（可空）。
 */
export function buildHandoverBoard(contract, state, plan = null) {
  const cfg = deriveConfig(contract);
  const leafView = Object.values(state.leaves).map((l) => ({
    id: l.id,
    setId: l.setId,
    role: l.role,
    side: l.side ?? null,
    hingeSource: l.mount ? { device: l.mount.sourceDevice, hinge: l.mount.hinge, sceneAt: l.mount.sceneAt, transportBoot: l.mount.transportBoot } : null,
    installRevision: l.installRevision,
    status: l.status,
    signoff: l.signoff ? { ticket: l.signoff.ticket, team: l.signoff.team, atScene: l.signoff.atScene, sourceDevice: l.signoff.sourceDevice, stage: l.signoff.stage, supersededByRevision: l.signoff.supersededByRevision ?? null } : null,
    acceptanceBasis: l.acceptance?.basis ?? null,
    openDirectives: l.directives.filter((d) => d.open).map((d) => d.code),
    evidenceGrade: l.latestGrade ?? null,
  }));

  const handedScope = {
    signedOff: leafView.filter((l) => l.signoff),
    independentlyConfirmed: cfg.topology.independentlyVerified.map((id) => leafView.find((l) => l.id === id)).filter(Boolean),
    openForEvidence: leafView.filter((l) => ['evidence-pending', 'trialing', 'registered', 'change-pending'].includes(l.status)),
    acceptedThisRound: leafView.filter((l) => l.status === 'accepted'),
  };

  const equipment = contract.devices.map((d) => ({
    id: d.id,
    mode: d.mode,
    role: DEVICE_ROLE[d.id] ?? d.id,
    endpoint: state.addresses?.devices?.[d.id]?.port ? `${state.addresses.devices[d.id].mode}://127.0.0.1:${state.addresses.devices[d.id].port}` : d.mode,
    port: state.addresses?.devices?.[d.id]?.port ?? null,
    profileBoot: d.boot,
    portable: d.id === 'gap',
    carriesKit: d.id === 'gap',
  }));

  const directives = Object.values(state.leaves).flatMap((l) =>
    l.directives.filter((d) => d.open).map((d) => ({ leaf: l.id, ...d })));

  return {
    orderId: state.id,
    kind: 'shift-handover',
    floor: state.floor,
    generatedAt: new Date().toISOString(),
    claim: state.claim ?? null,
    contractAnchors: {
      handoffAtTick: cfg.handoff.atTick,
      receiveAtTick: cfg.handoff.receiveAtTick,
      acceptPart: cfg.handoff.acceptPart,
      lateUntilTick: cfg.handoff.lateUntilTick,
      kitSlot: [cfg.kit.slotStart, cfg.kit.slotEnd],
    },
    handedScope,
    leaves: leafView,
    equipment,
    kit: plan?.kit ?? { id: cfg.kit.id, count: cfg.kit.count, portable: true },
    allocation: plan ? {
      choice: plan.choice,
      first: plan.first ? { key: plan.first.key, label: plan.first.label, startTick: plan.first.startTick, endTick: plan.first.endTick } : null,
      queued: plan.queued ? { key: plan.queued.key, label: plan.queued.label, startTick: plan.queued.startTick, endTick: plan.queued.endTick } : null,
      takeover: plan.takeover,
      consequence: plan.consequence,
      canonical: plan.canonical,
      live: plan.live,
    } : null,
    directives,
    recentAudit: state.audit.slice(-12).reverse(),
  };
}

export const DEVICE_ROLE = {
  legacy: '老门磁接点终端（contact，只报吸合有无；循环号会重用）',
  modern: '新门角度曲线终端（angle，回弹/回程波形）',
  hinge: '铰链/安装方向独立测量终端（mount，UDP 推送）',
  gap: '门缝测量器通道（承载唯一便携套件 uk2 的 gap 区间读数）',
  handover: '移交单/实物签收终端（handover ticket/stage）',
  controller: '现场控制端（advance/inject/isolate/restart/drop-reply/commands）',
};

/** 有明确指向的复验指令（换班/选择另一方案后，未核验门必须拿到这种指令）。 */
export function makeDirective({ leaf, code, target, direction, reason, required }) {
  return {
    id: `DIR-${leaf}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    leaf,
    code,
    target, // 指向具体 run / 序列 / 调整
    direction, // 例如 'right-hinge / east 组第二位'
    reason,
    required,
    open: true,
    createdAt: new Date().toISOString(),
  };
}

/** 生成可打印/可下载的中文验收与移交报告（纯数据 -> Markdown）。 */
export function renderReportMarkdown(state, board, reviews = []) {
  const L = [];
  L.push(`# 本地模拟楼层 门扇验收与维保移交报告`);
  L.push('');
  L.push(`- 工单：${state.id}　楼层：${state.floor}　生成：${new Date().toLocaleString('zh-CN')}`);
  if (state.claim) L.push(`- 本班领取：${state.claim.team} / ${state.claim.operator}　领取场景钟 scene@${state.claim.atTick}`);
  L.push(`- 系统边界：仅连接本地合成门、测量器与验收台（127.0.0.1），不接真实防火设备。`);
  L.push('');
  L.push('## 1. 已交范围（领取时可见）');
  for (const l of board.leaves) {
    const sign = l.signoff ? `；实物签收 ${l.signoff.ticket}（${l.signoff.team}，scene@${l.signoff.atScene}，来源 ${l.signoff.sourceDevice}）` : '';
    const side = l.side ? `，方向 ${l.side}（来源 ${l.hingeSource?.device ?? '?'}）` : '，方向待 mount 来件';
    L.push(`- **${l.id}**（${l.setId}/${l.role}）：状态 \`${l.status}\`${side}${sign}`);
    if (l.acceptanceBasis) L.push(`  - 验收依据：${l.acceptanceBasis.join('；')}`);
    if (l.openDirectives.length) L.push(`  - 未结指令：${l.openDirectives.join('、')}`);
  }
  L.push('');
  L.push('## 2. 需要的设备');
  for (const e of board.equipment) {
    L.push(`- ${e.id}（${e.mode}${e.port ? `，端口 ${e.port}` : ''}）：${e.role}${e.portable ? '　**唯一便携、不可并行**' : ''}`);
  }
  L.push('');
  L.push('## 3. 唯一门缝套件的分配与接管时刻');
  if (board.allocation) {
    const a = board.allocation;
    L.push(`- 本次选择：**${a.choice === 'paired' ? 'A 互相干扰复验（合门序列）' : 'B 新件单门停稳细核对'}**`);
    L.push(`- 实时排程（领取 scene@${board.claim?.atTick ?? '-'} 起）：首段 ${a.first.label}　scene ${a.first.startTick}→${a.first.endTick}`);
    L.push(`- 排队段：${a.queued.label}　scene ${a.queued.startTick}→${a.queued.endTick}`);
    L.push(`- 接管：${a.takeover.note}`);
    L.push(`- 合同模板（freeFrom=scene@${a.canonical.startTick}）：${a.canonical.arithmetic}；串行终点 ${a.canonical.endTick} 是否恰至 lateUntil(${board.contractAnchors.lateUntilTick})：${a.canonical.endsAtLateUntil ? '是' : '否'}。模板顺序：${a.canonical.order.join(' → ')}。`);
    L.push(`- 实时排程是否在 lateUntil 前结束：${a.live.fitsLateDeadline ? '是' : '否（合成时钟下以实际尝试 tick 为准，模板时间用于交接预期）'}；首段落在套件窗口 [${board.contractAnchors.kitSlot.join(',')}]：${a.live.firstFitsSlot ? '是' : '否'}。`);
    L.push(`- 选择后果：${a.consequence}`);
  } else {
    L.push('- 尚未选择套件分配方案；领取响应同时给出 A/B 两套排程。');
  }
  L.push('');
  L.push('## 4. 实际行程试验与阶段追溯');
  const attempts = Object.values(state.attempts ?? {});
  if (!attempts.length) L.push('- 尚无实际试验。');
  for (const at of attempts) {
    L.push(`- **${at.id}**（${at.trialNo}，${at.kind}，脚本=${at.scenario}，目标=${(at.targets ?? []).join('+')}）scene ${at.sceneStartTick}→${at.sceneEndTick}，阶段 ${at.stages?.length ?? 0}，状态=${at.status}`);
    for (const c of at.commands ?? []) {
      L.push(`  - 命令 ${c.id} → ${c.leaf}@${c.device}：sent scene@${c.sentTick} / field ${c.sentAtMs}ms；回执=${c.receiptType ?? '无'}${c.receiptBoot != null ? `(b${c.receiptBoot})` : ''}${c.error ? `；错误=${c.error}` : ''}`);
    }
    const evalMap = at.leafEvaluations ?? {};
    for (const [leaf, ev] of Object.entries(evalMap)) {
      if (!ev) continue;
      L.push(`  - 回读判读 ${leaf}：accepted=${ev.accepted}；停稳=${ev.waveform.settled}(${ev.waveform.stableForMs}ms)；材料回弹=${ev.waveform.materialRebounds.length}；门缝=${ev.gap.best ? `${ev.gap.best.range.join('~')}mm/${ev.gap.best.grade}` : '无'}；阻断=[${ev.blockers.join(',') || '无'}]`);
    }
    if (at.orderAnalysis) L.push(`  - 顺序可核实范围：order=${at.orderAnalysis.order}，range=${JSON.stringify(at.orderAnalysis.range)}`);
  }
  L.push('');
  L.push('## 5. 成组复核结论');
  if (!reviews.length) L.push('- 尚无成组复核记录。');
  for (const r of reviews) {
    L.push(`### 复核组 ${r.group} / attempt ${r.attemptId}：${verdictZh(r.verdict)}`);
    L.push(`- 同一闭合事件可信：${r.sharedCloseCredible ? '是' : '否'}（${r.sharedReason ?? r.shared?.reason ?? ''}）`);
    const order = r.orderAnalysis?.order ?? r.order ?? null;
    const range = r.orderAnalysis?.range ?? r.range ?? null;
    if (order) L.push(`- 先后顺序：${order}；可核实范围：${range ? JSON.stringify(range) : '无（命令已关联）'}`);
    for (const s of r.stages) {
      L.push(`  - ${s.leaf}: 磁合@${s.contactFirstEngageMs ?? '-'} 保持=${s.contactPersisted}；停稳=${s.settled}（${s.settleForMs}ms）；门缝=${s.gap ? `${s.gap.range}(${s.gap.grade})` : '-'}；最终位置证明=${s.finalPositionProven}${s.blockers.length ? `；阻断=${s.blockers.join(',')}` : ''}`);
    }
    for (const reason of r.reasons) L.push(`- 说明：${reason}`);
  }
  L.push('');
  L.push('## 6. 未结与指向复验');
  if (!board.directives.length) L.push('- 无未结指令。');
  for (const d of board.directives) {
    L.push(`- [${d.leaf}] ${d.code} → ${d.target}；方向：${d.direction}；要求：${d.required}。原因：${d.reason}`);
  }
  L.push('');
  L.push('## 7. 变更与断接 reconcile');
  for (const c of state.changes ?? []) {
    L.push(`- ${c.at ?? ''} ${c.type}：${c.detail}`);
    if (c.impact) L.push(`  - 影响：旧证据 ${c.impact.oldEvidenceIds.length} 条保留可查但对 r${c.impact.revision} 失效；验收受影响=${c.impact.acceptanceAffected}；下次要求：${c.impact.nextRequired.join('；')}`);
  }
  for (const rc of state.reconciliations ?? []) {
    L.push(`- reconcile ${rc.device}：${rc.summary}`);
    if (rc.ended?.length) L.push(`  - 已真实结束：${rc.ended.join('；')}`);
    if (rc.inFlight?.length) L.push(`  - 仍在途需重办：${rc.inFlight.join('；')}`);
  }
  L.push('');
  L.push('## 8. 审计轨迹（最近）');
  for (const a of state.audit.slice(-30)) L.push(`- scene@${a.atTick ?? '-'} ${a.actor} ${a.action}：${a.detail ?? ''}`);
  L.push('');
  return L.join('\n');
}

export function verdictZh(v) {
  return {
    pass: '通过（合测干涉已排除，各扇以独立证据证明到位）',
    'interference-detected': '发现先后干涉/到位前回弹，整组不通过',
    'sequence-unverified': '同一合门序列不可信/顺序未知，需同步开始复验',
    inconclusive: '证据不足，不能验收',
    accepted: '验收通过',
    rejected: '驳回',
  }[v] ?? v;
}
