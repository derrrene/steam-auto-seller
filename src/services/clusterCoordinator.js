import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { logger } from './logger.js';

const CLUSTER_AAD = Buffer.from('sas-lan-v1', 'utf8');
const HEARTBEAT_INTERVAL_MS = 4_000;
const MAX_CLOCK_SKEW_MS = 60_000;
const DEFAULT_UDP_PORT = 34567;
const DEFAULT_FAILOVER_TIMEOUT_SEC = 20;

export function deriveClusterId(clusterKeyHex) {
  if (!clusterKeyHex || typeof clusterKeyHex !== 'string') return '';
  return crypto
    .createHash('sha256')
    .update(`sas-cluster-id:${clusterKeyHex}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Encrypt & authenticate a LAN heartbeat/claim packet with AES-256-GCM using the Vault's clusterKey.
 * Zero plaintext account/device info is exposed on the Wi-Fi / LAN wire.
 */
export function encryptClusterPacket(payloadObj, clusterKeyHex) {
  const keyBuf = Buffer.from(String(clusterKeyHex || ''), 'hex');
  if (keyBuf.length !== 32) {
    throw new Error('Cluster key must be a 32-byte (64-hex) key.');
  }
  const clusterId = deriveClusterId(clusterKeyHex);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(CLUSTER_AAD);
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.from(
    JSON.stringify({
      v: 1,
      cid: clusterId,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
    }),
    'utf8'
  );
}

/**
 * Decrypt & verify a LAN heartbeat packet. Returns null if key/cluster/tag/timestamp fails.
 */
export function decryptClusterPacket(rawBuf, clusterKeyHex, nowMs = Date.now()) {
  if (!rawBuf || !clusterKeyHex) return null;
  let outer;
  try {
    outer = JSON.parse(Buffer.isBuffer(rawBuf) ? rawBuf.toString('utf8') : String(rawBuf));
  } catch {
    return null;
  }
  if (!outer || outer.v !== 1 || typeof outer.cid !== 'string') return null;

  const expectedCid = deriveClusterId(clusterKeyHex);
  if (outer.cid !== expectedCid) return null;

  try {
    const keyBuf = Buffer.from(clusterKeyHex, 'hex');
    if (keyBuf.length !== 32) return null;
    const iv = Buffer.from(String(outer.iv || ''), 'base64');
    const tag = Buffer.from(String(outer.tag || ''), 'base64');
    const ct = Buffer.from(String(outer.ct || ''), 'base64');
    if (iv.length !== 12 || tag.length !== 16 || ct.length === 0) return null;

    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAAD(CLUSTER_AAD);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const data = JSON.parse(pt);
    if (!data || typeof data !== 'object' || !data.nodeId) return null;

    // Anti-replay clock window check
    const ts = Number(data.ts || 0);
    if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > MAX_CLOCK_SKEW_MS) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

/**
 * Compute all IPv4 LAN subnet broadcast addresses (plus 255.255.255.255) for zero-config discovery.
 */
export function getLanBroadcastAddresses() {
  const targets = new Set(['255.255.255.255']);
  try {
    const ifaces = os.networkInterfaces();
    for (const addrs of Object.values(ifaces || {})) {
      for (const info of addrs || []) {
        if (!info || info.family !== 'IPv4' || info.internal) continue;
        if (!info.address || !info.netmask) continue;
        const ipParts = info.address.split('.').map(Number);
        const maskParts = info.netmask.split('.').map(Number);
        if (ipParts.length !== 4 || maskParts.length !== 4) continue;
        if (ipParts.some((n) => !Number.isInteger(n)) || maskParts.some((n) => !Number.isInteger(n))) continue;
        // Skip /32 point-to-point / VPN interfaces (e.g. Tailscale 255.255.255.255) whose "broadcast" is just self
        if (maskParts.every((m) => m === 255)) continue;
        const bcast = ipParts.map((ip, idx) => (ip | (~maskParts[idx] & 255)) & 255).join('.');
        if (bcast !== '0.0.0.0' && bcast !== info.address) targets.add(bcast);
      }
    }
  } catch {
    // Fall back to global broadcast
  }
  return Array.from(targets);
}

/**
 * Pure, deterministic Priority + Automatic Failover leader election.
 * Every online node on the LAN runs the exact same function and agrees on the same Primary!
 */
export function electClusterLeader(selfNode, peersList = [], { failoverTimeoutMs = 20_000, nowMs = Date.now() } = {}) {
  const alivePeers = (Array.isArray(peersList) ? peersList : []).filter(
    (p) => p && p.nodeId && p.nodeId !== selfNode.nodeId && nowMs - Number(p.lastSeenAt || 0) <= failoverTimeoutMs
  );

  const allActive = [
    { ...selfNode, isSelf: true, lastSeenAt: nowMs },
    ...alivePeers.map((p) => ({ ...p, isSelf: false })),
  ];

  // If a peer is actively mid-sell right now, yield to it briefly so we never collide mid-batch
  const currentlySellingPeer = alivePeers.find((p) => Boolean(p.isSelling));

  // Eligible leader candidates = nodes not pinned to standby_only
  const eligible = allActive.filter((n) => n.roleMode !== 'standby_only');
  if (eligible.length === 0) {
    return {
      leader: null,
      isPrimary: false,
      role: 'standby',
      reason:
        selfNode.roleMode === 'standby_only'
          ? 'This PC is set to Standby Only (Guard codes & manual actions only).'
          : 'No eligible Primary node online.',
      activePeers: alivePeers,
      allActive,
    };
  }

  // Prefer nodes with unlocked vaults if any unlocked eligible node is online
  const unlockedEligible = eligible.filter((n) => Boolean(n.vaultUnlocked));
  const pool = unlockedEligible.length > 0 ? unlockedEligible : eligible;

  const sorted = [...pool].sort((a, b) => {
    const priDiff = Number(b.priority || 0) - Number(a.priority || 0);
    if (priDiff !== 0) return priDiff;
    const connDiff = Number(Boolean(b.steamConnected)) - Number(Boolean(a.steamConnected));
    if (connDiff !== 0) return connDiff;
    return String(a.nodeId).localeCompare(String(b.nodeId));
  });

  let leader = sorted[0];
  let yieldedToActiveSell = false;
  if (currentlySellingPeer && leader.nodeId === selfNode.nodeId && !selfNode.isSelling) {
    leader = { ...currentlySellingPeer, isSelf: false };
    yieldedToActiveSell = true;
  }

  const isPrimary = leader.nodeId === selfNode.nodeId;
  let reason = '';
  if (isPrimary) {
    reason =
      alivePeers.length > 0
        ? `Elected Primary (priority ${selfNode.priority}) across ${allActive.length} online PCs.`
        : 'Running as Primary (only PC online on your LAN).';
  } else if (selfNode.roleMode === 'standby_only') {
    reason = `Standby Only mode — "${leader.nodeName}" handles Auto-Sell & Auto-Confirm.`;
  } else if (yieldedToActiveSell) {
    reason = `Waiting for "${leader.nodeName}" to finish its active selling batch.`;
  } else {
    reason = `Standby — "${leader.nodeName}" (priority ${leader.priority}) is currently Primary. Will take over automatically if it goes offline.`;
  }

  return {
    leader,
    isPrimary,
    role: isPrimary ? 'primary' : 'standby',
    reason,
    activePeers: alivePeers,
    allActive,
  };
}

/**
 * Zero-config encrypted LAN coordinator for multi-device Steam Auto-Seller setups.
 * Lets multiple PCs share the same cloned SDA authenticator while ensuring ONLY ONE PC
 * (highest priority online) triggers Auto-Sell, Timed Sells, and Auto-Confirm at any time.
 */
export class ClusterCoordinator extends EventEmitter {
  constructor({ configStore, getRuntimeState = null } = {}) {
    super();
    this.configStore = configStore;
    this.getRuntimeState = getRuntimeState;

    this.socket = null;
    this.socketBound = false;
    this.socketError = null;
    this.heartbeatTimer = null;
    this.sweepTimer = null;
    this.peers = new Map(); // nodeId -> peer record
    this._lastOneWayReplyAt = new Map(); // nodeId -> timestamp ms
    this.packetsSent = 0;
    this.packetsReceived = 0;
    this.lastSendError = null;
    this.lastPacketSentAt = null;
    this.lastPacketReceivedAt = null;
    this._lastElectionKey = '';
    this._running = false;
  }

  _getClusterConfig() {
    const cfg = this.configStore.getConfig().cluster || {};
    const nodeName = String(cfg.nodeName || '').trim() || os.hostname() || 'This PC';
    const priority = Math.max(1, Math.min(1000, Math.round(Number(cfg.priority ?? 100))));
    const roleMode = cfg.roleMode === 'standby_only' ? 'standby_only' : 'auto';
    const udpPort = Math.max(1024, Math.min(65535, Math.round(Number(cfg.udpPort ?? DEFAULT_UDP_PORT))));
    const failoverTimeoutSec = Math.max(
      10,
      Math.min(300, Math.round(Number(cfg.failoverTimeoutSec ?? DEFAULT_FAILOVER_TIMEOUT_SEC)))
    );
    const peerIps = Array.isArray(cfg.peerIps)
      ? cfg.peerIps.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    return {
      enabled: cfg.enabled !== false,
      nodeName,
      priority,
      roleMode,
      udpPort,
      failoverTimeoutSec,
      peerIps,
    };
  }

  _buildSelfNode() {
    const cCfg = this._getClusterConfig();
    const rt = typeof this.getRuntimeState === 'function' ? this.getRuntimeState() || {} : {};
    return {
      nodeId: this.configStore.getLocalNodeId(),
      nodeName: cCfg.nodeName,
      platform: process.platform,
      priority: cCfg.priority,
      roleMode: cCfg.roleMode,
      vaultUnlocked: Boolean(this.configStore.isVaultUnlocked()),
      steamConnected: Boolean(rt.steamConnected),
      isSelling: Boolean(rt.isSelling),
      activeJobId: rt.activeJobId || null,
      sdaCount: Number(rt.sdaCount || 0),
    };
  }

  _getActiveClusterKey() {
    if (!this.configStore.isVaultUnlocked()) return '';
    return this.configStore.getClusterKey() || '';
  }

  start() {
    const cCfg = this._getClusterConfig();
    const key = this._getActiveClusterKey();
    if (!cCfg.enabled || !key) {
      this.stop({ sendBye: false });
      this._emitIfChanged(true);
      return;
    }

    if (this._running && this.socket) {
      this.sendHeartbeat();
      this._emitIfChanged(true);
      return;
    }

    this.stop({ sendBye: false });
    this._running = true;
    this.socketError = null;

    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket = sock;

      sock.on('error', (err) => {
        this.socketError = err?.message || 'UDP LAN socket error';
        this.socketBound = false;
        logger.warn('cluster', `LAN Multi-Device sync socket warning: ${this.socketError}`);
        this._emitIfChanged(true);
      });

      sock.on('message', (msg, rinfo) => {
        this._handleIncomingDatagram(msg, rinfo);
      });

      sock.bind(cCfg.udpPort, () => {
        if (this.socket !== sock) return;
        this.socketBound = true;
        this.socketError = null;
        try {
          sock.setBroadcast(true);
        } catch {
          // Ignore if OS rejects setBroadcast
        }
        logger.info(
          'cluster',
          `Multi-Device LAN Sync active on UDP :${cCfg.udpPort} as "${cCfg.nodeName}" (priority ${cCfg.priority}).`
        );
        this.sendHeartbeat();
        this._emitIfChanged(true);
      });

      this.heartbeatTimer = setInterval(() => {
        this.sendHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);
      this.heartbeatTimer.unref?.();

      this.sweepTimer = setInterval(() => {
        this._pruneExpiredPeers();
      }, 3_000);
      this.sweepTimer.unref?.();
    } catch (err) {
      this.socketError = err?.message || 'Failed to initialize LAN sync';
      this._running = false;
      logger.warn('cluster', `Could not start LAN Multi-Device sync: ${this.socketError}`);
    }
  }

  stop({ sendBye = true } = {}) {
    if (sendBye && this.socket && this.socketBound) {
      this._broadcastPacket('bye');
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      try {
        sock.close();
      } catch {
        // Ignore close errors
      }
    }
    this.socketBound = false;
    this._running = false;
    this.peers.clear();
    this._lastOneWayReplyAt.clear();
  }

  restart() {
    this.stop({ sendBye: true });
    this.start();
  }

  sendHeartbeat(type = 'heartbeat', extraTargets = []) {
    if (!this._running || !this.socket || !this.socketBound) return;
    this._broadcastPacket(type, extraTargets);
  }

  _broadcastPacket(type = 'heartbeat', extraTargets = []) {
    const key = this._getActiveClusterKey();
    if (!key || !this.socket || !this.socketBound) return;
    const cCfg = this._getClusterConfig();
    const selfNode = this._buildSelfNode();
    const payload = {
      type,
      ...selfNode,
      knownPeerIds: Array.from(this.peers.keys()),
      ts: Date.now(),
      nonce: crypto.randomBytes(6).toString('hex'),
    };
    let packet;
    try {
      packet = encryptClusterPacket(payload, key);
    } catch {
      return;
    }

    // Build deduplicated target list: LAN broadcasts + direct unicast to every known/configured peer
    // (Unicast replies pass through Wi-Fi broadcast filters and stateful firewalls!)
    const targetPairs = new Map(); // "ip:port" -> { address, port, isBroadcast }
    const addTarget = (address, port = cCfg.udpPort, isBroadcast = false) => {
      const addr = String(address || '').trim();
      const p = Number(port) || cCfg.udpPort;
      if (!addr || p < 1 || p > 65535) return;
      const k = `${addr}:${p}`;
      const existing = targetPairs.get(k);
      targetPairs.set(k, {
        address: addr,
        port: p,
        isBroadcast: existing ? existing.isBroadcast && isBroadcast : isBroadcast,
      });
    };

    for (const addr of getLanBroadcastAddresses()) {
      addTarget(addr, cCfg.udpPort, true);
    }
    for (const peer of this.peers.values()) {
      if (peer.address) {
        addTarget(peer.address, peer.port || cCfg.udpPort, false);
        if (peer.port && peer.port !== cCfg.udpPort) {
          addTarget(peer.address, cCfg.udpPort, false);
        }
      }
    }
    for (const ip of cCfg.peerIps || []) {
      addTarget(ip, cCfg.udpPort, false);
    }
    for (const t of extraTargets || []) {
      if (typeof t === 'string') addTarget(t, cCfg.udpPort, false);
      else if (t && t.address) addTarget(t.address, t.port || cCfg.udpPort, false);
    }

    for (const { address, port, isBroadcast } of targetPairs.values()) {
      try {
        this.socket.send(packet, 0, packet.length, port, address, (err) => {
          if (!err) {
            this.packetsSent += 1;
            this.lastPacketSentAt = Date.now();
            if (!isBroadcast) {
              this.lastSendError = null;
            }
          } else if (!isBroadcast) {
            this.lastSendError = `${address}:${port} (${err.code || err.message || 'send error'})`;
          }
        });
      } catch (err) {
        if (!isBroadcast) {
          this.lastSendError = `${address}:${port} (${err?.code || err?.message || 'send error'})`;
        }
      }
    }
  }

  _handleIncomingDatagram(rawBuf, rinfo) {
    const key = this._getActiveClusterKey();
    if (!key) return;
    const msg = decryptClusterPacket(rawBuf, key, Date.now());
    if (!msg) return;

    const localId = this.configStore.getLocalNodeId();
    if (msg.nodeId === localId) return;

    this.packetsReceived += 1;
    this.lastPacketReceivedAt = Date.now();

    if (msg.type === 'bye') {
      this._lastOneWayReplyAt.delete(msg.nodeId);
      if (this.peers.delete(msg.nodeId)) {
        logger.info('cluster', `Peer "${msg.nodeName || msg.nodeId}" went offline — re-evaluating Primary role.`);
        this._emitIfChanged(true);
      }
      return;
    }

    const prev = this.peers.get(msg.nodeId);
    const isNew = !prev;
    const cCfg = this._getClusterConfig();
    const peerAddress = rinfo?.address || prev?.address || '';
    const peerPort = Number(rinfo?.port || 0) || prev?.port || cCfg.udpPort;
    const knownPeerIds = Array.isArray(msg.knownPeerIds)
      ? msg.knownPeerIds.map((id) => String(id)).slice(0, 32)
      : null;

    this.peers.set(msg.nodeId, {
      nodeId: String(msg.nodeId),
      nodeName: String(msg.nodeName || 'Peer PC').slice(0, 64),
      platform: String(msg.platform || 'unknown'),
      priority: Math.max(1, Math.min(1000, Math.round(Number(msg.priority ?? 100)))),
      roleMode: msg.roleMode === 'standby_only' ? 'standby_only' : 'auto',
      vaultUnlocked: Boolean(msg.vaultUnlocked),
      steamConnected: Boolean(msg.steamConnected),
      isSelling: Boolean(msg.isSelling),
      activeJobId: msg.activeJobId || null,
      sdaCount: Number(msg.sdaCount || 0),
      knownPeerIds,
      address: peerAddress,
      port: peerPort,
      lastSeenAt: Date.now(),
    });

    const directReply = peerAddress
      ? [
          { address: peerAddress, port: peerPort },
          ...(peerPort !== cCfg.udpPort ? [{ address: peerAddress, port: cCfg.udpPort }] : []),
        ]
      : [];

    const peerSeesUs = Array.isArray(knownPeerIds) ? knownPeerIds.includes(localId) : null;
    const now = Date.now();
    if (isNew) {
      logger.info(
        'cluster',
        `Discovered LAN peer "${msg.nodeName || msg.nodeId}" (${peerAddress || 'LAN'}, priority ${msg.priority}).`
      );
      // Reply immediately via direct unicast + broadcast so the peer discovers us right away!
      this._lastOneWayReplyAt.set(msg.nodeId, now);
      this.sendHeartbeat('heartbeat', directReply);
    } else if (peerSeesUs === false && directReply.length > 0) {
      // Peer hasn't seen our heartbeats yet — reply immediately to its exact source ip:port (throttled to 3s)
      const lastReply = this._lastOneWayReplyAt.get(msg.nodeId) || 0;
      if (now - lastReply >= 3_000) {
        this._lastOneWayReplyAt.set(msg.nodeId, now);
        this.sendHeartbeat('heartbeat', directReply);
      }
    }
    this._emitIfChanged(isNew);
  }

  _pruneExpiredPeers() {
    const cCfg = this._getClusterConfig();
    const timeoutMs = cCfg.failoverTimeoutSec * 1000;
    const now = Date.now();
    let removed = false;
    for (const [id, peer] of this.peers.entries()) {
      if (now - peer.lastSeenAt > timeoutMs) {
        this.peers.delete(id);
        removed = true;
        logger.warn(
          'cluster',
          `LAN peer "${peer.nodeName}" missed heartbeats for ${cCfg.failoverTimeoutSec}s — marking offline (failover active).`
        );
      }
    }
    if (removed) {
      this._emitIfChanged(true);
    }
  }

  getElection() {
    const cCfg = this._getClusterConfig();
    const selfNode = this._buildSelfNode();
    if (!cCfg.enabled) {
      return {
        leader: { ...selfNode, isSelf: true },
        isPrimary: true,
        role: 'standalone',
        reason: 'Multi-Device LAN Sync is turned off — this PC runs standalone.',
        activePeers: [],
        allActive: [{ ...selfNode, isSelf: true, lastSeenAt: Date.now() }],
      };
    }

    return electClusterLeader(selfNode, Array.from(this.peers.values()), {
      failoverTimeoutMs: cCfg.failoverTimeoutSec * 1000,
      nowMs: Date.now(),
    });
  }

  /**
   * Returns true if THIS computer is currently authorized to run background automation
   * (Auto-Scan Auto-Sell, scheduled Timed Sells, and background Auto-Confirm polling).
   */
  shouldRunAutomation() {
    const cCfg = this._getClusterConfig();
    if (!cCfg.enabled) return true;
    const election = this.getElection();
    return Boolean(election.isPrimary);
  }

  getStatus() {
    const cCfg = this._getClusterConfig();
    const key = this._getActiveClusterKey();
    const clusterId = key ? deriveClusterId(key) : '';
    const selfNode = this._buildSelfNode();
    const election = this.getElection();
    const leaderId = election.leader?.nodeId || null;

    const nodes = election.allActive.map((n) => {
      const twoWay = n.isSelf
        ? true
        : Array.isArray(n.knownPeerIds)
        ? n.knownPeerIds.includes(selfNode.nodeId)
        : null;
      return {
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        platform: n.platform,
        priority: n.priority,
        roleMode: n.roleMode,
        isSelf: Boolean(n.isSelf),
        isPrimary: n.nodeId === leaderId,
        vaultUnlocked: Boolean(n.vaultUnlocked),
        steamConnected: Boolean(n.steamConnected),
        isSelling: Boolean(n.isSelling),
        sdaCount: Number(n.sdaCount || 0),
        twoWay,
        address: n.isSelf ? 'this PC' : n.address || 'LAN',
        lastSeenMsAgo: n.isSelf ? 0 : Math.max(0, Date.now() - Number(n.lastSeenAt || Date.now())),
      };
    });

    const hasOneWayPeer = nodes.some((n) => !n.isSelf && n.twoWay === false);
    const hasLegacyPeer = nodes.some((n) => !n.isSelf && n.twoWay === null);

    return {
      enabled: cCfg.enabled,
      running: this._running && this.socketBound,
      socketError: this.socketError,
      clusterId,
      udpPort: cCfg.udpPort,
      failoverTimeoutSec: cCfg.failoverTimeoutSec,
      self: selfNode,
      role: election.role, // 'primary' | 'standby' | 'standalone'
      isPrimary: election.isPrimary,
      reason: election.reason,
      leaderName: election.leader?.nodeName || selfNode.nodeName,
      leaderNodeId: leaderId,
      peerCount: election.activePeers.length,
      onlineCount: nodes.length,
      nodes,
      diagnostics: {
        packetsSent: this.packetsSent,
        packetsReceived: this.packetsReceived,
        lastSendError: this.lastSendError,
        hasOneWayPeer,
        hasLegacyPeer,
      },
    };
  }

  _emitIfChanged(force = false) {
    const status = this.getStatus();
    const key = JSON.stringify({
      en: status.enabled,
      run: status.running,
      err: status.socketError,
      role: status.role,
      lid: status.leaderNodeId,
      nodes: status.nodes.map(
        (n) => `${n.nodeId}:${n.priority}:${n.roleMode}:${n.isPrimary}:${n.steamConnected}:${n.isSelling}:${n.twoWay}`
      ),
    });
    if (force || key !== this._lastElectionKey) {
      const prevKey = this._lastElectionKey;
      this._lastElectionKey = key;
      if (prevKey && status.enabled) {
        logger.info('cluster', `Role status: ${status.role.toUpperCase()} — ${status.reason}`);
      }
      this.emit('updated', status);
    }
  }
}
