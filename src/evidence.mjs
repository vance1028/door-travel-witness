import { deriveConfig } from './contract.mjs';

/**
 * 证据域：把台架外层信封 + 现场 body 归一化为 EvidenceRecord，
 * 并实现任务里的全部取证判据。全部为纯函数，便于 node:test 直接构造样本验证。
 *
 * 关键立场（来自现场契约 docs/terminals.md 与任务书）：
 *  1. contact.engaged 只证明磁接点吸合，不是门停在最终位置的证据；
 *  2. 同一扇门的安装方向(mount/hinge 设备)、左右顺序(set 配置 + mount 佐证)、
 *     试验回读(angle/gap/contact)来自不同设备、不同代次，不能互相替代；
 *  3. 循环号 count / 外层 index 在本地重启后会重用，事件身份必须是
 *     (sourceDevice, transportBoot, index)，业务关联再用 leaf/run/时间窗；
 *  4. 角度波形必须与门缝区间、铰链支持方向/左右顺序互相印证；
 *  5. 合门序列要追尝试开始时间与结果阶段，排除“隔开单测到位、合测先后干涉”。
 */

export const ISSUE = {
  CONTACT_ONLY: 'CONTACT_ONLY_NOT_FINAL',
  CONTACT_DROPPED: 'CONTACT_DROPPED_BEFORE_SEAT',
  MATERIAL_REBOUND: 'MATERIAL_REBOUND',
  REBOUND_OUT_OF_WINDOW: 'REBOUND_OUT_OF_WINDOW',
  WAVEFORM_UNSTABLE: 'WAVEFORM_NOT_SETTLED',
  ANGLE_GAP_MISMATCH: 'ANGLE_GAP_DIRECTION_MISMATCH',
  GAP_OUT_OF_DECLARED: 'GAP_OUT_OF_DECLARED_RANGE',
  GAP_TOO_WIDE: 'GAP_RANGE_TOO_WIDE_FOR_FINAL',
  MOUNT_MISSING: 'INSTALL_DIRECTION_MISSING',
  ORDER_NOT_CORROBORATED: 'PAIR_ORDER_NOT_CORROBORATED',
  CYCLE_REUSE: 'CYCLE_NUMBER_REUSED_ACROSS_GENERATION',
  GENERATION_GAP: 'HISTORY_GENERATION_GAP',
  SHARED_EVENT_UNCREDIBLE: 'SHARED_CLOSE_EVENT_NOT_CREDIBLE',
  ORDER_UNKNOWN: 'CLOSE_ORDER_UNKNOWN',
  ISOLATED_PASS_COMBINED_RISK: 'ISOLATED_PASS_COMBINED_INTERFERENCE_RISK',
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_FINAL_POSITION_EVIDENCE',
  REVISION_STALE: 'EVIDENCE_STALE_AFTER_HINGE_CHANGE',
};

let recordSeq = 0;

/** 归一化一条设备事件信封（gateway 收到的 push 或 read 历史事件同构）。 */
export function normalizeEnvelope(msg, { receivedAt = null } = {}) {
  if (!msg || typeof msg !== 'object' || !msg.kind) return null;
  const body = msg.body && typeof msg.body === 'object' ? msg.body : {};
  const rec = {
    uid: `ev-${(++recordSeq).toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    id: `${msg.device}#b${msg.boot}#i${msg.index}`,
    sourceDevice: msg.device,
    transportBoot: msg.boot ?? null,
    index: msg.index ?? null,
    sceneAt: Number.isInteger(msg.at) ? msg.at : (msg.at ?? null),
    kind: msg.kind,
    leaf: body.leaf ?? null,
    run: body.run ?? null,
    kit: body.kit ?? null,
    // contact / angle body 自带的模块代次与循环号，与外层 transportBoot 是两个命名空间。
    fieldBoot: body.boot ?? null,
    count: Number.isInteger(body.count) ? body.count : (body.count ?? null),
    direction: body.direction ?? null,
    deg: typeof body.deg === 'number' ? body.deg : null,
    engaged: typeof body.engaged === 'boolean' ? body.engaged : null,
    hinge: body.hinge ?? null,
    range: Array.isArray(body.range) ? body.range.map(Number) : null,
    team: body.team ?? null,
    ticket: body.ticket ?? null,
    stage: body.stage ?? null,
    // 波形/现场毫秒时间优先 body.at；门缝用 physicalAt。
    fieldMs: typeof body.at === 'number' ? body.at : null,
    physicalMs: typeof body.physicalAt === 'number' ? body.physicalAt : null,
    raw: body,
    receivedAt,
  };
  return rec;
}

/** 事件的现场时间（毫秒），没有则回退到台架 tick（仅用于排序，不做毫秒阈值运算）。 */
export function eventTimeMs(rec) {
  if (rec.fieldMs != null) return rec.fieldMs;
  if (rec.physicalMs != null) return rec.physicalMs;
  return rec.sceneAt ?? 0;
}

/**
 * 标注 contact 循环号复用/回绕。
 * 权威顺序是 (transportBoot, index)；count 只是门盒循环号，重启后会重用。
 * 返回 { notes, byLeaf }。
 */
export function annotateContactCycles(records) {
  const contacts = records
    .filter((r) => r.kind === 'contact')
    .sort((a, b) =>
      a.transportBoot - b.transportBoot || a.index - b.index || a.sceneAt - b.sceneAt);
  const notes = [];
  const seenCycle = new Map(); // leaf -> Map(cycleKey -> first record id)
  let prevByLeaf = new Map();
  for (const rec of contacts) {
    const leaf = rec.leaf ?? '_';
    const cycleKey = `${rec.fieldBoot ?? rec.transportBoot}:${rec.count}`;
    if (!seenCycle.has(leaf)) seenCycle.set(leaf, new Map());
    const cycles = seenCycle.get(leaf);
    const prev = prevByLeaf.get(leaf);
    rec.cycleKey = cycleKey;
    rec.cycleReused = false;
    rec.countWrap = false;
    if (cycles.has(cycleKey) && cycles.get(cycleKey) !== rec.id) {
      rec.cycleReused = true;
      notes.push({
        code: ISSUE.CYCLE_REUSE,
        leaf,
        cycleKey,
        firstId: cycles.get(cycleKey),
        reusedId: rec.id,
        detail: `循环号 ${rec.count}（模块代次 ${rec.fieldBoot ?? '?'}）在不同事件身份上重复出现，按重启重用处理，不得合并为同一事件。`,
      });
    } else {
      cycles.set(cycleKey, rec.id);
    }
    if (prev && typeof prev.count === 'number' && typeof rec.count === 'number') {
      if (rec.count < prev.count) {
        if (prev.count === 65535 && rec.count === 0) {
          rec.countWrap = true;
          notes.push({
            code: 'COUNT_WRAP_UINT16',
            leaf,
            at: rec.sceneAt,
            detail: `contact count 由 ${prev.count} 回绕到 ${rec.count}（uint16 正常回绕），顺序仍以信封 index 为准。`,
          });
        } else {
          rec.cycleReused = true;
          notes.push({
            code: ISSUE.CYCLE_REUSE,
            leaf,
            at: rec.sceneAt,
            detail: `contact count 从 ${prev.count} 回到 ${rec.count}，符合本地重启重用循环号；跨代次读回不得按同口径解释。`,
          });
        }
      }
    }
    prevByLeaf.set(leaf, rec);
  }
  return { notes, contacts };
}

/** 接触线时间线：吸合时刻、是否在窗内保持、是否中途断开。 */
export function evaluateContactTimeline(contacts, { startMs = null, endMs = null } = {}) {
  const list = [...contacts]
    .filter((c) => c.kind === 'contact')
    .sort((a, b) => eventTimeMs(a) - eventTimeMs(b));
  const inWindow = list.filter((c) => {
    const t = eventTimeMs(c);
    return (startMs == null || t >= startMs) && (endMs == null || t <= endMs);
  });
  const engaged = inWindow.filter((c) => c.engaged === true);
  const dropped = inWindow.filter((c) => c.engaged === false);
  const firstEngaged = engaged[0] ?? null;
  const lastEngaged = engaged.at(-1) ?? null;
  // 吸合之后又出现断开，说明磁接点没有保持到停稳（被推/回弹/干涉）。
  const droppedAfterEngage = dropped.filter((d) => firstEngaged && eventTimeMs(d) > eventTimeMs(firstEngaged));
  return {
    all: inWindow,
    engagedMoments: engaged.map((c) => ({ id: c.id, atMs: eventTimeMs(c), count: c.count, boot: c.transportBoot })),
    dropMoments: dropped.map((c) => ({ id: c.id, atMs: eventTimeMs(c), count: c.count })),
    firstEngagedAtMs: firstEngaged ? eventTimeMs(firstEngaged) : null,
    lastEngagedAtMs: lastEngaged ? eventTimeMs(lastEngaged) : null,
    persisted: engaged.length > 0 && droppedAfterEngage.length === 0,
    falsePassRisk: engaged.length > 0 && droppedAfterEngage.length > 0,
    // 磁合时刻早于波形稳定/门缝证据时，明确标注它不能作为到位证据。
    engagementBeforeSettle(settleAtMs) {
      return firstEngaged && settleAtMs != null && eventTimeMs(firstEngaged) < settleAtMs;
    },
  };
}

/**
 * 角度波形判读。
 * samples: 该 run 的 angle 归一化记录。
 * 返回材料回弹、观察窗内回弹、末段稳定时长与是否停稳。
 */
export function evaluateWaveform(samples, cfg) {
  const w = cfg.rebound;
  const sorted = [...samples].filter((s) => s.kind === 'angle' && s.deg != null)
    .sort((a, b) => eventTimeMs(a) - eventTimeMs(b));
  const materialRebounds = [];
  for (const s of sorted) {
    const magnitude = Math.abs(s.deg);
    if (s.direction === 'rebound' && magnitude >= w.materialReboundDeg) {
      materialRebounds.push({
        id: s.id, atMs: eventTimeMs(s), deg: s.deg, direction: s.direction,
        magnitude, threshold: w.materialReboundDeg, run: s.run, sourceDevice: s.sourceDevice,
      });
    }
  }
  const lastMotion = sorted.at(-1) ?? null;
  const lastRebound = materialRebounds.at(-1) ?? null;

  // 末段稳定判据：从最后一个样本向前取连续“近零”后缀，要求该后缀时间跨度
  // 至少 observationMs（350ms），且终端角度进入 settleEps。这样单个终点样本
  // 不能冒充“停稳核对”，而回升后重新收敛的曲线也能被正确度量。
  const stableEps = w.settleEpsDeg + 0.05;
  const terminal = sorted.at(-1) ?? null;
  const terminalDeg = terminal ? Math.abs(terminal.deg) : null;
  const terminalStable = terminalDeg != null && terminalDeg <= stableEps;
  const stableTail = [];
  if (terminalStable) {
    for (let k = sorted.length - 1; k >= 0; k -= 1) {
      if (Math.abs(sorted[k].deg) <= stableEps) stableTail.unshift(sorted[k]);
      else break;
    }
  }
  const stableForMs = stableTail.length >= 2
    ? eventTimeMs(stableTail.at(-1)) - eventTimeMs(stableTail[0])
    : 0;
  const settled = sorted.length > 0 && terminalStable && stableForMs >= w.observationMs - 1;
  return {
    samples: sorted.map((s) => ({ id: s.id, atMs: eventTimeMs(s), deg: s.deg, direction: s.direction, run: s.run })),
    materialRebounds,
    lastReboundAtMs: lastRebound ? lastRebound.atMs : null,
    terminalDeg,
    stableForMs,
    observationMs: w.observationMs,
    settleEpsDeg: w.settleEpsDeg,
    settled,
    sufficient: sorted.length >= 3, // 曲线至少要有 Approach/近位/末段多个点
  };
}

/** 门缝区间判读：是否在声明区间内、宽度等级、能否单独证明最终停位。 */
export function evaluateGap(gapRecs, cfg) {
  const a = cfg.alternatives;
  const recs = gapRecs.filter((g) => g.kind === 'gap' && Array.isArray(g.range))
    .sort((x, y) => eventTimeMs(x) - eventTimeMs(y));
  const readings = recs.map((g) => {
    const [lo, hi] = g.range;
    const width = Math.round((hi - lo) * 1000) / 1000;
    const withinDeclared = lo >= a.declaredGapLowMm - 1e-9 && hi <= a.declaredGapHighMm + 1e-9;
    const grade = width <= cfg.fineGapWidthMm ? 'fine' : 'wide-range';
    return {
      id: g.id, kit: g.kit, leaf: g.leaf, run: g.run, atMs: eventTimeMs(g),
      range: [lo, hi], width, withinDeclared, grade, sourceDevice: g.sourceDevice,
    };
  });
  const best = readings.reduce((acc, r) => (!acc || r.width < acc.width ? r : acc), null);
  const provesFinalStop = !!best && best.withinDeclared && best.grade === 'fine';
  return { readings, best, provesFinalStop, declared: [a.declaredGapLowMm, a.declaredGapHighMm] };
}

/**
 * 三源方向一致性：
 *  - mount 设备给出安装铰链侧（支持方向）；
 *  - 组配置的左右顺序必须被 mount 佐证（east=[a1,a2]，a2 mount=right ⇒ a1=left）；
 *  - 波形相位（return 趋向落座 / rebound 反向）必须与门缝宽窄相互印证。
 * 返回 { ok, checks:[{code,ok,detail}] }。
 */
export function checkDirectionConsistency({ leaf, mountRec, expectedSide, waveform, gap }) {
  const checks = [];
  if (!mountRec) {
    checks.push({ code: ISSUE.MOUNT_MISSING, ok: false, detail: `门扇 ${leaf} 缺少来自 hinge/mount 设备的安装方向记录。` });
  } else {
    checks.push({
      code: 'MOUNT_SOURCE_INDEPENDENT', ok: true,
      detail: `安装方向 ${mountRec.hinge} 来自独立设备 ${mountRec.sourceDevice}（代次 b${mountRec.transportBoot}，scene@${mountRec.sceneAt}）。`,
    });
    if (expectedSide && mountRec.hinge !== expectedSide) {
      checks.push({
        code: ISSUE.ORDER_NOT_CORROBORATED, ok: false,
        detail: `配置顺序推定 ${leaf} 为 ${expectedSide}，但 mount 回读为 ${mountRec.hinge}，左右顺序与安装方向冲突。`,
      });
    } else {
      checks.push({ code: ISSUE.ORDER_NOT_CORROBORATED, ok: true, detail: `mount 方向 ${mountRec.hinge} 与组内左右顺序一致。` });
    }
  }

  if (waveform && gap) {
    const rebound = waveform.materialRebounds.length > 0;
    const wideGap = gap.best && gap.best.grade === 'wide-range';
    const fineGap = gap.provesFinalStop;
    if (rebound && fineGap) {
      checks.push({ code: ISSUE.ANGLE_GAP_MISMATCH, ok: false, detail: '波形出现材料回弹，但门缝却是细窄终态区间，角度曲线与门缝不符。' });
    } else if (!rebound && wideGap && waveform.settled) {
      checks.push({ code: ISSUE.ANGLE_GAP_MISMATCH, ok: false, detail: '波形已稳定到近零，但门缝仍是宽区间，角度与门缝支持的位置不符。' });
    } else if (rebound && wideGap) {
      checks.push({ code: 'ANGLE_GAP_CORROBORATE_REBOUND', ok: true, detail: '回弹角度与较宽门缝互相印证：门在到位前被推/干涉，缝被重新拉开。' });
    } else if (!rebound && waveform.settled && (fineGap || (gap.best && gap.best.withinDeclared))) {
      checks.push({ code: 'ANGLE_GAP_CORROBORATE_SEAT', ok: true, detail: '回程角度收敛到零并保持，与窄/声明内门缝共同支持最终停位。' });
    } else {
      checks.push({ code: 'ANGLE_GAP_INCONCLUSIVE', ok: false, detail: '角度与门缝的组合尚不足以互相印证（样本不足或等级不够）。' });
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * 单扇门在一次试验口径下的综合取证结论。
 * 必须同时满足：当前安装修订、方向一致、波形停稳（或历史故障被新试验排除）、
 * 门缝证明最终停位；contact 只作为阶段旁证。
 */
export function evaluateLeafTrial({ leaf, mountRec = null, contacts = [], angleSamples = [], gapRecs = [], cfg, revisionMatch = true }) {
  const blockers = [];
  const warnings = [];
  const contact = evaluateContactTimeline(contacts);
  const waveform = evaluateWaveform(angleSamples, cfg);
  const gap = evaluateGap(gapRecs, cfg);
  const expectedSide = expectedSideFor(leaf, cfg);
  const direction = checkDirectionConsistency({ leaf, mountRec, expectedSide, waveform, gap });

  if (!revisionMatch) blockers.push(ISSUE.REVISION_STALE);
  if (!mountRec) blockers.push(ISSUE.MOUNT_MISSING);
  if (!direction.ok) blockers.push(...direction.checks.filter((c) => !c.ok).map((c) => c.code));

  if (contact.engagedMoments.length && !contact.persisted) {
    blockers.push(ISSUE.CONTACT_DROPPED);
  }
  if (contact.engagedMoments.length && contact.firstEngagedAtMs != null) {
    const settleAt = waveform.terminalDeg != null ? eventTimeMs(waveform.samples.at(-1)) : null;
    if (contact.engagementBeforeSettle(settleAt)) {
      warnings.push(ISSUE.CONTACT_ONLY); // 磁合早于停稳：不能拿吸合当到位
    }
  }
  if (contact.engagedMoments.length && !waveform.settled && !gap.provesFinalStop) {
    blockers.push(ISSUE.CONTACT_ONLY);
  }
  if (waveform.materialRebounds.length) {
    blockers.push(ISSUE.MATERIAL_REBOUND);
    for (const r of waveform.materialRebounds) {
      warnings.push(`回弹 ${r.deg}°（≥${r.threshold}°）@${r.atMs}ms 来自 ${r.sourceDevice}`);
    }
  }
  if (!waveform.settled) blockers.push(ISSUE.WAVEFORM_UNSTABLE);
  if (!waveform.sufficient) warnings.push('角度曲线样本不足 3 点，细判据可信度有限');
  if (!gap.readings.length) blockers.push(ISSUE.INSUFFICIENT_EVIDENCE);
  if (gap.best && !gap.best.withinDeclared) blockers.push(ISSUE.GAP_OUT_OF_DECLARED);
  if (gap.readings.length && !gap.provesFinalStop) blockers.push(ISSUE.GAP_TOO_WIDE);

  const finalPositionProven =
    revisionMatch &&
    direction.ok &&
    waveform.settled &&
    gap.provesFinalStop &&
    !(contact.engagedMoments.length && !contact.persisted);

  return {
    leaf,
    accepted: finalPositionProven && blockers.length === 0,
    finalPositionProven,
    blockers: [...new Set(blockers)],
    warnings,
    contact,
    waveform,
    gap,
    direction,
    basis: buildBasis({ waveform, gap, mountRec, contact }),
  };
}

function buildBasis({ waveform, gap, mountRec, contact }) {
  const basis = [];
  if (mountRec) basis.push(`安装方向来自 ${mountRec.sourceDevice}/${mountRec.hinge}`);
  if (waveform.settled) basis.push(`角度曲线末段稳定 ${waveform.stableForMs}ms（阈值容差 ${waveform.settleEpsDeg}°）`);
  if (gap.provesFinalStop && gap.best) basis.push(`门缝细测区间 ${gap.best.range.join('~')}mm（宽 ${gap.best.width}）`);
  if (contact.engagedMoments.length) basis.push(`磁接点吸合 ${contact.engagedMoments.length} 次（仅阶段旁证）`);
  return basis;
}

/** 组配置里某 leaf 被推定的左右侧（a2 明确在 east[1]=right；a1=left）。 */
export function expectedSideFor(leaf, cfg) {
  const t = cfg.topology;
  if (leaf === t.eastRight) return 'right';
  if (leaf === t.eastLeft) return 'left';
  return null; // b9 等独立门以现场 mount 来件为准
}

/**
 * 相邻门是否仍可采信为“同一个闭合事件”。
 * 条件：共享 attempt 关联 + 两路命令开始时间差在 maxCloseUnknownMs 内 +
 * 各自有独立设备回读。缺开始时间时只能给范围，不能断言同事件。
 */
export function assessSharedCloseEvent({ attemptId, starts = [], correlated = true, independentReadbacks = 0, cfg }) {
  const times = starts.map((s) => s.startMs).filter((t) => typeof t === 'number');
  const deltaMs = times.length >= 2 ? Math.abs(Math.max(...times) - Math.min(...times)) : null;
  const withinBound = deltaMs == null ? false : deltaMs <= cfg.limits.maxCloseUnknownMs;
  const credible = !!attemptId && correlated && withinBound && independentReadbacks >= 2;
  return {
    attemptId: attemptId ?? null,
    startDeltaMs: deltaMs,
    maxCloseUnknownMs: cfg.limits.maxCloseUnknownMs,
    correlated,
    independentReadbacks,
    credible,
    reason: credible
      ? `两路关门开始相差 ${deltaMs}ms ≤ ${cfg.limits.maxCloseUnknownMs}ms，且有独立设备回读，可按同一合门事件复核干涉。`
      : `缺少同步开始时间或时间差超过 ${cfg.limits.maxCloseUnknownMs}ms，不能把相邻门当作可信的同一闭合事件。`,
  };
}

/**
 * 观察不知道先关哪面时：用不同设备的独立时间戳给出可核实范围与独立证据清单。
 * leafBounds: { leaf, side, motionStartMs, seatMs, evidence:[{sourceDevice,kind,atMs,label}] }
 */
export function verifiableCloseOrder(leafBounds, cfg) {
  const bounds = leafBounds.map((b) => {
    const starts = [b.motionStartMs, ...(b.evidence ?? []).map((e) => e.atMs)].filter((t) => typeof t === 'number');
    const ends = [b.seatMs, ...(b.evidence ?? []).map((e) => e.atMs)].filter((t) => typeof t === 'number');
    return { leaf: b.leaf, side: b.side ?? null, earliestMs: starts.length ? Math.min(...starts) : null, latestMs: ends.length ? Math.max(...ends) : null, evidence: b.evidence ?? [] };
  });
  const known = bounds.filter((b) => b.earliestMs != null);
  let order = 'unknown';
  let range = null;
  if (known.length === bounds.length && known.length === 2) {
    const [x, y] = known;
    // 用各自最早动作时间的区间重叠判断先后可否区分。
    const xFirst = x.earliestMs <= y.earliestMs;
    const first = xFirst ? x : y;
    const second = xFirst ? y : x;
    const overlap = Math.max(0, Math.min(first.latestMs ?? first.earliestMs, second.earliestMs) - Math.max(first.earliestMs, 0));
    const spanMs = Math.abs(second.earliestMs - first.earliestMs);
    if (spanMs > cfg.limits.maxCloseUnknownMs && overlap === 0) {
      order = `${first.leaf}-before-${second.leaf}`;
    } else {
      order = 'unknown';
      range = {
        earliestPossibleFirstMs: Math.min(x.earliestMs, y.earliestMs),
        latestPossibleFirstMs: Math.max(x.earliestMs, y.earliestMs),
        uncertaintySpanMs: spanMs,
        overlapMs: overlap,
        tightEnough: spanMs <= cfg.limits.maxCloseUnknownMs,
      };
    }
  } else {
    const allTimes = known.flatMap((b) => [b.earliestMs, b.latestMs].filter((t) => t != null));
    range = allTimes.length ? {
      earliestPossibleFirstMs: Math.min(...allTimes),
      latestPossibleFirstMs: Math.max(...allTimes),
      uncertaintySpanMs: Math.max(...allTimes) - Math.min(...allTimes),
      tightEnough: false,
    } : null;
  }
  const independentEvidence = bounds.flatMap((b) => b.evidence.map((e) => ({ leaf: b.leaf, ...e })));
  return {
    order,
    range,
    maxCloseUnknownMs: cfg.limits.maxCloseUnknownMs,
    independentEvidence,
    directive: order === 'unknown'
      ? '安排带同步开始时间的合门复验（两路命令同一 attempt 并记录 sentAt），在此之前不得宣称先后顺序或排除干涉。'
      : null,
  };
}

/**
 * 成组（东组 a1+a2）合门序列复核。
 * memberEvaluations: Map leaf -> evaluateLeafTrial 结果（针对同一 attempt 窗口/run）。
 * shared: assessSharedCloseEvent 结果。
 * 重点排除“各自单测到位、合测先后干涉”：只要同一共享窗口内任一成员出现
 * 材料回弹/接触断开/方向不符，整组即判干涉或证据不足，不能用单测结论拼出通过。
 */
export function reviewPairedSequence({ attemptId, members, memberEvaluations, shared, orderAnalysis = null, cfg }) {
  const stages = [];
  const interference = [];
  const reasons = [];
  for (const leaf of members) {
    const ev = memberEvaluations.get(leaf);
    if (!ev) {
      reasons.push(`成员 ${leaf} 缺少本次合门序列的取证评估`);
      continue;
    }
    stages.push({
      leaf,
      mount: ev.direction.checks.find((c) => c.code === 'MOUNT_SOURCE_INDEPENDENT')?.detail ?? null,
      contactFirstEngageMs: ev.contact.firstEngagedAtMs,
      contactPersisted: ev.contact.persisted,
      rebound: ev.waveform.materialRebounds,
      settled: ev.waveform.settled,
      settleForMs: ev.waveform.stableForMs,
      gap: ev.gap.best ? { range: ev.gap.best.range, grade: ev.gap.best.grade } : null,
      finalPositionProven: ev.finalPositionProven,
      blockers: ev.blockers,
    });
    if (ev.blockers.includes(ISSUE.MATERIAL_REBOUND) || ev.blockers.includes(ISSUE.CONTACT_DROPPED)) {
      interference.push({ leaf, codes: ev.blockers.filter((c) => [ISSUE.MATERIAL_REBOUND, ISSUE.CONTACT_DROPPED, ISSUE.ANGLE_GAP_MISMATCH].includes(c)) });
    }
    if (!ev.finalPositionProven) reasons.push(`成员 ${leaf} 未证明最终停位：${ev.blockers.join('、') || '证据不足'}`);
  }

  let verdict;
  if (interference.length) {
    verdict = 'interference-detected';
    reasons.unshift('合门共享窗口内出现回弹/接点断开/角度-门缝不符，符合先后干涉或到位前被推；隔开单测的到位结论不能用于本组验收。');
  } else if (!shared.credible) {
    verdict = 'sequence-unverified';
    reasons.push(shared.reason);
    if (orderAnalysis?.order === 'unknown') reasons.push('观察者无法确定先关面，仅有可核实范围与独立证据，需同步开始的复验。');
  } else if (reasons.length) {
    verdict = 'inconclusive';
  } else {
    verdict = 'pass';
    reasons.push('两路同事件时间可信，且各成员均以角度停稳+细门缝独立证明最终位置；合测干涉已排除。');
  }

  return {
    group: 'east',
    attemptId,
    verdict,
    sharedCloseCredible: shared.credible,
    shared,
    orderAnalysis,
    stages,
    interference,
    reasons,
    // 已实物签收的 a1 不在本组重新签发验收；组结论只对未签收成员产生验收效力。
    acceptanceTargets: members.filter((l) => {
      const ev = memberEvaluations.get(l);
      return ev?.accepted;
    }),
  };
}

/** 从全部记录中按 leaf/run 取证据切片（服务层调用的便捷选择器）。 */
export function sliceLeafRun(records, leaf, run) {
  return records.filter((r) => r.leaf === leaf && (!run || r.run === run));
}

export function latestByKind(records, kind, leaf = null) {
  const list = records.filter((r) => r.kind === kind && (!leaf || r.leaf === leaf));
  return list.at(-1) ?? null;
}
