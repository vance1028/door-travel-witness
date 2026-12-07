/* 验收台控制台：纯原生 JS，同源调用 /api。所有判读在服务端完成，这里只呈现与操作。 */
(() => {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  let contract = null;
  let boardData = null;
  let lastPaired = null;
  let lastSingle = null;
  let lastReview = null;
  const selectedKit = { choice: 'paired' };

  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { 'content-type': 'application/json' },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  let toastTimer = null;
  function toast(msg, isError = false) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = `toast${isError ? ' error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 4200);
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function badge(status) {
    const map = {
      'signed-off': ['badge-good', '✓ 已实物签收'],
      accepted: ['badge-good', '✓ 本次验收通过'],
      'evidence-pending': ['badge-warn', '待实际取证'],
      trialing: ['badge-info', '试验进行中'],
      registered: ['badge-neutral', '已登记'],
      'change-pending': ['badge-warn', '调整后待复验'],
      rejected: ['badge-critical', '驳回'],
    };
    const [cls, text] = map[status] ?? ['badge-neutral', status];
    return `<span class="badge ${cls}">${esc(text)}</span>`;
  }

  // ---------- 健康 ----------
  async function refreshHealth() {
    try {
      const h = await api('/api/health');
      $('#health-dot').className = `dot ${h.ok ? 'dot-ok' : 'dot-bad'}`;
      $('#health-text').textContent = h.ok ? `服务在线 · ${Object.keys(h.addresses?.devices ?? {}).length} 台合成设备` : '服务异常';
      $('#clock-chip').textContent = `scene ${h.sceneClock}`;
      $('#ev-chip').textContent = `证据 ${h.evidenceCount}`;
    } catch {
      $('#health-dot').className = 'dot dot-bad';
      $('#health-text').textContent = '服务不可达';
    }
  }

  // ---------- 看板 ----------
  async function refreshBoard() {
    boardData = await api('/api/board');
    renderBoard();
    renderKitOptions();
    renderLeaves();
    renderDevices();
    renderAudit(boardData.board.recentAudit);
    return boardData;
  }

  function renderBoard() {
    const b = boardData.board;
    $('#order-id').textContent = b.orderId;
    const claimState = $('#claim-state');
    if (b.claim) {
      claimState.innerHTML = `已领取：<b>${esc(b.claim.team)}</b> / ${esc(b.claim.operator)}（scene@${b.claim.atTick}，acceptPart=${b.claim.acceptPart}）`;
    }
    const scope = b.handedScope;
    const box = (title, items, render) => `<div class="scope-box"><h4>${title}（${items.length}）</h4><ul>${items.map(render).join('')}</ul></div>`;
    $('#handover-board').innerHTML = `
      <div class="scope-grid">
        ${box('已独立确认 / 实物签收（保留，不重复消耗门号）', scope.signedOff, (l) => `<li><b>${esc(l.id)}</b> ${badge(l.status)} ${l.signoff ? `签收单 ${esc(l.signoff.ticket)} / ${esc(l.signoff.team)} @scene${l.signoff.atScene}` : ''}</li>`)}
        ${box('本次须实际取证', scope.openForEvidence, (l) => `<li><b>${esc(l.id)}</b> ${badge(l.status)} ${l.openDirectives.length ? `指令 ${l.openDirectives.map(esc).join('、')}` : ''}</li>`)}
        ${box('本轮已验收', scope.acceptedThisRound, (l) => `<li><b>${esc(l.id)}</b> ${badge(l.status)}</li>`)}
        ${box('契约锚点', [{ t: `领取 receiveAt=${b.contractAnchors.receiveAtTick}` }, { t: `套件窗口 slot=[${b.contractAnchors.kitSlot.join(',')}]` }, { t: `移交截止 lateUntil=${b.contractAnchors.lateUntilTick}` }, { t: '唯一套件 uk2，count=1，不可并行' }], (x) => `<li>${esc(x.t)}</li>`)}
      </div>
      ${b.allocation ? renderAllocation(b.allocation) : '<p class="hint">尚未选择套件方案；下方 A/B 卡片给出两套排程与接管时刻，点击卡片即登记选择。</p>'}
      ${b.directives.length ? `<div class="directive-list">${b.directives.map((d) => `<div class="directive"><code>${esc(d.code)}</code> <b>${esc(d.leaf)}</b>：${esc(d.target)}<br>方向：${esc(d.direction)}<br>要求：${esc(d.required)}</div>`).join('')}</div>` : ''}
    `;
  }

  function fitWarnings(p) {
    const out = [];
    if (p?.live && !p.live.firstFitsSlot) {
      out.push(`实时起点 scene@${p.live.startTick} 的首段超出套件窗口 [${p.horizon.slotStart},${p.horizon.slotEnd}]`);
    }
    if (p?.live && !p.live.fitsLateDeadline) {
      out.push(`实时串行终点 scene@${p.live.serialEndTick} 晚于 lateUntil=${p.horizon.lateUntil}，排队段应作为跨班接管/有指向复验`);
    }
    return out.length
      ? `<div class="fit-warn">⚠ ${esc(out.join('；'))}</div>`
      : `<div class="fit-ok">实时排程落在套件窗口与移交截止内</div>`;
  }

  function renderAllocation(a) {
    return `<div class="scope-box" style="margin-top:6px">
      <h4>当前登记的套件分配：方案 ${a.choice === 'paired' ? 'A 合门干扰复验' : 'B b9 细门稳'}</h4>
      <div class="seg">首段 <b>${esc(a.first.label)}</b>：scene ${a.first.startTick} → ${a.first.endTick}</div>
      <div class="seg">排队段 <b>${esc(a.queued.label)}</b>：scene ${a.queued.startTick} → ${a.queued.endTick}</div>
      <div class="eta">⏱ 接管：${esc(a.takeover.note)}</div>
      <div class="trade">合同串行模板 ${esc(a.canonical.arithmetic)}；恰至 lateUntil：${a.canonical.endsAtLateUntil ? '是' : '否'}。<br>取舍：${esc(a.consequence)}</div>
      ${(a.live && (!a.live.firstFitsSlot || !a.live.fitsLateDeadline))
        ? `<div class="fit-warn">⚠ 领取后实时锚定的排程与合同模板窗口不同：首段窗口适配=${a.live.firstFitsSlot ? '是' : '否'}，串行在 lateUntil 前结束=${a.live.fitsLateDeadline ? '是' : '否'}；实际尝试 tick 以试验记录为准。</div>`
        : ''}
    </div>`;
  }

  function renderKitOptions() {
    const plans = boardData.plans;
    const cards = [
      { key: 'paired', p: plans.paired, title: '方案 A · 互相干扰现场复验（a1+a2 同序列）', icon: '🔗' },
      { key: 'single', p: plans.single, title: '方案 B · 新件 b9 单门停稳细核对', icon: '🔍' },
    ];
    $('#kit-options').innerHTML = cards.map(({ key, p, title, icon }) => `
      <div class="kit-option ${selectedKit.choice === key ? 'selected' : ''}" data-choice="${key}" role="button" tabindex="0" aria-pressed="${selectedKit.choice === key}">
        <h3><span>${icon}</span>${esc(title)}</h3>
        <div class="seg">实时锚定首段：${p.first.mountTicks} 贴装 + ${p.first.measureTicks} 量测 = <b>${p.first.durationTicks}</b> tick（scene ${p.first.startTick}→${p.first.endTick}）</div>
        <div class="seg">释放后接管：${esc(p.queued.label)}（scene ${p.queued.startTick}→${p.queued.endTick}）</div>
        <div class="seg" style="color:var(--muted)">合同模板（freeFrom=20）：${p.canonical.segments.map((s) => `${s.key === 'paired-interference' ? 'A合门' : 'B细查'} ${s.startTick}→${s.endTick}`).join('；')}，串行终点 ${p.canonical.endTick}${p.canonical.endsAtLateUntil ? ' = lateUntil 57' : ''}</div>
        <div class="eta">${esc(p.takeover.note)}</div>
        ${fitWarnings(p)}
        <div class="trade">${esc(p.consequence)}</div>
      </div>`).join('');
    $$('.kit-option').forEach((el) => {
      const choose = async () => {
        selectedKit.choice = el.dataset.choice;
        renderKitOptions();
        try {
          const r = await api('/api/kit/plan', { method: 'POST', body: { choice: selectedKit.choice } });
          boardData.board = r.board;
          renderBoard();
          toast(`已登记套件方案 ${selectedKit.choice === 'paired' ? 'A' : 'B'} 与接管时刻`);
        } catch (e) { toast(e.message, true); }
      };
      el.addEventListener('click', choose);
      el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); choose(); } });
    });
  }

  function renderLeaves() {
    const leaves = boardData.board.leaves;
    $('#leaves').innerHTML = leaves.map((l) => `
      <div class="leaf-card">
        <div class="leaf-top">
          <span class="leaf-id">${esc(l.id)}</span>
          ${badge(l.status)}
        </div>
        <div class="leaf-meta">${esc(l.setId)} / ${esc(l.role)}　·　方向：${l.hingeSource ? `<b>${esc(l.side)}</b>（独立设备 ${esc(l.hingeSource.device)}，b${l.hingeSource.transportBoot}，scene@${l.hingeSource.sceneAt}）` : '待 mount 来件'}　·　安装修订 r${l.installRevision}</div>
        ${l.signoff ? `<div class="leaf-basis">实物签收：<b>${esc(l.signoff.ticket)}</b> / ${esc(l.signoff.team)} / stage=${esc(l.signoff.stage)}（scene@${l.signoff.atScene}，来源 ${esc(l.signoff.sourceDevice)}）${l.signoff.supersededByRevision ? `　<span class="badge badge-critical">签收已被 r${l.signoff.supersededByRevision} 调整影响</span>` : ''}</div>` : ''}
        ${l.acceptanceBasis ? `<ul class="basis-list">${l.acceptanceBasis.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        ${l.id === 'a1' && l.signoff ? `<div style="margin-top:8px"><button class="btn btn-sm btn-outline" data-confirm="a1" type="button">重复核对 a1 签收（留痕，不消耗门号）</button></div>` : ''}
        ${l.openDirectives.length ? `<div class="directive">未结指向指令：${l.openDirectives.map(esc).join('、')}</div>` : ''}
      </div>`).join('');
    $$('[data-confirm]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        const r = await api('/api/confirm', { method: 'POST', body: { leaf: btn.dataset.confirm } });
        toast(`已重复确认 ${r.leafId}：confirmationSeq=${r.confirmationSeq}，未消耗试验门号（trialSeq=${r.trialSeq}）`);
        await refreshBoard();
      } catch (e) { toast(e.message, true); }
    }));
  }

  function renderDevices() {
    const tbody = $('#device-table tbody');
    tbody.innerHTML = boardData.board.equipment.map((d) => `
      <tr>
        <td><b>${esc(d.id)}</b></td>
        <td class="mono">${esc(d.mode)}${d.port ? ` :${d.port}` : ''}</td>
        <td>${esc(d.role)}${d.portable ? ' <span class="badge badge-warn">唯一便携</span>' : ''}</td>
        <td class="mono">profile b${d.profileBoot}</td>
        <td><div class="row-actions">
          <button class="btn btn-sm btn-outline" data-reconcile="${esc(d.id)}" data-action="sync">同步</button>
          <button class="btn btn-sm btn-outline" data-reconcile="${esc(d.id)}" data-action="restart">重启/重连</button>
          <button class="btn btn-sm btn-outline" data-reconcile="${esc(d.id)}" data-action="disconnect">断接+恢复</button>
          <button class="btn btn-sm btn-outline" data-reconcile="${esc(d.id)}" data-action="drop-reply">丢回执</button>
        </div></td>
      </tr>`).join('');
    $$('[data-reconcile]').forEach((btn) => btn.addEventListener('click', () => reconcile(btn.dataset.reconcile, btn.dataset.action)));
  }

  async function reconcile(device, action) {
    try {
      const r = await api('/api/device/reconcile', { method: 'POST', body: { device, action } });
      toast(r.summary);
      await refreshBoard();
      await refreshEvidence();
    } catch (e) { toast(e.message, true); }
  }

  function renderAudit(audit) {
    $('#audit-list').innerHTML = (audit ?? []).map((a) => `
      <div class="audit-item">
        <span class="a-tick">scene@${a.atTick ?? '-'}</span>
        <span class="a-actor">${esc(a.actor)}</span>
        <span>${esc(a.action)}：${esc(a.detail ?? '')}</span>
      </div>`).join('');
  }

  // ---------- 波形图（按 dataviz 参考色板：单序列蓝 + 临界回弹红标记 + 阈值线） ----------
  function waveformSvg(samples, threshold = 0.8) {
    if (!samples?.length) return '<p class="hint">无角度样本。</p>';
    const W = 560, H = 190, mL = 46, mR = 14, mT = 16, mB = 30;
    const iw = W - mL - mR, ih = H - mT - mB;
    const t0 = Math.min(...samples.map((s) => s.atMs));
    const t1 = Math.max(...samples.map((s) => s.atMs));
    const maxDeg = Math.max(...samples.map((s) => Math.abs(s.deg)), threshold);
    const yMax = Math.max(maxDeg * 1.18, threshold * 1.25, 1);
    const X = (t) => mL + ((t - t0) / (t1 - t0 || 1)) * iw;
    const Y = (d) => mT + ih - (Math.abs(d) / yMax) * ih;
    const gridVals = [0, yMax / 2, yMax];
    const grid = gridVals.map((v) => `<line class="grid-line" x1="${mL}" x2="${W - mR}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${mL - 6}" y="${Y(v) + 3.5}" text-anchor="end">${v.toFixed(1)}°</text>`).join('');
    const pts = samples.map((s) => `${X(s.atMs).toFixed(1)},${Y(s.deg).toFixed(1)}`).join(' ');
    const thY = Y(threshold);
    const dots = samples.map((s) => {
      const material = s.direction === 'rebound' && Math.abs(s.deg) >= threshold;
      const title = `${Math.round(s.atMs - t0)}ms · ${s.deg}° · ${s.direction}${material ? '（材料回弹）' : ''}`;
      if (material) return `<circle class="rebound-dot" cx="${X(s.atMs).toFixed(1)}" cy="${Y(s.deg).toFixed(1)}" r="5.5"><title>${esc(title)}</title></circle>`;
      return `<circle cx="${X(s.atMs).toFixed(1)}" cy="${Y(s.deg).toFixed(1)}" r="2.6" fill="#2a78d6" opacity="0.55"/>`;
    }).join('');
    const hits = samples.map((s) => `<circle class="hit" cx="${X(s.atMs).toFixed(1)}" cy="${Y(s.deg).toFixed(1)}" r="10"><title>${esc(`${Math.round(s.atMs - t0)}ms · ${s.deg}° · ${s.direction}`)}</title></circle>`).join('');
    return `
      <div class="chart-wrap">
        <svg class="wave" viewBox="0 0 ${W} ${H}" role="img" aria-label="角度回弹曲线，红点为材料回弹">
          ${grid}
          <line class="axis-line" x1="${mL}" x2="${W - mR}" y1="${Y(0)}" y2="${Y(0)}"/>
          <line class="threshold" x1="${mL}" x2="${W - mR}" y1="${thY}" y2="${thY}"/>
          <text class="threshold-label" x="${W - mR}" y="${thY - 5}" text-anchor="end">材料回弹阈值 ${threshold}°</text>
          <text x="${mL}" y="${H - 10}" text-anchor="start">0ms</text>
          <text x="${(mL + (W - mR)) / 2}" y="${H - 10}" text-anchor="middle">+${Math.round((t1 - t0) / 2)}ms</text>
          <text x="${W - mR}" y="${H - 10}" text-anchor="end">+${Math.round(t1 - t0)}ms</text>
          <polyline class="trace" points="${pts}"/>
          ${dots}${hits}
        </svg>
      </div>
      <details class="samples"><summary>样本表（${samples.length} 点，可访问视图）</summary>
        <table class="data samples"><thead><tr><th>相对 ms</th><th>角度°</th><th>方向</th></tr></thead><tbody>
        ${samples.map((s) => `<tr><td class="mono">${Math.round(s.atMs - t0)}</td><td class="mono">${s.deg}</td><td>${esc(s.direction)}</td></tr>`).join('')}
        </tbody></table>
      </details>`;
  }

  function evalCard(leaf, ev) {
    if (!ev) return '';
    const w = ev.waveform, g = ev.gap.best;
    const blockers = ev.blockers?.length ? `<ul class="block-list">${ev.blockers.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : '<p class="hint" style="color:var(--good)">无阻断项</p>';
    return `<div class="eval-card">
      <h5><span>门扇 ${esc(leaf)}</span>${ev.accepted ? '<span class="badge badge-good">证据成立</span>' : '<span class="badge badge-warn">未成立</span>'}</h5>
      <div class="metric-row">
        <span class="metric">停稳 <b>${w.settled ? '是' : '否'}</b>（${w.stableForMs}ms / 需 ${w.observationMs}）</span>
        <span class="metric">材料回弹 <b>${w.materialRebounds.length}</b></span>
        <span class="metric">终端角 <b>${w.terminalDeg == null ? '-' : w.terminalDeg}°</b></span>
        <span class="metric">门缝 <b>${g ? `${g.range.join('~')}mm · ${g.grade}` : '无'}</b></span>
        <span class="metric">接点保持 <b>${ev.contact.engagedMoments.length ? (ev.contact.persisted ? '是' : '否') : '无接触'}</b></span>
      </div>
      ${waveformSvg(w.samples, contract?.parameters?.rebound?.min?.[1] ?? 0.8)}
      <ul class="basis-list">${(ev.basis ?? []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      ${blockers}
    </div>`;
  }

  function renderTrialResults() {
    const host = $('#trial-results');
    let html = '';
    if (lastPaired) {
      const p = lastPaired;
      html += `<div class="trial-card">
        <h4>合门序列试验 ${esc(p.attempt.id)} <span class="badge badge-info">${esc(p.attempt.trialNo)} · ${esc(p.scenario)}</span></h4>
        <div class="trial-meta">scene ${p.attempt.sceneStartTick}→${p.attempt.sceneEndTick}；结果阶段 ${p.attempt.stages}；命令：${p.attempt.commands.map((c) => `${esc(c.leaf)}=${esc(c.status)}/b${c.receiptBoot ?? '?'}`).join('，')}；同事件可信：${p.attempt.shared?.credible ? '是' : '否'}${p.attempt.orderResolution ? `；顺序=${esc(p.attempt.orderResolution)}` : ''}${p.attempt.orderAnalysis ? `；顺序分析=${esc(p.attempt.orderAnalysis.order)} 范围=${JSON.stringify(p.attempt.orderAnalysis.range)}` : ''}</div>
        <div class="eval-grid">${Object.entries(p.evaluations).map(([leaf, ev]) => evalCard(leaf, ev)).join('')}</div>
      </div>`;
    }
    if (lastSingle) {
      const s = lastSingle;
      html += `<div class="trial-card">
        <h4>b9 单门停稳细核对 ${esc(s.attempt.id)} <span class="badge badge-info">${esc(s.attempt.trialNo)}</span> ${s.accept?.accepted ? '<span class="badge badge-good">已验收</span>' : ''}</h4>
        <div class="trial-meta">scene ${s.attempt.sceneStartTick}→${s.attempt.sceneEndTick}；阶段 ${s.attempt.stages}；占用套件 uk2（串行，不与合门段并行）</div>
        <div class="eval-grid">${evalCard('b9', s.evaluation)}</div>
      </div>`;
    }
    host.innerHTML = html || '';
  }

  function renderReview(r) {
    lastReview = r;
    const cls = r.review.verdict;
    const icon = cls === 'pass' ? '✅' : cls === 'interference-detected' ? '⛔' : '⚠️';
    const title = { pass: '成组复核通过：合测干涉已排除，未签收门以独立证据验收', 'interference-detected': '发现合测先后干涉 / 到位前回弹，整组不通过', 'sequence-unverified': '同一闭合事件不可信或顺序未知，需同步开始复验', inconclusive: '证据不足' }[cls] ?? cls;
    $('#review-result').innerHTML = `
      <div class="verdict-banner ${esc(cls)}">
        <span class="verdict-icon" aria-hidden="true">${icon}</span>
        <div>
          <h3>${esc(r.review.id)} · ${esc(title)}</h3>
          <p>attempt ${esc(r.review.attemptId)}（${esc(r.review.trialNo)}）；同一闭合事件可信：<b>${r.review.sharedCloseCredible ? '是' : '否'}</b>；顺序：${esc(r.review.order ?? '-')}${r.review.range ? `；可核实范围 ${JSON.stringify(r.review.range)}` : ''}</p>
          ${r.review.reasons.map((x) => `<p>· ${esc(x)}</p>`).join('')}
        </div>
      </div>
      <div class="table-wrap stage-table"><table class="data">
        <thead><tr><th>门扇</th><th>磁合@ms</th><th>接点保持</th><th>停稳(ms)</th><th>回弹</th><th>门缝</th><th>最终位置证明</th><th>阻断</th></tr></thead>
        <tbody>${r.review.stages.map((s) => `<tr>
          <td><b>${esc(s.leaf)}</b></td><td class="mono">${s.contactFirstEngageMs ?? '-'}</td>
          <td>${s.contactPersisted ? '是' : '否'}</td><td class="mono">${s.settled ? s.settleForMs : '-'}</td>
          <td>${s.rebound.length}</td>
          <td>${s.gap ? `${esc(s.gap.range.join('~'))} / ${esc(s.gap.grade)}` : '-'}</td>
          <td>${s.finalPositionProven ? '<span class="badge badge-good">是</span>' : '<span class="badge badge-critical">否</span>'}</td>
          <td class="mono">${esc((s.blockers ?? []).join(',') || '—')}</td>
        </tr>`).join('')}</tbody></table></div>`;
  }

  // ---------- 证据 / 循环 / 报告 ----------
  async function refreshEvidence() {
    const data = await api('/api/evidence');
    const tbody = $('#evidence-table tbody');
    tbody.innerHTML = data.records.slice(-120).reverse().map((r) => {
      const key = r.leaf ? `${r.leaf}${r.run ? '/' + r.run : ''}` : (r.kit ?? r.team ?? '-');
      let detail = '';
      if (r.kind === 'contact') detail = `engaged=${r.engaged} count=${r.count} fieldBoot=${r.fieldBoot}${r.cycleReused ? ' <span class="badge badge-warn">循环重用</span>' : ''}${r.countWrap ? ' <span class="badge badge-info">uint16 回绕</span>' : ''}`;
      else if (r.kind === 'angle') detail = `${r.deg}° ${r.direction} @${r.fieldMs}ms`;
      else if (r.kind === 'gap') detail = `kit=${r.kit} range=[${(r.range ?? []).join(',')}] physical@${r.physicalMs}`;
      else if (r.kind === 'mount') detail = `hinge=${r.hinge} physical@${r.physicalMs}`;
      else if (r.kind === 'handover') detail = `team=${r.team} ticket=${r.ticket} stage=${r.stage}`;
      return `<tr><td class="mono">${esc(r.id)}</td><td class="mono">${r.sceneAt}</td><td>${esc(r.sourceDevice)}</td><td>${esc(r.kind)}</td><td class="mono">${esc(key)}</td><td>${detail}</td></tr>`;
    }).join('');
    $('#cycle-notes').innerHTML = data.cycleNotes.length
      ? data.cycleNotes.map((n) => `<div class="cycle-note"><b>${esc(n.code)}</b> ${esc(n.detail)}</div>`).join('')
      : '<p class="hint">暂无循环号异常注记（新试验的重启复用可在设备「重启/重连」后观察）。</p>';
  }

  async function loadReport() {
    const r = await api('/api/report');
    $('#report-text').textContent = r.markdown;
  }

  // ---------- 动作绑定 ----------
  function busy(btn, fn) {
    return async (...args) => {
      btn.disabled = true;
      const old = btn.textContent;
      btn.textContent = '执行中…';
      // 试验/复核按钮同属唯一套件工作区：一个在途时全部禁用，杜绝前端并发占用。
      const actionBtns = $$('.action-bar .btn');
      actionBtns.forEach((b) => { if (b !== btn) b.disabled = true; });
      try { await fn(...args); } catch (e) { toast(e.message, true); }
      finally {
        btn.disabled = false;
        btn.textContent = old;
        actionBtns.forEach((b) => { b.disabled = false; });
      }
    };
  }

  $('#btn-claim').addEventListener('click', busy($('#btn-claim'), async () => {
    await api('/api/handover/claim', { method: 'POST', body: { team: $('#claim-team').value, operator: $('#claim-operator').value } });
    await refreshBoard(); await refreshEvidence(); await refreshHealth();
    toast('移交单已领取：已交范围、设备与接管时刻见看板');
  }));

  $('#btn-paired-clean').addEventListener('click', busy($('#btn-paired-clean'), async () => {
    const r = await api('/api/trials/paired', { method: 'POST', body: { scenario: 'clean' } });
    lastPaired = r; renderTrialResults(); await refreshBoard(); await refreshEvidence(); await refreshHealth();
    toast(`合门试验 ${r.attempt.trialNo} 完成，可点击「成组复核」`);
  }));
  $('#btn-paired-interfere').addEventListener('click', busy($('#btn-paired-interfere'), async () => {
    const r = await api('/api/trials/paired', { method: 'POST', body: { scenario: 'interference' } });
    lastPaired = r; renderTrialResults(); await refreshBoard(); await refreshEvidence();
    toast('负例试验完成：应被成组复核判为干涉，双接点吸合不能过关', true);
  }));
  $('#btn-paired-unknown').addEventListener('click', busy($('#btn-paired-unknown'), async () => {
    const r = await api('/api/trials/paired', { method: 'POST', body: { scenario: 'unknown-order' } });
    lastPaired = r; renderTrialResults(); await refreshBoard(); await refreshEvidence();
    toast('顺序未知脚本完成：系统给出可核实范围与独立证据，需同步复验', true);
  }));
  $('#btn-single-b9').addEventListener('click', busy($('#btn-single-b9'), async () => {
    const r = await api('/api/trials/single', { method: 'POST', body: { leaf: 'b9' } });
    lastSingle = r; renderTrialResults(); await refreshBoard(); await refreshEvidence(); await refreshHealth();
    toast(`b9 细核对 ${r.attempt.trialNo}：${r.accept.accepted ? '验收通过' : '未通过'}`);
  }));
  $('#btn-review').addEventListener('click', busy($('#btn-review'), async () => {
    const r = await api('/api/review', { method: 'POST', body: { setId: 'east' } });
    renderReview(r); await refreshBoard(); await refreshEvidence();
    toast(`成组复核 ${r.review.id}：${r.review.verdict}`);
  }));
  $('#btn-hinge').addEventListener('click', busy($('#btn-hinge'), async () => {
    const r = await api('/api/hinge/replace', {
      method: 'POST',
      body: { leaf: $('#hinge-leaf').value, newHinge: $('#hinge-side').value, restartHinge: $('#hinge-restart').checked },
    });
    $('#hinge-result').innerHTML = `已办理 <b>${esc(r.change.id)}</b>：${esc(r.change.detail)}<br>影响：旧证据 ${r.impact.oldEvidenceIds.length} 条保留可查但对 r${r.impact.revision} 失效；验收受影响=${r.impact.acceptanceAffected}；下次要求：${r.impact.nextRequired.map(esc).join('；')}`;
    await refreshBoard(); await refreshEvidence();
    toast('换铰链已回证：旧证据影响与下次验收要求已登记');
  }));
  $('#btn-register-leaf').addEventListener('click', busy($('#btn-register-leaf'), async () => {
    const id = ($('#reg-leaf-id').value || '').trim();
    if (!id) throw new Error('请填写门扇编号');
    const hinge = $('#reg-hinge').value || null;
    const r = await api('/api/leaves/register', { method: 'POST', body: { id, hinge } });
    $('#register-result').textContent = `已登记 ${id}${hinge ? `，安装方向 ${hinge} 已由 hinge 设备回读` : '（未提供方向，待 mount 来件）'}；工单 ${r.board.orderId}`;
    $('#reg-leaf-id').value = '';
    await refreshBoard(); await refreshEvidence();
    toast(`合成门扇 ${id} 已登记`);
  }));
  $('#btn-refresh').addEventListener('click', async () => {
    await Promise.all([refreshHealth(), refreshBoard(), refreshEvidence()]);
    if (lastReview) { /* 复核结果保留 */ }
    toast('已刷新');
  });
  $('#btn-reset').addEventListener('click', async () => {
    if (!window.confirm('确定清空当前工单并重新回放契约原始来件？（不影响台架设备进程）')) return;
    try {
      await api('/api/reset', { method: 'POST' });
      window.location.reload();
    } catch (e) { toast(e.message, true); }
  });
  $('#btn-report').addEventListener('click', busy($('#btn-report'), loadReport));

  $$('.tab').forEach((tab) => tab.addEventListener('click', () => {
    $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    const name = tab.dataset.tab;
    for (const n of ['evidence', 'cycles', 'audit', 'report']) $('#tab-' + n).classList.toggle('hidden', n !== name);
    if (name === 'evidence') refreshEvidence();
    if (name === 'cycles') refreshEvidence();
    if (name === 'audit' && boardData) renderAudit(boardData.board.recentAudit);
    if (name === 'report') loadReport();
  }));

  // ---------- 启动 ----------
  (async function init() {
    try { contract = await api('/api/contract'); } catch { contract = null; }
    await Promise.all([refreshHealth(), refreshBoard(), refreshEvidence()]);
    setInterval(refreshHealth, 5000);
  })();
})();
