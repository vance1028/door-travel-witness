import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { pack, unpack } from '../tools/fixture.mjs';
import { normalizeEnvelope } from './evidence.mjs';

const REQUEST_TIMEOUT_MS = 4000;

class LinkClosedError extends Error {
  constructor(deviceId) {
    super(`设备链路已关闭: ${deviceId}`);
    this.code = 'LINK_CLOSED';
  }
}

/**
 * DoorGateway —— 本地门端采集/命令通道。
 * 只连 127.0.0.1 的合成台架：控制端(JSON line) + 每台设备各自的
 * line / binary(2 字节长度前缀) / udp 链路。
 *
 * 职责：
 *  - 以 id 配对请求/回应（received 只证明接到；真实观测走 push/read）；
 *  - 归一化设备事件为 EvidenceRecord 并对外发 'evidence'；
 *  - 跟踪每台设备外层代次 boot 与 index 游标，重启后游标重置、gap 可识别；
 *  - 链路断接后可重连（UDP 重新 listen），把“请求是否到达/回执是否丢失”暴露给工单服务。
 */
export class DoorGateway extends EventEmitter {
  constructor(contract, { timeoutMs = REQUEST_TIMEOUT_MS, logger = null } = {}) {
    super();
    this.contract = contract;
    this.timeoutMs = timeoutMs;
    this.logger = logger ?? (() => {});
    this.addresses = null;
    this.controlLink = null;
    this.links = new Map(); // deviceId -> DeviceLink
    this.pending = new Map(); // `${deviceId}:${id}` -> {resolve,reject,timer}
    this.controlWaiters = [];
    this.controlChain = Promise.resolve();
    this.gen = new Map(); // deviceId -> { boot, lastIndex }
    this.sceneClock = 0; // 最近一次台架整数时钟（设备信封 at / advance 回执）
    this.closed = false;
  }

  async connect(addresses) {
    this.addresses = addresses;
    this.controlLink = await this._openTcp('controller', addresses.controller, 'line', true);
    this.controlLink.onMessage((msg) => {
      if (Number.isInteger(msg?.at)) this.sceneClock = msg.at;
      const waiter = this.controlWaiters.shift();
      if (waiter) waiter(msg);
      else this.emit('control-message', msg);
    });
    for (const profile of this.contract.devices) {
      const addr = addresses.devices[profile.id];
      if (!addr) throw new Error(`台架地址缺少设备 ${profile.id}`);
      await this._openDeviceLink(profile.id, addr.mode, addr.port);
    }
    return this;
  }

  async _openDeviceLink(deviceId, mode, port) {
    const existing = this.links.get(deviceId);
    if (existing) await existing.close().catch(() => {});
    const link = mode === 'udp'
      ? await this._openUdp(deviceId, port)
      : await this._openTcp(deviceId, port, mode, false);
    this.links.set(deviceId, link);
    link.onMessage((msg) => this._handleDeviceMessage(deviceId, link, msg));
    link.onClose(() => {
      this.logger(`[gateway] ${deviceId} 链路关闭`);
      this._rejectPendingFor(deviceId, new LinkClosedError(deviceId));
      this.emit('link-close', deviceId);
    });
    if (mode === 'udp') {
      // UDP 无连接；listen 注册后台架才推送。用稳定 id 配对 hello。
      await this._rawRequest(deviceId, link, { op: 'listen', id: `listen-${deviceId}` }, { timeoutMs: this.timeoutMs });
    } else {
      // TCP 设备发一个 hello，拿到 depth/代次信息并激活链路。
      await this._rawRequest(deviceId, link, { op: 'hello', id: `hello-${deviceId}` }, { timeoutMs: this.timeoutMs }).catch(() => {});
    }
    return link;
  }

  async reconnectDevice(deviceId) {
    const profile = this.contract.devices.find((d) => d.id === deviceId);
    const addr = this.addresses.devices[deviceId];
    if (!profile || !addr) throw new Error(`未知设备 ${deviceId}`);
    const link = await this._openDeviceLink(deviceId, addr.mode, addr.port);
    const g = this.gen.get(deviceId);
    this.emit('link-reopen', deviceId, { boot: g?.boot ?? null });
    return link;
  }

  _openTcp(key, port, mode, isControl) {
    const socket = createConnection({ port, host: '127.0.0.1' });
    const link = new TcpLink(socket, mode);
    socket.on('error', () => {});
    return once(socket, 'connect').then(() => link);
  }

  async _openUdp(deviceId, port) {
    const socket = createSocket('udp4');
    await new Promise((resolve, reject) => {
      socket.once('listening', resolve);
      socket.once('error', reject);
      socket.bind(0, '127.0.0.1');
    });
    return new UdpLink(socket, port);
  }

  _handleDeviceMessage(deviceId, link, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (Number.isInteger(msg.at)) this.sceneClock = Math.max(this.sceneClock, msg.at);
    if (msg.boot != null) {
      const g = this.gen.get(deviceId) ?? { boot: null, lastIndex: 0 };
      if (msg.boot !== g.boot) g.lastIndex = 0; // 代次变化，index 重新起算
      g.boot = msg.boot;
      this.gen.set(deviceId, g);
    }
    // 真实设备事件：外层带 kind/index，是 push 或 history 中的事件。
    if (msg.kind && msg.device) {
      if (Number.isInteger(msg.index)) {
        const g = this.gen.get(deviceId);
        if (g && msg.boot === g.boot) g.lastIndex = Math.max(g.lastIndex, msg.index);
      }
      const rec = normalizeEnvelope(msg);
      if (rec) this.emit('evidence', rec);
      this.emit('device-event', rec);
      return;
    }
    // 请求配对回应（received/history/hello/unsupported）。
    if (msg.id != null) {
      const key = `${deviceId}:${msg.id}`;
      const pending = this.pending.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(key);
        pending.resolve(msg);
      }
    }
    this.emit('device-message', deviceId, msg);
  }

  _rawRequest(deviceId, link, request, { timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const key = `${deviceId}:${request.id}`;
      const timer = setTimeout(() => {
        if (this.pending.has(key)) {
          this.pending.delete(key);
          reject(new Error(`设备 ${deviceId} 请求 ${request.op}#${request.id} 超时`));
        }
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer });
      try {
        link.send(request);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(err);
      }
    });
  }

  /** 向设备发请求并按 id 配对回应；链路断开时自动重连一次再试。 */
  async request(deviceId, request, opts = {}) {
    if (!request || typeof request.id !== 'string') {
      // 允许无 id 的单向发送，但现场协议要求请求以 id 配对；这里补一个。
      request = { ...request, id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
    }
    let link = this.links.get(deviceId);
    if (!link || link.closed) link = await this.reconnectDevice(deviceId);
    try {
      return await this._rawRequest(deviceId, link, request, opts);
    } catch (err) {
      if (err?.code === 'LINK_CLOSED' || /链路关闭|超时/.test(err.message)) {
        const relinked = await this.reconnectDevice(deviceId);
        return this._rawRequest(deviceId, relinked, request, opts);
      }
      throw err;
    }
  }

  /** 读取设备历史。默认按当前代次 + 已收游标增量；传 boot 可显式读旧代次（会得到 gap/空）。 */
  async read(deviceId, { boot = null, after = null } = {}) {
    const g = this.gen.get(deviceId) ?? { boot: null, lastIndex: 0 };
    const useAfter = after ?? g.lastIndex ?? 0;
    const id = `read-${deviceId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const reply = await this.request(deviceId, { op: 'read', id, ...(boot != null ? { boot } : {}), after: useAfter });
    if (reply.type === 'history') {
      for (const ev of reply.events ?? []) {
        const rec = normalizeEnvelope(ev);
        if (rec) this.emit('evidence', rec);
      }
      if (boot == null && reply.boot != null) {
        const cur = this.gen.get(deviceId) ?? { boot: null, lastIndex: 0 };
        if (cur.boot !== reply.boot) {
          cur.boot = reply.boot;
          cur.lastIndex = 0;
        }
        for (const ev of reply.events ?? []) {
          if (Number.isInteger(ev.index)) cur.lastIndex = Math.max(cur.lastIndex, ev.index);
        }
        this.gen.set(deviceId, cur);
      }
    }
    return reply;
  }

  /** 全量同步所有设备当前代次缓存（启动回填 / 脚本后兜底）。 */
  async syncAll() {
    const out = {};
    for (const profile of this.contract.devices) {
      try {
        // 先用 after=0 全量拉当前代次，保证重启后游标正确、不被旧 after 污染。
        out[profile.id] = await this.read(profile.id, { after: 0 });
      } catch (err) {
        out[profile.id] = { error: err.message };
        this.logger(`[gateway] sync ${profile.id} 失败: ${err.message}`);
      }
    }
    return out;
  }

  /** 显式读旧代次：契约保证 gap=true 且 events/receipts 为空，不能跨代次解释。 */
  async readGeneration(deviceId, boot, after = 0) {
    return this.read(deviceId, { boot, after });
  }

  /** 控制端操作（advance/inject/isolate/resume/restart/drop-reply/commands），FIFO 等一个 ack。 */
  control(operation) {
    const run = this.controlChain.then(() => this._controlOnce(operation));
    this.controlChain = run.catch(() => {});
    return run;
  }

  _controlOnce(operation) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.controlWaiters.indexOf(waiter);
        if (idx >= 0) this.controlWaiters.splice(idx, 1);
        reject(new Error(`控制端操作 ${operation.op} 超时`));
      }, this.timeoutMs);
      const waiter = (msg) => { clearTimeout(timer); resolve(msg); };
      this.controlWaiters.push(waiter);
      try {
        this.controlLink.send(operation);
      } catch (err) {
        clearTimeout(timer);
        const idx = this.controlWaiters.indexOf(waiter);
        if (idx >= 0) this.controlWaiters.splice(idx, 1);
        reject(err);
      }
    });
  }

  async controlCommands() {
    return this.control({ op: 'commands' });
  }

  /**
   * 让台架整体复位到初始代次（新的“现场纪元”），然后清空本地代次游标、
   * 重连全部设备链路并全量同步。供工单重置使用，避免跨复位的 id/时钟混淆。
   */
  async resetBench() {
    await this.control({ op: 'reset-bench' });
    await new Promise((r) => setTimeout(r, 60));
    this.gen.clear();
    this.sceneClock = 0;
    for (const profile of this.contract.devices) {
      try { await this.reconnectDevice(profile.id); } catch (err) {
        this.logger(`[gateway] reset 后重连 ${profile.id} 失败: ${err.message}`);
      }
    }
    await this.syncAll();
    return this;
  }

  _rejectPendingFor(deviceId, error) {
    const prefix = `${deviceId}:`;
    for (const [key, p] of this.pending) {
      if (key.startsWith(prefix)) {
        clearTimeout(p.timer);
        this.pending.delete(key);
        p.reject(error);
      }
    }
  }

  async close() {
    this.closed = true;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    await Promise.all([...this.links.values()].map((l) => l.close().catch(() => {})));
    if (this.controlLink) await this.controlLink.close().catch(() => {});
  }
}

class TcpLink {
  constructor(socket, mode) {
    this.socket = socket;
    this.mode = mode;
    this.closed = false;
    this.deliver = null;
    this._unpack = unpack(mode, (item) => this.deliver?.(item));
    socket.on('data', (chunk) => { try { this._unpack(chunk); } catch { this.close(); } });
    socket.on('close', () => { this.closed = true; this.onCloseCb?.(); });
    socket.on('error', () => {});
  }
  onMessage(cb) { this.deliver = cb; }
  onClose(cb) { this.onCloseCb = cb; }
  send(object) {
    if (this.closed) throw new LinkClosedError('tcp');
    this.socket.write(pack(this.mode, object));
  }
  close() {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    return new Promise((resolve) => {
      this.socket.once('close', resolve);
      this.socket.destroy();
      setTimeout(resolve, 200);
    });
  }
}

class UdpLink {
  constructor(socket, port) {
    this.socket = socket;
    this.port = port;
    this.closed = false;
    this.deliver = null;
    this._unpack = unpack('udp', (item) => this.deliver?.(item));
    socket.on('message', (data) => { try { this._unpack(data); } catch {} });
    socket.on('error', () => {});
  }
  onMessage(cb) { this.deliver = cb; }
  onClose(cb) { this.onCloseCb = cb; }
  send(object) {
    const buffer = pack('udp', object);
    this.socket.send(buffer, this.port, '127.0.0.1');
  }
  close() {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    return new Promise((resolve) => this.socket.close(() => {
      this.onCloseCb?.();
      resolve();
    }));
  }
}
