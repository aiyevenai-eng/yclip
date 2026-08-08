'use strict';

const net = require('net');
const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');

const PROTOCOL = 'yclip-lan';
const PROTOCOL_VERSION = 1;
const DEFAULT_TCP_PORT = 47832;
const DEFAULT_DISCOVERY_PORT = 47833;
const MAX_FRAME_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DISCOVERY_INTERVAL_MS = 2000;
const PEER_TTL_MS = 8000;
const RECONNECT_INTERVAL_MS = 4000;
const KEEP_ALIVE_MS = 15000;

function randomId() {
  return crypto.randomBytes(8).toString('hex');
}

function randomPin() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function randomToken() {
  return crypto.randomBytes(24).toString('hex');
}

function getLanAddresses() {
  const addresses = [];
  let ifaces = {};
  try {
    ifaces = os.networkInterfaces() || {};
  } catch {
    return addresses;
  }
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      const family = info.family === 4 || info.family === 'IPv4';
      if (family && !info.internal && info.address) addresses.push(info.address);
    }
  }
  return [...new Set(addresses)];
}

function preferredLanAddress() {
  return getLanAddresses()[0] || '';
}

function attachFramer(socket, onMessage) {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0);
      if (!Number.isFinite(length) || length <= 0 || length > MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      if (buffer.length < 4 + length) break;
      const payload = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      try {
        onMessage(JSON.parse(payload.toString('utf8')));
      } catch {
        // Ignore malformed frames.
      }
    }
  });
}

function sendFrame(socket, message) {
  if (!socket || socket.destroyed) return false;
  try {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    if (body.length > MAX_FRAME_BYTES) return false;
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    socket.write(Buffer.concat([header, body]));
    return true;
  } catch {
    return false;
  }
}

class LanSync {
  constructor(options = {}) {
    this.getState = typeof options.getState === 'function' ? options.getState : () => ({});
    this.setState = typeof options.setState === 'function' ? options.setState : () => {};
    this.onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
    this.onPeers = typeof options.onPeers === 'function' ? options.onPeers : () => {};
    this.onItem = typeof options.onItem === 'function' ? options.onItem : () => {};
    this.serializeItem = typeof options.serializeItem === 'function' ? options.serializeItem : (item) => item;
    this.getRecentItems = typeof options.getRecentItems === 'function' ? options.getRecentItems : () => [];

    this.tcpServer = null;
    this.discoverySocket = null;
    this.discoveryTimer = null;
    this.reconnectTimer = null;
    this.keepAliveTimer = null;
    this.peerSweepTimer = null;
    this.socket = null;
    this.authenticated = false;
    this.connecting = false;
    this.peers = new Map();
    this.pairingPin = '';
    this.localAddresses = new Set();
    this.pendingConnect = null;
  }

  ensureIdentity() {
    const state = this.getState() || {};
    let deviceId = String(state.deviceId || '').trim();
    let deviceName = String(state.deviceName || '').trim();
    let changed = false;
    if (!deviceId) {
      deviceId = randomId();
      changed = true;
    }
    if (!deviceName) {
      deviceName = (os.hostname() || 'Mac').replace(/\.local$/i, '') || 'Mac';
      changed = true;
    }
    if (changed) {
      this.setState({
        ...state,
        deviceId,
        deviceName
      });
    }
    return { deviceId, deviceName };
  }

  publicStatus() {
    const state = this.getState() || {};
    const peer = this.authenticated && this.socket
      ? {
          deviceId: state.lastPeer?.deviceId || '',
          deviceName: state.lastPeer?.deviceName || '已连接设备',
          host: state.lastPeer?.host || this.socket.remoteAddress || '',
          port: state.lastPeer?.port || state.port || DEFAULT_TCP_PORT
        }
      : state.lastPeer || null;

    return {
      enabled: Boolean(state.enabled),
      status: state.status || 'idle',
      lastError: state.lastError || '',
      deviceId: state.deviceId || '',
      deviceName: state.deviceName || '',
      localAddress: preferredLanAddress(),
      port: Number(state.port) || DEFAULT_TCP_PORT,
      pairingPin: this.pairingPin || '',
      paired: Boolean(state.pairedToken),
      connected: Boolean(this.authenticated && this.socket && !this.socket.destroyed),
      peer,
      peers: this.listPeers()
    };
  }

  emitStatus(patch = {}) {
    const state = this.getState() || {};
    const next = {
      ...state,
      ...patch
    };
    this.setState(next);
    this.onStatus(this.publicStatus());
  }

  listPeers() {
    const now = Date.now();
    const { deviceId } = this.ensureIdentity();
    return [...this.peers.values()]
      .filter((peer) => now - peer.seenAt <= PEER_TTL_MS && peer.deviceId !== deviceId)
      .map((peer) => ({
        deviceId: peer.deviceId,
        deviceName: peer.deviceName,
        host: peer.host,
        port: peer.port,
        seenAt: peer.seenAt
      }))
      .sort((a, b) => a.deviceName.localeCompare(b.deviceName));
  }

  refreshPeers() {
    const before = this.peers.size;
    const now = Date.now();
    for (const [id, peer] of this.peers) {
      if (now - peer.seenAt > PEER_TTL_MS) this.peers.delete(id);
    }
    if (this.peers.size !== before || before > 0) this.onPeers(this.listPeers());
  }

  async start() {
    const state = this.getState() || {};
    if (!state.enabled) return this.publicStatus();
    this.ensureIdentity();
    if (!this.pairingPin && !state.pairedToken) this.pairingPin = randomPin();
    this.localAddresses = new Set(getLanAddresses());
    await this.startTcpServer();
    await this.startDiscovery();
    this.startReconnectLoop();
    this.startKeepAlive();
    if (!this.peerSweepTimer) {
      this.peerSweepTimer = setInterval(() => this.refreshPeers(), 2000);
    }
    this.emitStatus({
      status: this.authenticated ? 'connected' : state.pairedToken ? 'waiting' : 'listening',
      lastError: ''
    });
    return this.publicStatus();
  }

  async stop({ clearPairing = false } = {}) {
    this.clearTimers();
    this.dropSocket('stopped');
    if (this.tcpServer) {
      await new Promise((resolve) => this.tcpServer.close(() => resolve()));
      this.tcpServer = null;
    }
    if (this.discoverySocket) {
      try {
        this.discoverySocket.close();
      } catch {
        // ignore
      }
      this.discoverySocket = null;
    }
    this.peers.clear();
    this.onPeers([]);
    this.authenticated = false;
    this.connecting = false;
    this.pendingConnect = null;
    if (clearPairing) {
      this.pairingPin = '';
      this.emitStatus({
        enabled: false,
        status: 'idle',
        pairedToken: '',
        lastPeer: null,
        lastError: ''
      });
    } else {
      this.emitStatus({
        enabled: false,
        status: 'idle',
        lastError: ''
      });
    }
    return this.publicStatus();
  }

  clearTimers() {
    clearInterval(this.discoveryTimer);
    clearInterval(this.reconnectTimer);
    clearInterval(this.keepAliveTimer);
    clearInterval(this.peerSweepTimer);
    this.discoveryTimer = null;
    this.reconnectTimer = null;
    this.keepAliveTimer = null;
    this.peerSweepTimer = null;
  }

  regeneratePin() {
    this.pairingPin = randomPin();
    this.emitStatus({});
    return this.pairingPin;
  }

  async setEnabled(enabled) {
    const state = this.getState() || {};
    if (enabled) {
      this.setState({ ...state, enabled: true });
      if (!this.pairingPin && !state.pairedToken) this.pairingPin = randomPin();
      return this.start();
    }
    return this.stop({ clearPairing: false });
  }

  async unpair() {
    this.pairingPin = randomPin();
    this.dropSocket('unpaired');
    this.emitStatus({
      pairedToken: '',
      lastPeer: null,
      status: (this.getState() || {}).enabled ? 'listening' : 'idle',
      lastError: ''
    });
    if ((this.getState() || {}).enabled) await this.start();
    return this.publicStatus();
  }

  startKeepAlive() {
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = setInterval(() => {
      if (this.socket && this.authenticated && !this.socket.destroyed) {
        sendFrame(this.socket, { type: 'ping', at: Date.now() });
      }
    }, KEEP_ALIVE_MS);
  }

  startReconnectLoop() {
    clearInterval(this.reconnectTimer);
    this.reconnectTimer = setInterval(() => {
      const state = this.getState() || {};
      if (!state.enabled || this.authenticated || this.connecting) return;
      const peer = state.lastPeer;
      const token = state.pairedToken;
      if (peer?.host && token) {
        this.connectToPeer({ host: peer.host, port: peer.port || state.port || DEFAULT_TCP_PORT, token }).catch(() => {});
      }
    }, RECONNECT_INTERVAL_MS);
  }

  async startTcpServer() {
    if (this.tcpServer) return;
    const state = this.getState() || {};
    const port = Number(state.port) || DEFAULT_TCP_PORT;
    this.tcpServer = net.createServer((socket) => this.handleIncomingSocket(socket));
    await new Promise((resolve, reject) => {
      this.tcpServer.once('error', reject);
      this.tcpServer.listen(port, '0.0.0.0', () => {
        this.tcpServer.removeListener('error', reject);
        resolve();
      });
    }).catch((error) => {
      this.tcpServer = null;
      this.emitStatus({ status: 'error', lastError: error.message || '无法监听端口' });
      throw error;
    });
  }

  async startDiscovery() {
    if (this.discoverySocket) return;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.discoverySocket = socket;
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(DEFAULT_DISCOVERY_PORT, () => {
        try {
          socket.setBroadcast(true);
        } catch {
          // ignore
        }
        socket.removeListener('error', reject);
        resolve();
      });
    }).catch((error) => {
      this.discoverySocket = null;
      console.error('[lan-sync:discovery]', error);
      return;
    });

    socket.on('message', (msg, rinfo) => {
      try {
        const payload = JSON.parse(msg.toString('utf8'));
        if (payload?.protocol !== PROTOCOL || payload?.version !== PROTOCOL_VERSION) return;
        const { deviceId } = this.ensureIdentity();
        if (!payload.deviceId || payload.deviceId === deviceId) return;
        if (this.localAddresses.has(rinfo.address)) return;
        const peer = {
          deviceId: String(payload.deviceId),
          deviceName: String(payload.deviceName || 'Mac'),
          host: String(payload.host || rinfo.address),
          port: Number(payload.port) || DEFAULT_TCP_PORT,
          seenAt: Date.now()
        };
        this.peers.set(peer.deviceId, peer);
        this.onPeers(this.listPeers());
      } catch {
        // ignore
      }
    });

    clearInterval(this.discoveryTimer);
    this.discoveryTimer = setInterval(() => this.broadcastPresence(), DISCOVERY_INTERVAL_MS);
    this.broadcastPresence();
  }

  broadcastPresence() {
    if (!this.discoverySocket) return;
    const state = this.getState() || {};
    if (!state.enabled) return;
    const { deviceId, deviceName } = this.ensureIdentity();
    const addresses = getLanAddresses();
    this.localAddresses = new Set(addresses);
    const port = Number(state.port) || DEFAULT_TCP_PORT;
    for (const host of addresses.length ? addresses : ['']) {
      const payload = Buffer.from(JSON.stringify({
        protocol: PROTOCOL,
        version: PROTOCOL_VERSION,
        deviceId,
        deviceName,
        host,
        port
      }), 'utf8');
      try {
        this.discoverySocket.send(payload, 0, payload.length, DEFAULT_DISCOVERY_PORT, '255.255.255.255');
      } catch {
        // ignore
      }
    }
  }

  handleIncomingSocket(socket) {
    socket.setNoDelay(true);
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) socket.destroy();
    }, 8000);

    attachFramer(socket, (message) => {
      if (message?.type === 'hello') {
        settled = true;
        clearTimeout(timeout);
        this.acceptHello(socket, message);
        return;
      }
      if (!this.socket || socket !== this.socket || !this.authenticated) return;
      this.handleAuthedMessage(message);
    });

    socket.on('close', () => {
      clearTimeout(timeout);
      if (this.socket === socket) this.handleSocketClosed();
    });
    socket.on('error', () => {
      clearTimeout(timeout);
    });
  }

  acceptHello(socket, message) {
    const state = this.getState() || {};
    const { deviceId, deviceName } = this.ensureIdentity();
    const providedToken = String(message.token || '').trim();
    const providedPin = String(message.pin || '').trim();
    const storedToken = String(state.pairedToken || '').trim();
    let ok = false;
    let nextToken = storedToken;

    if (storedToken && providedToken && providedToken === storedToken) {
      ok = true;
    } else if (this.pairingPin && providedPin && providedPin === this.pairingPin) {
      ok = true;
      nextToken = randomToken();
    }

    if (!ok) {
      sendFrame(socket, { type: 'hello-fail', reason: '配对失败，请检查配对码' });
      socket.end();
      return;
    }

    if (this.socket && this.socket !== socket) this.dropSocket('replaced');
    this.socket = socket;
    this.authenticated = true;
    this.connecting = false;
    const remoteHost = String(message.host || socket.remoteAddress || '').replace(/^::ffff:/, '');
    this.emitStatus({
      status: 'connected',
      pairedToken: nextToken,
      lastError: '',
      lastPeer: {
        deviceId: String(message.deviceId || ''),
        deviceName: String(message.deviceName || 'Mac'),
        host: remoteHost,
        port: Number(message.port) || Number(state.port) || DEFAULT_TCP_PORT
      }
    });
    sendFrame(socket, {
      type: 'hello-ok',
      deviceId,
      deviceName,
      token: nextToken,
      host: preferredLanAddress(),
      port: Number(state.port) || DEFAULT_TCP_PORT
    });
    this.sendRecentBatch();
  }

  async connectToPeer({ host, port, pin, token } = {}) {
    const state = this.getState() || {};
    if (!state.enabled) throw new Error('请先开启局域网同步');
    const targetHost = String(host || '').trim();
    const targetPort = Number(port) || Number(state.port) || DEFAULT_TCP_PORT;
    if (!targetHost) throw new Error('请选择或填写设备地址');
    if (this.authenticated && this.socket && !this.socket.destroyed) {
      return this.publicStatus();
    }
    if (this.connecting) return this.publicStatus();

    this.connecting = true;
    this.emitStatus({ status: 'connecting', lastError: '' });

    const { deviceId, deviceName } = this.ensureIdentity();
    const authToken = String(token || state.pairedToken || '').trim();
    const authPin = String(pin || '').trim();

    await new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.connect({ host: targetHost, port: targetPort }, () => {
        this.pendingConnect = {
          resolve: (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          },
          socket
        };
        attachFramer(socket, (message) => {
          if (message?.type === 'hello-ok') {
            this.socket = socket;
            this.authenticated = true;
            this.connecting = false;
            const pending = this.pendingConnect;
            this.pendingConnect = null;
            this.emitStatus({
              status: 'connected',
              pairedToken: String(message.token || authToken || ''),
              lastError: '',
              lastPeer: {
                deviceId: String(message.deviceId || ''),
                deviceName: String(message.deviceName || 'Mac'),
                host: targetHost,
                port: targetPort
              }
            });
            this.sendRecentBatch();
            pending?.resolve(this.publicStatus());
            return;
          }
          if (message?.type === 'hello-fail') {
            this.connecting = false;
            const pending = this.pendingConnect;
            this.pendingConnect = null;
            socket.destroy();
            const reason = message.reason || '配对失败';
            this.emitStatus({ status: 'error', lastError: reason });
            pending?.reject(new Error(reason));
            return;
          }
          if (this.socket === socket && this.authenticated) this.handleAuthedMessage(message);
        });

        sendFrame(socket, {
          type: 'hello',
          deviceId,
          deviceName,
          host: preferredLanAddress(),
          port: Number(state.port) || DEFAULT_TCP_PORT,
          token: authToken || undefined,
          pin: authPin || undefined
        });
      });

      const timer = setTimeout(() => {
        this.connecting = false;
        const pending = this.pendingConnect;
        this.pendingConnect = null;
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        this.emitStatus({ status: state.pairedToken ? 'waiting' : 'listening', lastError: '连接超时' });
        pending?.reject(new Error('连接超时'));
      }, 8000);

      socket.setNoDelay(true);
      socket.on('error', (error) => {
        if (this.pendingConnect?.socket === socket) {
          const pending = this.pendingConnect;
          this.pendingConnect = null;
          this.connecting = false;
          clearTimeout(timer);
          this.emitStatus({ status: state.pairedToken ? 'waiting' : 'listening', lastError: error.message || '连接失败' });
          pending?.reject(error);
        }
      });
      socket.on('close', () => {
        if (this.socket === socket) this.handleSocketClosed();
        else if (this.pendingConnect?.socket === socket) {
          const pending = this.pendingConnect;
          this.pendingConnect = null;
          this.connecting = false;
          clearTimeout(timer);
          pending?.reject(new Error('连接已关闭'));
        }
      });
    });

    return this.publicStatus();
  }

  handleAuthedMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ping') {
      sendFrame(this.socket, { type: 'pong', at: Date.now() });
      return;
    }
    if (message.type === 'pong') return;
    if (message.type === 'item' && message.item) {
      this.onItem(message.item);
      return;
    }
    if (message.type === 'sync-batch' && Array.isArray(message.items)) {
      message.items.forEach((item) => this.onItem(item));
    }
  }

  handleSocketClosed() {
    const wasAuthed = this.authenticated;
    this.socket = null;
    this.authenticated = false;
    this.connecting = false;
    const state = this.getState() || {};
    if (!state.enabled) {
      this.emitStatus({ status: 'idle' });
      return;
    }
    this.emitStatus({
      status: state.pairedToken ? 'waiting' : 'listening',
      lastError: wasAuthed ? '连接已断开，正在重试…' : state.lastError || ''
    });
  }

  dropSocket(_reason) {
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    if (socket && !socket.destroyed) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  }

  disconnectPeer() {
    this.dropSocket('manual');
    const state = this.getState() || {};
    this.emitStatus({
      status: state.enabled ? (state.pairedToken ? 'waiting' : 'listening') : 'idle',
      lastError: ''
    });
    return this.publicStatus();
  }

  canSyncItem(item) {
    if (!item || !item.signature) return false;
    if (item.source === 'lan-sync') return false;
    if (item.kind === 'imageGroup') return false;
    return true;
  }

  buildWireItem(item) {
    if (!this.canSyncItem(item)) return null;
    const payload = this.serializeItem(item);
    if (!payload) return null;
    if (payload.imageBase64) {
      const bytes = Buffer.byteLength(payload.imageBase64, 'base64');
      if (bytes > MAX_IMAGE_BYTES) {
        this.emitStatus({ lastError: '图片过大，已跳过同步（上限 8MB）' });
        return null;
      }
    }
    return payload;
  }

  broadcastItem(item) {
    if (!this.authenticated || !this.socket || this.socket.destroyed) return false;
    const payload = this.buildWireItem(item);
    if (!payload) return false;
    return sendFrame(this.socket, { type: 'item', item: payload });
  }

  sendRecentBatch() {
    if (!this.authenticated || !this.socket || this.socket.destroyed) return;
    const items = (this.getRecentItems() || [])
      .map((item) => this.buildWireItem(item))
      .filter(Boolean)
      .slice(0, 20);
    if (!items.length) return;
    sendFrame(this.socket, { type: 'sync-batch', items });
  }
}

module.exports = {
  LanSync,
  DEFAULT_TCP_PORT,
  DEFAULT_DISCOVERY_PORT,
  MAX_IMAGE_BYTES
};
