const MAX_FILE_BYTES = 500 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const TRACK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function emit(target, type, detail = {}) {
  target.dispatchEvent(new CustomEvent(type, { detail }));
}

function waitForIce(pc, timeout = 8000) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, timeout);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

function waitForBuffer(channel, threshold = 512 * 1024) {
  if (channel.bufferedAmount <= threshold) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("La conexión se cerró durante la transferencia."));
    };
    const cleanup = () => {
      channel.removeEventListener("bufferedamountlow", onLow);
      channel.removeEventListener("close", onClose);
    };
    channel.bufferedAmountLowThreshold = threshold;
    channel.addEventListener("bufferedamountlow", onLow, { once: true });
    channel.addEventListener("close", onClose, { once: true });
  });
}

export class PeerNetwork extends EventTarget {
  constructor() {
    super();
    this.socket = null;
    this.peerId = null;
    this.peers = new Map();
    this.incoming = new Map();
    this.state = "connecting";
    this.catalogSearchId = 0;
    this.popularRequestId = 0;
    this.stopped = true;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.openSocket();
  }

  openSocket() {
    if (this.stopped) return;
    const port = import.meta.env.DEV ? "8787" : location.port;
    const authority = port ? `${location.hostname}:${port}` : location.hostname;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${scheme}//${authority}/ws`;
    this.state = "connecting";
    emit(this, "state", { state: this.state });
    const socket = new WebSocket(url);
    this.socket = socket;

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.reconnectAttempt = 0;
      this.state = "online";
      emit(this, "state", { state: this.state });
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      try {
        this.handleSignal(JSON.parse(event.data));
      } catch {
        emit(this, "error", { message: "Se recibió una señal inválida." });
      }
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.state = "offline";
      this.peerId = null;
      emit(this, "state", { state: this.state });
      this.incoming.clear();
      for (const peerId of this.peers.keys()) this.closePeer(peerId);
      this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) socket.close();
    });
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(1000 * 2 ** Math.min(this.reconnectAttempt, 5), 30000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  handleSignal(message) {
    if (message.type === "welcome") {
      this.peerId = message.peerId;
      emit(this, "identity", { peerId: this.peerId });
      return;
    }
    if (message.type === "error") {
      emit(this, "error", {
        message: message.message,
        ...(typeof message.target === "string" ? { peerId: message.target } : {}),
      });
      return;
    }
    if (message.type === "catalog-results") {
      emit(this, "catalog-results", message);
      return;
    }
    if (message.type === "catalog-changed") {
      emit(this, "catalog-changed");
      return;
    }
    if (message.type === "popular-results") {
      emit(this, "popular-results", message);
      return;
    }
    if (message.type === "popular-changed") {
      emit(this, "popular-changed");
      return;
    }
    if (message.type !== "signal" || !message.from || !message.signal) return;

    if (message.signal.kind === "offer") {
      this.incoming.set(message.from, message.signal);
      emit(this, "incoming", {
        peerId: message.from,
        trackId: typeof message.signal.trackId === "string" ? message.signal.trackId : null,
      });
      return;
    }
    if (message.signal.kind === "answer") {
      const peer = this.peers.get(message.from);
      if (peer?.pc.signalingState === "have-local-offer") {
        peer.pc.setRemoteDescription(message.signal.description).catch((error) => {
          emit(this, "error", { message: `No se pudo completar la conexión: ${error.message}` });
        });
      }
    }
  }

  sendSignal(target, signal) {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("No hay conexión con el servidor de señalización.");
    }
    this.socket.send(JSON.stringify({ type: "signal", target, signal }));
  }

  publishCatalog(tracks) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({ type: "catalog-update", tracks }));
    return true;
  }

  searchCatalog(query) {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("No hay conexión con el catálogo público.");
    }
    const requestId = ++this.catalogSearchId;
    this.socket.send(JSON.stringify({ type: "catalog-search", requestId, query }));
    return requestId;
  }

  requestPopular() {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("No hay conexión con el catálogo público.");
    }
    const requestId = ++this.popularRequestId;
    this.socket.send(JSON.stringify({ type: "popular-request", requestId }));
    return requestId;
  }

  recordPlay(trackId) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({ type: "play-event", trackId }));
    return true;
  }

  createPeer(peerId, initiator) {
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    const peer = { pc, channel: null, status: "connecting" };
    this.peers.set(peerId, peer);
    pc.addEventListener("connectionstatechange", () => {
      peer.status = pc.connectionState;
      emit(this, "peers", { peers: this.getPeers() });
      if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
        if (pc.connectionState !== "disconnected") this.closePeer(peerId);
      }
    });
    pc.addEventListener("datachannel", (event) => this.attachChannel(peerId, peer, event.channel));
    if (initiator) this.attachChannel(peerId, peer, pc.createDataChannel("sonora-files"));
    emit(this, "peers", { peers: this.getPeers() });
    return peer;
  }

  attachChannel(peerId, peer, channel) {
    peer.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.addEventListener("open", () => {
      peer.status = "connected";
      emit(this, "peers", { peers: this.getPeers() });
      emit(this, "ready", { peerId });
    });
    channel.addEventListener("message", (event) => {
      emit(this, "data", { peerId, data: event.data });
    });
    channel.addEventListener("close", () => {
      peer.status = "disconnected";
      emit(this, "peers", { peers: this.getPeers() });
    });
  }

  async connect(peerId, trackId = null) {
    this.validatePeerId(peerId);
    if (peerId === this.peerId) throw new Error("Ese es el código de este dispositivo.");
    if (this.peers.has(peerId)) throw new Error("Ya existe una conexión o intento con ese dispositivo.");
    if (trackId !== null && !TRACK_ID_PATTERN.test(trackId)) {
      throw new Error("No se pudo identificar la pista pública solicitada.");
    }
    const peer = this.createPeer(peerId, true);
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      await waitForIce(peer.pc);
      this.sendSignal(peerId, {
        kind: "offer",
        description: peer.pc.localDescription,
        ...(trackId ? { trackId } : {}),
      });
    } catch (error) {
      this.closePeer(peerId);
      throw error;
    }
  }

  async accept(peerId) {
    const offer = this.incoming.get(peerId);
    if (!offer) throw new Error("La invitación ya no está disponible.");
    const peer = this.createPeer(peerId, false);
    try {
      await peer.pc.setRemoteDescription(offer.description);
      this.incoming.delete(peerId);
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      await waitForIce(peer.pc);
      this.sendSignal(peerId, {
        kind: "answer",
        description: peer.pc.localDescription,
      });
      emit(this, "incoming", { peerId, removed: true });
    } catch (error) {
      this.closePeer(peerId);
      throw error;
    }
  }

  reject(peerId) {
    this.incoming.delete(peerId);
    emit(this, "incoming", { peerId, removed: true });
  }

  validatePeerId(peerId) {
    if (!/^[A-F0-9]{12}$/.test(peerId)) {
      throw new Error("El código debe tener 12 caracteres hexadecimales.");
    }
  }

  send(peerId, message) {
    const channel = this.peers.get(peerId)?.channel;
    if (!channel || channel.readyState !== "open") return false;
    channel.send(JSON.stringify(message));
    return true;
  }

  async sendFile(peerId, track, isStillShared) {
    const peer = this.peers.get(peerId);
    if (!peer?.channel || peer.channel.readyState !== "open") {
      throw new Error("El dispositivo ya no está conectado.");
    }
    if (!isStillShared()) throw new Error("Esta pista ya no está compartida.");
    if (track.file.size > MAX_FILE_BYTES) throw new Error("El archivo supera el límite de 500 MB.");
    const channel = peer.channel;
    channel.send(JSON.stringify({
      type: "file-start",
      trackId: track.id,
      name: track.name,
      size: track.file.size,
      mime: track.type,
    }));
    for (let offset = 0; offset < track.file.size; offset += CHUNK_BYTES) {
      if (!isStillShared() || channel.readyState !== "open") {
        if (channel.readyState === "open") channel.send(JSON.stringify({ type: "file-cancel", trackId: track.id }));
        return;
      }
      if (channel.bufferedAmount > 512 * 1024) await waitForBuffer(channel);
      const chunk = await track.file.slice(offset, offset + CHUNK_BYTES).arrayBuffer();
      channel.send(chunk);
    }
    channel.send(JSON.stringify({ type: "file-complete", trackId: track.id }));
  }

  getPeers() {
    return [...this.peers].map(([peerId, peer]) => ({ peerId, status: peer.status }));
  }

  closePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.pc.close();
    this.peers.delete(peerId);
    emit(this, "peers", { peers: this.getPeers() });
    emit(this, "closed", { peerId });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const peerId of this.peers.keys()) this.closePeer(peerId);
    this.socket?.close();
    this.socket = null;
  }
}

export { MAX_FILE_BYTES };
