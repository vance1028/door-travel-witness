import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { deriveConfig } from './contract.mjs';
import {
  normalizeEnvelope, annotateContactCycles, evaluateLeafTrial,
  assessSharedCloseEvent, verifiableCloseOrder, reviewPairedSequence,
  latestByKind, ISSUE,
} from './evidence.mjs';
import { planKitAllocation, buildHandoverBoard, renderReportMarkdown, makeDirective } from './planning.mjs';
import { scriptPaired, scriptSingleFine } from './runner.mjs';

/** 内存工单存储（测试 / demo 默认）。 */
export class MemoryStore {
  async load() { return null; }
  async save() { return true; }
}

/** JSON 文件存储（HTTP 服务跨重启保留工单；原子写）。 */
export class JsonFileStore {
  constructor(file) { this.file = file; }
  async load() {
    try { return JSON.parse(await readFile(this.file, 'utf8')); }
    catch { return null; }
  }
  async save(state) {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2));
    await rename(tmp, this.file);
  }
}

const ISO = () => new Date().toISOString();
let orderSeq = 0;

/**
 * InspectionService —— 检查工单服务（验收台背后的领域服务）。
 * 持有工单状态（门扇/尝试/证据/复核/变更/对账/审计），通过 DoorGateway
 * 与本地合成台架通信，所有验收结论都由 evidence.mjs 的纯判据产生。
 */
export class InspectionService {
  constructor({ contract, gateway = null, store = new MemoryStore(), logger = null } = {}) {
    if (!contract) throw new Error('缺少 contract');
    this.contract = contract;
    this.cfg = deriveConfig(contract);
    this.gateway = gateway;
    this.store = store;
    this.logger = logger ?? (() => {});
    // 服务进程/工单纪元：设备信封 id（device#boot#index）在“台架重启/进程重启后
    // 循环号与 index 重用”时会重复；工单证据去重键必须带本纪元，避免新证据被旧记录吞掉。
    this.epoch = `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.evidenceIds = new Set();
    this._trialBusy = false;
    this.state = this._freshState();
    this._persistQueued = Promise.resolve();
  }

  _freshState() {
    orderSeq += 1;
    const leaves = {};
    const mkLeaf = (id, setId, role) => ({
      id, setId, role,
      side: null,
      mount: null,
      installRevision: 0,
      status: 'registered', // registered|evidence-pending|trialing|signed-off|accepted|change-pending|rejected
      signoff: null,
      acceptance: null,
      latestGrade: null,
      directives: [],
    });
    for (const id of this.cfg.topology.east) leaves[id] = mkLeaf(id, 'east', id === this.cfg.topology.eastLeft ? '东组相邻左门' : '东组相邻右门');
    leaves[this.cfg.topology.standalone] = mkLeaf(this.cfg.topology.standalone, 'new', '另一个新装独立门');
    return {
      id: `WO-FLOOR-${String(orderSeq).padStart(3, '0')}`,
      floor: '空置模拟楼层 · 本地合成验收台',
      createdAt: ISO(),
      sceneClock: 0,
      claim: null,
      addresses: null,
      leaves,
      attempts: {},
      evidence: [],
      reviews: [],
      changes: [],
      reconciliations: [],
      cycleNotes: [],
      kit: { id: this.cfg.kit.id, count: this.cfg.kit.count, allocations: [] },
      plan: null,
      counters: { trialSeq: 0, confirmationSeq: 0 },
      audit: [],
    };
  }

  /** 接入网关证据流并回填可能持久化的状态。 */
  attach() {
    if (this.gateway) {
      this.state.addresses = this.gateway.addresses;
      this.gateway.on('evidence', (rec) => this.ingest(rec));
    }
    return this;
  }

  async restore() {
    const saved = await this.store.load();
    if (saved && saved.id) {
      this.state = { ...this._freshState(), ...saved };
      // 地址属于当前进程里的活台架，JSON 里的旧端口绝不能继续展示/使用。
      if (this.gateway) this.state.addresses = this.gateway.addresses;
      this.evidenceIds = new Set(this.state.evidence.map((r) => r.storeKey ?? r.id));
      this.logger(`[service] 已恢复工单 ${this.state.id}（证据 ${this.state.evidence.length} 条）`);
    }
    return this;
  }

  persist() {
    this._persistQueued = this._persistQueued.then(() => this.store.save(this.state)).catch((err) => {
      this.logger(`[service] 持久化失败: ${err.message}`);
    });
    return this._persistQueued;
  }

  audit(action, detail = '', actor = '验收台', atTick = this.state.sceneClock) {
    this.state.audit.push({ seq: this.state.audit.length + 1, atTick, at: ISO(), actor, action, detail });
    if (this.state.audit.length > 500) this.state.audit.splice(0, this.state.audit.length - 500);
  }

  ingest(rec) {
    if (!rec || !rec.id) return false;
    if (!rec.storeKey) rec.storeKey = `${this.epoch}::${rec.id}`;
    if (this.evidenceIds.has(rec.storeKey)) return false;
    this.evidenceIds.add(rec.storeKey);
    this.state.evidence.push(rec);
    if (Number.isInteger(rec.sceneAt)) this.state.sceneClock = Math.max(this.state.sceneClock, rec.sceneAt);
    return true;
  }

  async reannotate() {
    const { notes } = annotateContactCycles(this.state.evidence);
    this.state.cycleNotes = notes;
    return notes;
  }

  // —— 台架时钟与来件注入 ——
  async advanceTo(tick) {
    const to = Math.max(Number.isInteger(tick) ? tick : this.state.sceneClock, this.state.sceneClock);
    const ack = await this.gateway.control({ op: 'advance', to });
    if (ack?.at != null) this.state.sceneClock = ack.at;
    return this.state.sceneClock;
  }

  async injectEvent(device, kind, body, tickAt = null) {
    if (tickAt != null) await this.advanceTo(tickAt);
    const ack = await this.gateway.control({ op: 'inject', device, kind, body });
    await new Promise((r) => setTimeout(r, 15)); // 让 push 落地
    return ack;
  }

  /** 回放 fixtures 中已有的原始现场来件（上一班留下的证据）。 */
  async replayHistory({ to = null } = {}) {
    const maxTick = to ?? Math.max(...this.contract.events.map((e) => e[0]));
    await this.advanceTo(maxTick);
    await this.gateway.syncAll();
    await this.reannotate();
    this.audit('replay-history', `回放契约原始来件 ${this.contract.events.length} 条至 scene@${this.state.sceneClock}`);
    await this.persist();
    return { events: this.state.evidence.length, sceneClock: this.state.sceneClock };
  }

  // —— 移交领取 ——
  async claimHandover({ team = '下一班验收组', operator = '值班验收员' } = {}) {
    await this.advanceTo(this.cfg.handoff.receiveAtTick); // 43
    this._adoptSignoffs();
    this._assessHistoricalEvidence();
    if (!this.state.claim) {
      this.state.claim = { team, operator, atTick: this.cfg.handoff.receiveAtTick, at: ISO(), acceptPart: this.cfg.handoff.acceptPart };
      this.audit('claim-handover', `${team}/${operator} 领取带两扇东组门的移交单；acceptPart=${this.cfg.handoff.acceptPart}，已交 a1 实物签收 h2 予以保留。`);
    }
    await this.persist();
    return this.boardWithPlans();
  }

  /** 从 handover 设备来件中认养实物签收（a1 / ticket h2），不重新签发。 */
  _adoptSignoffs() {
    const ho = this.state.evidence.filter((r) => r.kind === 'handover' && r.ticket);
    for (const rec of ho) {
      const leaf = this.state.leaves[rec.leaf];
      if (!leaf) continue;
      if (!leaf.signoff) {
        leaf.signoff = {
          ticket: rec.ticket, team: rec.team, stage: rec.stage,
          atScene: rec.sceneAt, sourceDevice: rec.sourceDevice, evidenceId: rec.id,
        };
        leaf.status = 'signed-off';
        this.audit('adopt-signoff', `认养 ${rec.leaf} 的实物签收 ${rec.ticket}（${rec.team}，来源 ${rec.sourceDevice}）；该门可独立继续用，不参与本次门号消耗。`);
      }
    }
    // 认养 mount 方向（a2=right 来自 hinge 设备）。
    for (const rec of this.state.evidence.filter((r) => r.kind === 'mount')) {
      const leaf = this.state.leaves[rec.leaf];
      if (leaf && !leaf.mount) {
        leaf.mount = { hinge: rec.hinge, sourceDevice: rec.sourceDevice, transportBoot: rec.transportBoot, sceneAt: rec.sceneAt, evidenceId: rec.id };
        leaf.side = rec.hinge;
      }
    }
  }

  /** 对上一班遗留 run（q4=a2 回弹、q6=b9 初步）做一次正式判读，生成指向指令。 */
  _assessHistoricalEvidence() {
    const assess = (leafId, run) => {
      const leaf = this.state.leaves[leafId];
      const recs = this.state.evidence.filter((r) => r.leaf === leafId && r.run === run);
      const mount = leaf.mount ? { ...leaf.mount, hinge: leaf.mount.hinge } : latestByKind(this.state.evidence, 'mount', leafId);
      const ev = evaluateLeafTrial({
        leaf: leafId,
        mountRec: mount,
        contacts: this.state.evidence.filter((r) => r.kind === 'contact' && r.leaf === leafId),
        angleSamples: recs.filter((r) => r.kind === 'angle'),
        gapRecs: recs.filter((r) => r.kind === 'gap'),
        cfg: this.cfg,
      });
      return ev;
    };
    const a2 = assess('a2', 'q4');
    const b9 = assess('b9', 'q6');
    this.state.historicalAssessment = {
      a2: { run: 'q4', accepted: a2.accepted, blockers: a2.blockers, rebound: a2.waveform.materialRebounds, gap: a2.gap.best },
      b9: { run: 'q6', accepted: b9.accepted, blockers: b9.blockers, waveformSettled: b9.waveform.settled, gap: b9.gap.best },
    };
    const a2Leaf = this.state.leaves.a2;
    if (!a2.accepted && a2Leaf.status !== 'accepted') {
      a2Leaf.status = 'evidence-pending';
      a2Leaf.directives = a2Leaf.directives.filter((d) => d.code !== 'PAIRED_DIRECTED_RETEST');
      a2Leaf.directives.push(makeDirective({
        leaf: 'a2', code: 'PAIRED_DIRECTED_RETEST',
        target: '东组 a1+a2 同一合门序列；历史异常 run=q4（angle rebound 1.2° ≥ 0.8°，gap [0.4,1.4] 宽区间，contact 65535→0 循环回绕）',
        direction: 'right-hinge（hinge 设备 mount@scene3 回读 right），east 顺序第二位，与左门 a1 相邻',
        reason: '磁合吸合不是最终停位证据；q4 出现到位前材料回弹且门缝过宽，单测到位不能排除合测先后干涉。',
        required: '带同步开始时间的合门复验：两路命令同一 attempt、独立 angle/gap 回读、角度末段稳定 ≥350ms、细门缝区间，并出成组复核。',
      }));
      this.audit('assess-history', 'a2/q4 判定未完成取证：回弹+宽缝+接点先吸后断，开立有明确指向的合门复验指令。');
    }
    const b9Leaf = this.state.leaves.b9;
    if (!b9.accepted && b9Leaf.status !== 'accepted') {
      b9Leaf.status = 'evidence-pending';
      b9Leaf.directives = b9Leaf.directives.filter((d) => d.code !== 'FINE_STOP_CHECK');
      b9Leaf.directives.push(makeDirective({
        leaf: 'b9', code: 'FINE_STOP_CHECK',
        target: `新装机 b9；历史初步 run=q6（angle return 2.8° 单点，gap [0.6,0.9]）`,
        direction: '以新 mount 来件确定的铰链支持方向为准，角度回程须与窄门缝相符',
        reason: 'q6 只有单点角度与单次区间，未做 observationMs=350 的停稳核对，也缺独立安装方向。',
        required: '用唯一便携套件 uk2 贴门缝做更细单门停稳核对：密角度曲线 + 末段稳定 ≥350ms + 多条细门缝。',
      }));
      this.audit('assess-history', 'b9/q6 仅为初步一致，开立便携套件细门稳核对指令。');
    }
  }

  // —— 登记新合成门扇 / 安装方向 ——
  async registerLeaf({ id, setId = 'standalone', role = '新登记合成门扇', hinge = null } = {}) {
    if (!id) throw new Error('登记门扇需要 id');
    if (!this.state.leaves[id]) {
      this.state.leaves[id] = {
        id, setId, role, side: null, mount: null, installRevision: 0,
        status: 'registered', signoff: null, acceptance: null, latestGrade: null, directives: [],
      };
      this.audit('register-leaf', `登记新合成门扇 ${id}（${setId}）`);
    }
    if (hinge) await this.recordMount(id, hinge);
    await this.persist();
    return this.boardWithPlans();
  }

  async recordMount(leafId, hinge, { device = 'hinge' } = {}) {
    const tick = this.state.sceneClock + 1;
    await this.injectEvent(device, 'mount', { leaf: leafId, hinge, physicalAt: tick }, tick);
    await this.reannotate();
    const rec = latestByKind(this.state.evidence, 'mount', leafId);
    const leaf = this.state.leaves[leafId];
    if (leaf && rec) {
      leaf.mount = { hinge: rec.hinge, sourceDevice: rec.sourceDevice, transportBoot: rec.transportBoot, sceneAt: rec.sceneAt, evidenceId: rec.id };
      leaf.side = rec.hinge;
      this.audit('record-mount', `门扇 ${leafId} 安装方向 ${hinge} 经独立设备 ${rec.sourceDevice} 回读（scene@${rec.sceneAt}）`);
    }
    await this.persist();
    return rec;
  }

  /** 重复确认已实物签收的 a1：只留确认审计，绝不分配/消耗本次未结束门号。 */
  recordConfirmation(leafId, { note = '上一班独立确认的延续核对' } = {}) {
    const leaf = this.state.leaves[leafId];
    if (!leaf?.signoff) throw new Error(`门扇 ${leafId} 没有实物签收，不能按“已独立确认”重复确认`);
    this.state.counters.confirmationSeq += 1;
    this.audit('confirm-signed-off', `对已签收门 ${leafId}（${leaf.signoff.ticket}）做重复确认 #${this.state.counters.confirmationSeq}：${note}；不分配试验门号，不消耗 a2/b9 的未结束编号。`);
    return { leafId, confirmationSeq: this.state.counters.confirmationSeq, consumedTrialNumber: false, trialSeq: this.state.counters.trialSeq };
  }

  // —— 套件分配排程 ——
  planKit(choice, { startTick = null } = {}) {
    const plan = planKitAllocation(this.contract, { choice, nowTick: this.state.sceneClock, startTick });
    this.state.plan = plan;
    this.audit('plan-kit', `选择套件方案 ${choice === 'paired' ? 'A 合门干扰复验' : 'B b9 细门稳'}；首段 scene ${plan.first.startTick}→${plan.first.endTick}，接管段 ${plan.queued.startTick}→${plan.queued.endTick}`);
    this.persist();
    return plan;
  }

  board() {
    this._syncLeafMounts();
    return buildHandoverBoard(this.contract, this.state, this.state.plan);
  }

  /** 从证据流把每个门扇最新的 mount 方向同步到工单（脚本注入的 mount 也生效）。 */
  _syncLeafMounts() {
    for (const leaf of Object.values(this.state.leaves)) {
      const rec = latestByKind(this.state.evidence, 'mount', leaf.id);
      if (!rec) continue;
      if (!leaf.mount || (rec.sceneAt ?? -1) >= (leaf.mount.sceneAt ?? -1)) {
        leaf.mount = {
          hinge: rec.hinge, sourceDevice: rec.sourceDevice, transportBoot: rec.transportBoot,
          sceneAt: rec.sceneAt, evidenceId: rec.id,
        };
        leaf.side = rec.hinge;
      }
    }
  }

  /** 领取/看板响应同时给出 A/B 两套排程，交班人无需先做选择就能看到设备与接管时刻。 */
  boardWithPlans() {
    return {
      board: this.board(),
      plans: {
        paired: planKitAllocation(this.contract, { choice: 'paired', nowTick: this.state.sceneClock }),
        single: planKitAllocation(this.contract, { choice: 'single', nowTick: this.state.sceneClock }),
      },
    };
  }

  // —— 实际行程试验 ——
  _allocateTrialNo(targets, kind) {
    this.state.counters.trialSeq += 1;
    return `TRIAL-${String(this.state.counters.trialSeq).padStart(3, '0')}`;
  }

  async runPairedTrial(options = {}) {
    return this._withTrialLock(() => this._runPairedTrialImpl(options));
  }

  async _runPairedTrialImpl({ scenario = 'clean', attemptId = null } = {}) {
    if (!['clean', 'interference', 'unknown-order'].includes(scenario)) throw new Error(`未知合门脚本 ${scenario}`);
    if (!this.state.plan) this.state.plan = planKitAllocation(this.contract, { choice: 'paired', nowTick: this.state.sceneClock });
    const trialNo = this._allocateTrialNo(['a2'], 'paired');
    const id = attemptId ?? `PAIR-${trialNo}`;
    if (this.state.attempts[id]) throw new Error(`尝试号已存在: ${id}`);
    const t0 = this.state.sceneClock + 2;
    const attempt = {
      id, trialNo, kind: 'paired-close', setId: 'east', scenario,
      targets: ['a2'], participants: [...this.cfg.topology.east],
      status: 'running',
      createdAt: ISO(),
      sceneStartTick: t0, sceneEndTick: t0,
      baseMs: 3_000_000 + this.state.counters.trialSeq * 100_000,
      revisions: Object.fromEntries(this.cfg.topology.east.map((l) => [l, this.state.leaves[l]?.installRevision ?? 0])),
      commands: [], stages: [], starts: [],
      leafEvaluations: null, shared: null, orderAnalysis: null,
    };
    this.state.attempts[id] = attempt;
    this.audit('start-paired-trial', `安排东组合门实际行程试验 ${trialNo}（${id}，脚本=${scenario}）；目标 a2 取证，a1 为同事件参与者。`, '验收台', t0);

    // 补齐两扇门来自独立 hinge 设备的安装方向（a2 已由历史 mount 提供）。
    for (const leaf of this.cfg.topology.east) {
      if (!this.state.leaves[leaf]?.mount) await this.recordMount(leaf, leaf === this.cfg.topology.eastRight ? 'right' : 'left');
    }

    await scriptPaired(this, attempt, scenario);

    // 逐扇评估（按 run 取 angle/gap，按 scene 窗取 contact）。
    const evaluations = {};
    for (const leaf of attempt.participants) evaluations[leaf] = this._evaluateAttemptLeaf(attempt, leaf);
    attempt.leafEvaluations = evaluations;

    // 同闭合事件可信度 + 顺序可核实范围。
    const distinctReadbackDevices = new Set(
      this.state.evidence
        .filter((r) => r.run === id && ['angle', 'gap', 'contact'].includes(r.kind))
        .map((r) => r.sourceDevice)).size;
    attempt.shared = assessSharedCloseEvent({
      attemptId: id,
      starts: attempt.starts,
      correlated: scenario !== 'unknown-order',
      independentReadbacks: distinctReadbackDevices,
      cfg: this.cfg,
    });
    if (scenario === 'unknown-order') {
      attempt.orderAnalysis = this._buildOrderAnalysis(attempt);
    } else {
      const order = attempt.starts.length === 2
        ? (attempt.starts[0].startMs === attempt.starts[1].startMs
          ? 'simultaneous'
          : attempt.starts[0].startMs < attempt.starts[1].startMs ? `${attempt.starts[0].leaf}-before-${attempt.starts[1].leaf}` : `${attempt.starts[1].leaf}-before-${attempt.starts[0].leaf}`)
        : 'unknown';
      attempt.orderResolution = order;
    }
    attempt.status = 'completed';
    this._assertKitWindowFree(attempt.sceneStartTick, attempt.sceneEndTick);
    this.state.kit.allocations.push({
      segment: 'paired-interference', kit: this.cfg.kit.id,
      trialNo, attemptId: id, participants: attempt.participants,
      startTick: attempt.sceneStartTick, endTick: attempt.sceneEndTick,
      durationTicks: this.cfg.alternatives.pairedDurationTicks,
    });
    this.audit('finish-paired-trial', `${id} 完成 ${attempt.stages.length} 个结果阶段；同事件可信=${attempt.shared.credible}；顺序=${attempt.orderResolution ?? attempt.orderAnalysis?.order}`);
    await this.persist();
    return { attempt, evaluations };
  }

  async runSingleFine(options = {}) {
    return this._withTrialLock(() => this._runSingleFineImpl(options));
  }

  async _runSingleFineImpl({ leaf = 'b9' } = {}) {
    if (!this.state.leaves[leaf]) throw new Error(`未登记门扇 ${leaf}`);
    if (!this.state.plan) this.state.plan = planKitAllocation(this.contract, { choice: 'single', nowTick: this.state.sceneClock });
    const trialNo = this._allocateTrialNo([leaf], 'single-fine');
    const id = `SINGLE-${trialNo}`;
    const t0 = this.state.sceneClock + 2;
    const attempt = {
      id, trialNo, kind: 'single-fine-stop', setId: this.state.leaves[leaf].setId,
      scenario: 'fine', targets: [leaf], participants: [leaf],
      status: 'running', createdAt: ISO(),
      sceneStartTick: t0, sceneEndTick: t0,
      baseMs: 4_000_000 + this.state.counters.trialSeq * 100_000,
      revisions: { [leaf]: this.state.leaves[leaf].installRevision },
      commands: [], stages: [], starts: [], leafEvaluations: null,
    };
    this.state.attempts[id] = attempt;
    this.audit('start-single-fine', `安排 ${leaf} 单门停稳细核对 ${trialNo}（${id}），占用唯一套件 ${this.cfg.kit.id}。`, '验收台', t0);

    await scriptSingleFine(this, attempt, leaf);
    const evaluation = this._evaluateAttemptLeaf(attempt, leaf);
    attempt.leafEvaluations = { [leaf]: evaluation };
    attempt.status = 'completed';
    this._assertKitWindowFree(attempt.sceneStartTick, attempt.sceneEndTick);
    this.state.kit.allocations.push({
      segment: 'single-fine-stop', kit: this.cfg.kit.id, leaf, trialNo, attemptId: id,
      startTick: attempt.sceneStartTick, endTick: attempt.sceneEndTick,
      durationTicks: this.cfg.alternatives.singleDurationTicks,
    });
    this.state.leaves[leaf].latestGrade = evaluation.gap.best?.grade ?? null;
    this.audit('finish-single-fine', `${id} 完成；停稳=${evaluation.waveform.settled}；门缝=${evaluation.gap.best ? evaluation.gap.best.range.join('~') + '(' + evaluation.gap.best.grade + ')' : '-'}；accepted=${evaluation.accepted}`);
    await this.persist();
    return { attempt, evaluation };
  }

  _evaluateAttemptLeaf(attempt, leaf) {
    const runRecs = this.state.evidence.filter((r) => r.leaf === leaf && r.run === attempt.id);
    const contacts = this.state.evidence.filter((r) => r.kind === 'contact' && r.leaf === leaf
      && r.sceneAt >= attempt.sceneStartTick - 2 && r.sceneAt <= attempt.sceneEndTick + 2);
    const leafState = this.state.leaves[leaf];
    const mount = leafState?.mount
      ? { ...leafState.mount, hinge: leafState.mount.hinge }
      : latestByKind(this.state.evidence, 'mount', leaf);
    const revisionMatch = (attempt.revisions?.[leaf] ?? 0) === (leafState?.installRevision ?? 0);
    return evaluateLeafTrial({
      leaf, mountRec: mount, contacts,
      angleSamples: runRecs.filter((r) => r.kind === 'angle'),
      gapRecs: runRecs.filter((r) => r.kind === 'gap'),
      cfg: this.cfg, revisionMatch,
    });
  }

  _buildOrderAnalysis(attempt) {
    const leafBounds = attempt.participants.map((leaf) => {
      const recs = this.state.evidence.filter((r) => r.leaf === leaf && (r.run === attempt.id || r.kind === 'contact'));
      const times = recs.map((r) => ({ r, t: r.fieldMs ?? r.physicalMs ?? r.sceneAt })).filter((x) => typeof x.t === 'number');
      const motion = times.filter((x) => ['angle', 'contact'].includes(x.r.kind));
      const seat = times.filter((x) => ['gap'].includes(x.r.kind));
      return {
        leaf,
        side: this.state.leaves[leaf]?.side ?? null,
        motionStartMs: motion.length ? Math.min(...motion.map((x) => x.t)) : null,
        seatMs: seat.length ? Math.max(...seat.map((x) => x.t)) : null,
        evidence: recs.map((r) => ({ sourceDevice: r.sourceDevice, kind: r.kind, atMs: r.fieldMs ?? r.physicalMs ?? r.sceneAt, label: r.direction ?? r.engaged ?? r.range?.join('~') ?? '' })),
      };
    });
    return verifiableCloseOrder(leafBounds, this.cfg);
  }

  // —— 成组复核 ——
  async reviewGroup(options = {}) {
    return this._withTrialLock(() => this._reviewGroupImpl(options));
  }

  async _reviewGroupImpl({ setId = 'east' } = {}) {
    const paired = Object.values(this.state.attempts)
      .filter((a) => a.kind === 'paired-close' && a.setId === setId && a.status === 'completed')
      .sort((a, b) => b.trialNo.localeCompare(a.trialNo));
    const attempt = paired[0];
    if (!attempt) throw new Error(`组 ${setId} 还没有可复核的合门试验`);
    const memberEvaluations = new Map(Object.entries(attempt.leafEvaluations ?? {}));
    const review = reviewPairedSequence({
      attemptId: attempt.id,
      members: attempt.participants,
      memberEvaluations,
      shared: attempt.shared,
      orderAnalysis: attempt.orderAnalysis ?? null,
      cfg: this.cfg,
    });
    const record = {
      id: `RV-${String(this.state.reviews.length + 1).padStart(3, '0')}`,
      group: setId, attemptId: attempt.id, trialNo: attempt.trialNo,
      at: ISO(), atTick: this.state.sceneClock,
      verdict: review.verdict,
      sharedCloseCredible: review.sharedCloseCredible,
      sharedReason: review.shared?.reason ?? null,
      order: review.orderAnalysis?.order ?? attempt.orderResolution ?? null,
      range: review.orderAnalysis?.range ?? null,
      stages: review.stages, interference: review.interference, reasons: review.reasons,
      acceptanceTargets: review.acceptanceTargets,
    };
    this.state.reviews.push(record);

    // 落处置：a1 永远以实物签收为独立依据；a2 只有在组通过且自身证据成立时才验收。
    for (const leaf of attempt.participants) {
      const ls = this.state.leaves[leaf];
      const ev = attempt.leafEvaluations?.[leaf];
      if (leaf === this.cfg.topology.independentlyVerified[0] && ls.signoff) {
        ls.status = 'signed-off';
        ls.witnessedAttempt = attempt.id;
        this.audit('group-review', `成组复核 ${record.id}：${leaf} 维持实物签收 ${ls.signoff.ticket} 的独立移交结论；本次共享事件仅用于干涉旁证，不重新签发、不消耗门号。`);
        continue;
      }
      if (review.verdict === 'pass' && ev?.accepted) {
        ls.status = 'accepted';
        ls.acceptance = {
          kind: 'fresh-paired-evidence', trialNo: attempt.trialNo, attemptId: attempt.id,
          reviewId: record.id, basis: ev.basis, at: ISO(),
        };
        ls.latestGrade = ev.gap.best?.grade ?? null;
        for (const d of ls.directives) if (d.code === 'PAIRED_DIRECTED_RETEST') { d.open = false; d.closedAt = ISO(); d.closedBy = record.id; }
        this.audit('group-review', `成组复核 ${record.id} 通过：${leaf} 以本次合门序列的角度停稳+细门缝独立证明最终位置，验收成立。`);
      } else {
        // 复核降级：旧验收依据必须立即失效，不能在“待取证”徽章下继续展示旧结论。
        if (ls.acceptance) ls.acceptance.supersededBy = record.id;
        ls.acceptance = null;
        ls.status = 'evidence-pending';
        const code = review.verdict === 'interference-detected' ? 'PAIRED_INTERFERENCE_RETEST' : 'PAIRED_SYNC_RETEST';
        ls.directives = ls.directives.map((d) => (d.open ? { ...d, open: false, supersededBy: `DIR-${code}-${record.id}` } : d));
        ls.directives.push(makeDirective({
          leaf, code,
          target: `${attempt.id} / ${record.id}（脚本=${attempt.scenario}，结论=${review.verdict}）`,
          direction: leaf === this.cfg.topology.eastRight ? 'right-hinge 东组第二位' : 'left-hinge 东组第一位',
          reason: review.reasons.join('；'),
          required: review.verdict === 'interference-detected'
            ? '重新安排排除干涉的合门序列：错开/同步开始并保留两路命令时间，重点复核到位前回弹与接点保持。'
            : '安排带同步开始时间与独立回读的合门复验，给出可核实顺序范围。',
        }));
        this.audit('group-review', `成组复核 ${record.id} 结论 ${review.verdict}：${leaf} 仍未取证，开立指向复验指令。`);
      }
    }
    // b9 若已完成细核对则同步状态（单独动作里已置 accepted；这里仅在同批时兜底）。
    await this.persist();
    return { review: record, detail: review, board: this.board() };
  }

  /** b9 细核对完成后的验收落账（runSingleFine 已评估，这里提供显式复核入口）。 */
  acceptSingleFine(leaf = 'b9') {
    const attempt = Object.values(this.state.attempts)
      .filter((a) => a.kind === 'single-fine-stop' && a.targets?.includes(leaf) && a.status === 'completed')
      .sort((a, b) => b.trialNo.localeCompare(a.trialNo))[0];
    if (!attempt) throw new Error(`缺少 ${leaf} 的单门试验`);
    const ev = attempt.leafEvaluations[leaf];
    const ls = this.state.leaves[leaf];
    if (!ev.accepted) {
      ls.status = 'evidence-pending';
      return { accepted: false, evaluation: ev };
    }
    ls.status = 'accepted';
    ls.acceptance = { kind: 'fine-stop-stability', trialNo: attempt.trialNo, attemptId: attempt.id, basis: ev.basis, at: ISO() };
    for (const d of ls.directives) if (d.code === 'FINE_STOP_CHECK') { d.open = false; d.closedAt = ISO(); d.closedBy = attempt.id; }
    this.audit('accept-single', `${leaf} 单门停稳细核对 ${attempt.trialNo} 验收通过：${ev.basis.join('；')}`);
    this.persist();
    return { accepted: true, evaluation: ev, leaf: ls };
  }

  // —— 换铰链调整：影响旧证据审查与下次验收 ——
  async replaceHinge({ leaf, newHinge, restartHinge = true } = {}) {
    const ls = this.state.leaves[leaf];
    if (!ls) throw new Error(`未知门扇 ${leaf}`);
    const from = ls.mount?.hinge ?? ls.side ?? null;
    ls.installRevision += 1;
    const revision = ls.installRevision;
    const change = {
      id: `CHG-${String(this.state.changes.length + 1).padStart(3, '0')}`,
      type: 'hinge-replaced', leaf, device: 'hinge', from, to: newHinge, revision,
      at: ISO(), atTick: this.state.sceneClock, restarted: false, newBoot: null,
      detail: `${leaf} 铰链/安装方向 ${from ?? '未知'} → ${newHinge}（安装修订 r${revision}）`,
    };
    this.state.changes.push(change);
    this.audit('hinge-replace', change.detail, '维修/调整');

    if (restartHinge) {
      const before = this.gateway.gen?.get?.('hinge')?.boot ?? null;
      const ack = await this.gateway.control({ op: 'restart', device: 'hinge' });
      change.restarted = true;
      change.newBoot = ack?.boot ?? null;
      await new Promise((r) => setTimeout(r, 30));
      await this.gateway.reconnectDevice('hinge').catch(() => {});
      await this.gateway.syncAll();
      this.audit('device-restart', `hinge 门盒本地重启：外层代次 ${before}→${ack?.boot}，index 重新起算、循环号可重用。`, '门端');
    }
    // 新安装方向来件（新代次下的 mount）。
    await this.recordMount(leaf, newHinge);
    change.atTick = this.state.sceneClock;

    // 旧证据全部打上“对当前安装修订已失效”的标记，但仍可查旧证据。
    const oldEvidenceIds = [];
    for (const rec of this.state.evidence) {
      if (rec.leaf === leaf && rec.kind !== 'mount') {
        rec.staleForRevision = revision;
        oldEvidenceIds.push(rec.id);
      }
    }
    const acceptanceAffected = !!ls.acceptance || !!ls.signoff;
    if (ls.acceptance) ls.acceptance = null;
    if (ls.signoff) ls.signoff.supersededByRevision = revision;
    ls.status = 'change-pending';
    ls.directives = ls.directives.map((d) => (d.open ? { ...d, open: false, supersededBy: `CHG-${change.id}` } : d));
    ls.directives.push(makeDirective({
      leaf, code: 'HINGE_CHANGE_RECHECK',
      target: `铰链更换 CHG-${change.id}：${from}→${newHinge}（r${revision}）；旧 run 证据 ${oldEvidenceIds.length} 条仅可查旧`,
      direction: `${newHinge}-hinge（须以新 mount 回读为准）`,
      reason: '换铰链改变支持方向与几何，旧角度/门缝/签收不能支撑新安装的验收；但旧证据保留可用于复盘。',
      required: `在 r${revision} 下重新登记 mount 并实办${this.cfg.limits.pairedRequires.includes(leaf) ? '合门序列' : '单门停稳'}试验与回证。`,
    }));
    const impact = {
      changeId: change.id, leaf, revision, oldEvidenceIds,
      reviewableOldEvidence: true,
      acceptanceAffected,
      nextRequired: ['新 mount 方向回读', this.cfg.limits.pairedRequires.includes(leaf) ? 'r 新修订下的合门序列试验+成组复核' : 'r 新修订下的单门停稳细核对'],
    };
    change.impact = impact;
    await this.persist();
    return { change, impact, leaf: ls };
  }

  // —— 断接门盒重连对账 ——
  async reconcileDevice(deviceId, { action = 'sync' } = {}) {
    const genBefore = this.gateway.gen?.get?.(deviceId) ?? { boot: null, lastIndex: 0 };
    const beforeBoot = genBefore.boot;
    let controlAck = null;
    let reportProbe = null;
    if (action === 'disconnect') {
      controlAck = await this.gateway.control({ op: 'isolate', device: deviceId });
      await new Promise((r) => setTimeout(r, 40));
      controlAck = await this.gateway.control({ op: 'resume', device: deviceId });
      await this.gateway.reconnectDevice(deviceId).catch(() => {});
      await this.gateway.syncAll();
    } else if (action === 'restart') {
      controlAck = await this.gateway.control({ op: 'restart', device: deviceId });
      await new Promise((r) => setTimeout(r, 40));
      await this.gateway.reconnectDevice(deviceId).catch(() => {});
      await this.gateway.syncAll();
    } else if (action === 'drop-reply') {
      await this.gateway.control({ op: 'drop-reply', device: deviceId });
      // 发一个通用命令触发“回执被丢+链路断开”；gateway 会重连并用同一 id 幂等取回收据。
      const probeId = `reconcile-probe-${Date.now()}`;
      const probe = await this.gateway.request(deviceId, { op: 'reconcile-probe', id: probeId, leaf: '_reconcile' })
        .catch((err) => ({ error: err.message }));
      await this.gateway.syncAll();
      reportProbe = { probeId, replyType: probe?.type ?? null, boot: probe?.boot ?? null, error: probe?.error ?? null };
    } else {
      await this.gateway.syncAll();
    }

    const genAfter = this.gateway.gen?.get?.(deviceId) ?? { boot: null, lastIndex: 0 };
    // 用旧代次读回，验证 gap/空口径。
    let oldGenerationRead = null;
    if (beforeBoot != null && genAfter.boot != null && beforeBoot !== genAfter.boot) {
      oldGenerationRead = await this.gateway.readGeneration(deviceId, beforeBoot, 0).catch((err) => ({ error: err.message }));
    }
    const commandsReply = await this.gateway.controlCommands().catch(() => ({ commands: [] }));
    const boxReceivedIds = new Set((commandsReply.commands ?? []).filter((c) => c.device === deviceId).map((c) => c.request?.id));

    // 区分“已真实结束”与“仍在途”。
    const ended = [];
    const inFlight = [];
    for (const attempt of Object.values(this.state.attempts)) {
      const cmds = attempt.commands?.filter((c) => c.device === deviceId) ?? [];
      for (const c of cmds) {
        const reached = boxReceivedIds.has(c.id) || c.receiptType === 'received';
        if (attempt.status === 'completed' && attempt.stages?.length) {
          ended.push(`${attempt.id}/${c.id}（${c.leaf}）：试验阶段证据已入工单，${reached ? '门盒确已收到命令' : '命令回执缺失但试验已闭环'}`);
        } else if (!reached) {
          inFlight.push(`${attempt.id}/${c.id}（${c.leaf}）：命令未获门盒接收留痕，需重办`);
        } else if (attempt.status !== 'completed') {
          inFlight.push(`${attempt.id}/${c.id}（${c.leaf}）：命令已达但试验未闭环`);
        }
      }
    }
    const latestChange = [...this.state.changes].reverse().find((c) => c.device === deviceId)
      ?? [...this.state.changes].reverse()[0] ?? null;
    const changeLeaf = latestChange?.leaf ?? this._leafForDevice(deviceId);
    const report = {
      device: deviceId, action, at: ISO(), atTick: this.state.sceneClock,
      generation: {
        beforeBoot, afterBoot: genAfter.boot, indexReset: beforeBoot !== genAfter.boot,
        oldGenerationGap: oldGenerationRead ? oldGenerationRead.gap === true : null,
        oldGenerationEvents: oldGenerationRead?.events?.length ?? null,
        controlBoot: controlAck?.boot ?? null,
      },
      ended, inFlight,
      probe: reportProbe,
      adjustmentImpact: latestChange
        ? `最近调整 ${latestChange.id}（${latestChange.detail}）影响门扇 ${changeLeaf ?? '?'}：旧证据按 r${latestChange.revision} 标记，影响旧证据审查与下次验收。`
        : '无铰链/安装调整；历史证据口径不受修订影响。',
      summary: `${deviceId} 重连对账：代次 ${beforeBoot}→${genAfter.boot}${beforeBoot !== genAfter.boot ? '（index/循环号已重置，旧代次读回 gap=' + (oldGenerationRead?.gap ?? '?') + '）' : ''}；已结束 ${ended.length} 项，在途 ${inFlight.length} 项。`,
    };
    this.state.reconciliations.push(report);
    this.audit('reconcile', report.summary, '门端');
    await this.persist();
    return report;
  }

  _leafForDevice(deviceId) {
    const map = { hinge: null, legacy: 'a2', modern: 'b9', gap: null, handover: 'a1' };
    return map[deviceId] ?? null;
  }

  buildReport() {
    return renderReportMarkdown(this.state, this.board(), this.state.reviews);
  }

  evidenceFilter({ leaf = null, run = null, kind = null, device = null } = {}) {
    return this.state.evidence.filter((r) =>
      (!leaf || r.leaf === leaf) && (!run || r.run === run) && (!kind || r.kind === kind) && (!device || r.sourceDevice === device));
  }

  async reset() {
    this._trialBusy = false;
    this.state = this._freshState();
    this.evidenceIds.clear();
    if (this.gateway) {
      this.state.addresses = this.gateway.addresses;
      await this.gateway.resetBench(); // 台架回到初始代次、链路重连、游标清空
    }
    await this.replayHistory(); // 在重置后的台架上重新回放 8 条契约来件
    this.audit('reset-order', '工单与台架纪元已重置并重新回放契约原始来件，可重新领取移交单。', '验收台');
    await this.persist();
    return this.boardWithPlans();
  }

  /** 唯一套件/门端动作的互斥锁：两个读数需求占同一装置，API 层也禁止并行。 */
  async _withTrialLock(action) {
    if (this._trialBusy) {
      const err = new Error('已有行程试验或成组复核在占用门端/唯一套件，请等待当前动作结束');
      err.status = 409;
      throw err;
    }
    this._trialBusy = true;
    try {
      return await action();
    } finally {
      this._trialBusy = false;
    }
  }

  _assertKitWindowFree(startTick, endTick) {
    for (const a of this.state.kit.allocations) {
      if (startTick < a.endTick && endTick > a.startTick) {
        const err = new Error(`便携套件 ${this.cfg.kit.id} 时间窗重叠：已有占用 ${a.attemptId}（scene ${a.startTick}→${a.endTick}）；count=1 不得并行`);
        err.status = 409;
        throw err;
      }
    }
  }
}

// 重新导出便于测试与入口使用。
export { normalizeEnvelope, planKitAllocation };
