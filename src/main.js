import "@fontsource/dm-sans/400.css";
import "@fontsource/dm-sans/500.css";
import "@fontsource/dm-sans/600.css";
import "@fontsource/dm-sans/700.css";
import { clearTracks, createTrack, listTracks, removeTrack, saveTrack } from "./library.js";
import { MAX_FILE_BYTES, PeerNetwork } from "./network.js";
import "./styles.css";

const $ = (selector) => document.querySelector(selector);
const audio = $("#audio-element");
const network = new PeerNetwork();
const state = {
  tracks: [],
  peers: [],
  incoming: new Set(),
  remoteLibraries: new Map(),
  catalogQuery: "",
  catalogRequestId: 0,
  catalogResults: [],
  catalogTotal: 0,
  catalogLoading: false,
  catalogSearchTimer: null,
  popularTracks: [],
  popularRequestId: 0,
  popularLoading: false,
  downloads: new Map(),
  pendingCatalogTracks: new Map(),
  outgoing: new Set(),
  autoShareImports: false,
  currentTrack: null,
  currentUrl: null,
  currentPlaybackCounted: false,
  audioContext: null,
  analyser: null,
  visualizerFrame: 0,
};

function showToast(message) {
  const region = $("#toast-region");
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  region.replaceChildren(toast);
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.remove(), 4200);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["kB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; value >= 1000 && index < units.length; index += 1) {
    value /= 1000;
    unit = units[index];
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${unit}`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function createButton(text, className, label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = text;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", onClick);
  return button;
}

function renderTracks() {
  const list = $("#local-tracks");
  list.replaceChildren();
  $("#track-count").textContent = `${state.tracks.length} ${state.tracks.length === 1 ? "canción" : "canciones"}`;
  $("#library-summary").textContent = state.tracks.length
    ? `${state.tracks.length} ${state.tracks.length === 1 ? "archivo importado" : "archivos importados"} en este dispositivo. Comparte cada pista o activa Publicar al importar.`
    : "Importa audio desde este dispositivo. Tú eliges si cada pista se comparte manualmente o al importarla.";
  $("#empty-library").hidden = state.tracks.length > 0;
  $("#clear-library").disabled = state.tracks.length === 0;

  for (const track of state.tracks) {
    const row = document.createElement("article");
    row.className = "track-row";

    const play = createButton("▶", "icon-button track-play", `Reproducir ${track.name}`, () => playTrack(track));
    play.title = `Reproducir ${track.name}`;

    const details = document.createElement("div");
    details.className = "track-details";
    const name = document.createElement("span");
    name.className = "track-name";
    name.textContent = track.name;
    name.title = track.name;
    const metadata = document.createElement("span");
    metadata.className = "track-meta";
    metadata.textContent = formatBytes(track.size);
    details.append(name, metadata);

    const sharing = document.createElement("label");
    sharing.className = "share-control";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(track.shared);
    checkbox.setAttribute("aria-label", `Compartir ${track.name}`);
    checkbox.addEventListener("change", async () => {
      track.shared = checkbox.checked;
      try {
        await saveTrack(track);
        updateShareStatus();
        syncLibraries();
        syncCatalog();
      } catch (error) {
        checkbox.checked = !checkbox.checked;
        track.shared = checkbox.checked;
        showToast(`No se pudo guardar el permiso: ${error.message}`);
      }
    });
    const shareLabel = document.createElement("span");
    shareLabel.textContent = "Compartir";
    sharing.append(checkbox, shareLabel);

    const remove = createButton("Quitar", "text-button remove-track", `Quitar ${track.name} de la biblioteca`, async () => {
      try {
        await removeTrack(track.id);
        state.tracks = state.tracks.filter((item) => item.id !== track.id);
        if (state.currentTrack?.id === track.id) stopPlayback();
        renderTracks();
        updateShareStatus();
        syncLibraries();
        syncCatalog();
      } catch (error) {
        showToast(`No se pudo quitar el archivo: ${error.message}`);
      }
    });

    row.append(play, details, sharing, remove);
    list.append(row);
  }
  updateShareStatus();
}

function updateShareStatus() {
  const shared = state.tracks.filter((track) => track.shared).length;
  const status = $("#share-status");
  status.replaceChildren();
  const dot = document.createElement("span");
  dot.className = `status-dot ${shared ? "status-dot-live" : "status-dot-muted"}`;
  const message = document.createElement("span");
  message.textContent = shared
    ? `${shared} ${shared === 1 ? "pista pública" : "pistas públicas"}`
    : "Ninguna pista pública";
  status.append(dot, message);
  $("#share-status-detail").textContent = message.textContent;
}

function renderPopularTracks() {
  const list = $("#weekly-list");
  const empty = $("#weekly-empty");
  list.replaceChildren();

  if (network.state !== "online") {
    empty.hidden = false;
    empty.textContent = "Conéctate al catálogo para consultar las reproducciones de esta semana.";
    return;
  }
  if (state.popularLoading && !state.popularTracks.length) {
    empty.hidden = false;
    empty.textContent = "Cargando reproducciones…";
    return;
  }
  if (!state.popularTracks.length) {
    empty.hidden = false;
    empty.textContent = "Aún no hay reproducciones registradas. Importa una pista en el celular, activa Compartir y déjala abierta mientras la escuchas.";
    return;
  }

  empty.hidden = true;
  state.popularTracks.forEach((track, index) => {
    const row = document.createElement("li");
    row.className = "weekly-row";

    const rank = document.createElement("span");
    rank.className = "weekly-rank";
    rank.setAttribute("aria-label", `Puesto ${index + 1}`);
    rank.textContent = String(index + 1);

    const details = document.createElement("div");
    details.className = "weekly-track-details";
    const name = document.createElement("span");
    name.className = "track-name";
    name.textContent = track.name;
    name.title = track.name;
    const meta = document.createElement("span");
    meta.className = "track-meta";
    meta.textContent = track.peerId
      ? `Disponible · Usuario ${track.peerId}`
      : "El dueño no está conectado ahora";
    details.append(name, meta);

    const plays = document.createElement("span");
    plays.className = "weekly-count";
    plays.textContent = `${new Intl.NumberFormat("es").format(track.plays)} ${track.plays === 1 ? "reproducción" : "reproducciones"}`;

    const peer = track.peerId && state.peers.find((item) => item.peerId === track.peerId);
    const ownTrack = track.peerId === network.peerId;
    const connect = createButton(
      ownTrack ? "Tu pista" : peer?.status === "connected" ? "Conectado" : peer ? "Conectando…" : track.peerId ? "Conectar" : "No disponible",
      "button button-secondary weekly-connect",
      `Conectar con el usuario ${track.peerId || "desconectado"}`,
      () => connectToPeer(track.peerId),
    );
    connect.disabled = !track.peerId || ownTrack || Boolean(peer);
    row.append(rank, details, plays, connect);
    list.append(row);
  });
}

function loadPopularTracks() {
  if (network.state !== "online") {
    state.popularLoading = false;
    renderPopularTracks();
    return;
  }
  state.popularLoading = true;
  renderPopularTracks();
  try {
    state.popularRequestId = network.requestPopular();
  } catch (error) {
    state.popularLoading = false;
    renderPopularTracks();
    showToast(error.message);
  }
}

function syncCatalog() {
  const tracks = state.tracks
    .filter((track) => track.shared)
    .map(({ id, name, size }) => ({ id, name, size }));
  network.publishCatalog(tracks);
}

function renderCatalog() {
  const results = $("#catalog-results");
  results.replaceChildren();
  const status = $("#catalog-status");

  if (network.state !== "online") {
    status.textContent = "El catálogo no está disponible sin conexión al servidor.";
    return;
  }
  if (!state.catalogQuery) {
    status.textContent = "Busca por nombre entre las canciones públicas de usuarios en línea.";
    return;
  }
  if (state.catalogQuery.length < 2) {
    status.textContent = "Escribe al menos dos caracteres para buscar.";
    return;
  }
  if (state.catalogLoading) {
    status.textContent = "Buscando canciones…";
    return;
  }
  if (!state.catalogResults.length) {
    status.textContent = `No encontramos “${state.catalogQuery}”. El dueño debe importar la canción en Sonora y mantenerla compartida y en línea.`;
    return;
  }

  status.textContent = state.catalogTotal > state.catalogResults.length
    ? `Mostrando ${state.catalogResults.length} de ${state.catalogTotal} resultados.`
    : `${state.catalogTotal} ${state.catalogTotal === 1 ? "canción pública" : "canciones públicas"}.`;

  for (const track of state.catalogResults) {
    const row = document.createElement("article");
    row.className = "catalog-result";
    const details = document.createElement("div");
    details.className = "track-details";
    const name = document.createElement("span");
    name.className = "track-name";
    name.textContent = track.name;
    name.title = track.name;
    const metadata = document.createElement("span");
    metadata.className = "track-meta";
    const peer = state.peers.find((item) => item.peerId === track.peerId);
    metadata.textContent = `${formatBytes(track.size)} · ${peer?.status === "connected" ? "Conectado" : "En línea"}`;
    details.append(name, metadata);

    const transferKey = `${track.peerId}:${track.trackId}`;
    const receiving = state.downloads.has(transferKey);
    const connecting = state.pendingCatalogTracks.has(track.peerId) || peer?.status === "connecting";
    const listen = createButton(
      receiving ? "Recibiendo…" : connecting ? "Conectando…" : peer?.status === "connected" ? "Recibir y escuchar" : "Escuchar",
      "button button-secondary catalog-connect",
      `Recibir y escuchar ${track.name}`,
      () => receiveCatalogTrack(track),
    );
    listen.disabled = network.state !== "online" || !track.trackId || receiving || connecting;
    row.append(details, listen);
    results.append(row);
  }
}

function searchPublicCatalog(query) {
  clearTimeout(state.catalogSearchTimer);
  state.catalogSearchTimer = null;
  state.catalogQuery = query.trim();
  state.catalogResults = [];
  state.catalogTotal = 0;
  state.catalogLoading = false;
  if (state.catalogQuery.length < 2) {
    renderCatalog();
    if (state.catalogQuery) showToast("Escribe al menos dos caracteres para buscar.");
    return;
  }
  if (network.state !== "online") {
    renderCatalog();
    return;
  }
  state.catalogLoading = true;
  renderCatalog();
  try {
    state.catalogRequestId = network.searchCatalog(state.catalogQuery);
  } catch (error) {
    state.catalogLoading = false;
    renderCatalog();
    showToast(error.message);
  }
}

async function connectToPeer(peerId) {
  try {
    await network.connect(peerId);
    showToast(`Invitación enviada a ${peerId}. El usuario debe aceptarla.`);
  } catch (error) {
    showToast(error.message);
  }
}

async function receiveCatalogTrack(track) {
  if (!track.trackId || !track.peerId) {
    showToast("No se pudo identificar esta pista. Actualiza la búsqueda e inténtalo de nuevo.");
    return;
  }
  const peer = state.peers.find((item) => item.peerId === track.peerId);
  const requestedTrack = { id: track.trackId, name: track.name, size: track.size };
  if (peer?.status === "connected") {
    await requestTrack(track.peerId, requestedTrack, { autoPlay: true });
    return;
  }
  if (state.pendingCatalogTracks.has(track.peerId)) return;
  state.pendingCatalogTracks.set(track.peerId, requestedTrack);
  renderCatalog();
  if (peer?.status === "connecting") {
    showToast(`Esperando conexión para recibir “${track.name}”…`);
    return;
  }
  if (peer) network.closePeer(track.peerId);
  try {
    await network.connect(track.peerId, track.trackId);
    showToast(`Conectando para recibir “${track.name}”…`);
  } catch (error) {
    state.pendingCatalogTracks.delete(track.peerId);
    renderCatalog();
    showToast(error.message);
  }
}

function renderPeers() {
  const list = $("#peer-list");
  list.replaceChildren();
  state.peers.forEach(({ peerId, status }) => {
    const row = document.createElement("div");
    row.className = "peer-card";
    const label = document.createElement("div");
    label.className = "peer-details";
    const name = document.createElement("strong");
    name.className = "peer-name";
    name.textContent = peerId;
    const stateLabel = document.createElement("span");
    stateLabel.className = "peer-detail";
    stateLabel.textContent = status === "connected" ? "Conectado" : "Conectando";
    label.append(name, stateLabel);
    const close = createButton("Desconectar", "text-button", `Desconectar ${peerId}`, () => {
      network.closePeer(peerId);
    });
    row.append(label, close);
    list.append(row);
  });
  renderRemoteLibraries();
  renderCatalog();
  renderPopularTracks();
  updateConnectionsEmptyState();
}

function renderIncoming() {
  const list = $("#incoming-list");
  list.replaceChildren();
  for (const peerId of state.incoming) {
    const request = document.createElement("div");
    request.className = "incoming-card";
    const message = document.createElement("p");
    message.className = "incoming-detail";
    message.textContent = `${peerId} quiere conectarse. Acepta solo si reconoces este código.`;
    const actions = document.createElement("div");
    actions.className = "incoming-actions";
    const accept = createButton("Aceptar", "button button-primary", `Aceptar conexión de ${peerId}`, async () => {
      try {
        await network.accept(peerId);
      } catch (error) {
        showToast(error.message);
      }
    });
    const reject = createButton("Rechazar", "button button-secondary", `Rechazar conexión de ${peerId}`, () => network.reject(peerId));
    actions.append(accept, reject);
    request.append(message, actions);
    list.append(request);
  }
  updateConnectionsEmptyState();
}

function renderRemoteLibraries() {
  const root = $("#remote-library");
  root.replaceChildren();
  for (const peer of state.peers.filter((item) => item.status === "connected")) {
    const tracks = state.remoteLibraries.get(peer.peerId) ?? [];
    const group = document.createElement("section");
    group.className = "remote-group";
    const heading = document.createElement("h3");
    heading.className = "remote-heading";
    heading.textContent = `Pistas de ${peer.peerId}`;
    group.append(heading);
    if (!tracks.length) {
      const empty = document.createElement("p");
      empty.className = "field-help";
      empty.textContent = "Este dispositivo aún no ha elegido pistas para compartir.";
      group.append(empty);
    }
    for (const track of tracks) {
      const row = document.createElement("div");
      row.className = "remote-track";
      const info = document.createElement("div");
      info.className = "track-details";
      const name = document.createElement("span");
      name.className = "track-name";
      name.textContent = track.name;
      name.title = track.name;
      const meta = document.createElement("span");
      meta.className = "track-meta";
      meta.textContent = formatBytes(track.size);
      info.append(name, meta);

      const download = createButton("Recibir", "button button-secondary receive-button", `Recibir ${track.name} de ${peer.peerId}`, () => requestTrack(peer.peerId, track));
      const key = `${peer.peerId}:${track.id}`;
      if (state.downloads.has(key)) {
        download.textContent = "Recibiendo…";
        download.disabled = true;
      }
      row.append(info, download);
      group.append(row);
    }
    root.append(group);
  }
  updateConnectionsEmptyState();
}

function updateConnectionsEmptyState() {
  const hasActivity = state.peers.length > 0 || state.incoming.size > 0;
  $("#empty-connections").hidden = hasActivity;
}

async function requestTrack(peerId, track, { autoPlay = false } = {}) {
  if (track.size > MAX_FILE_BYTES) {
    showToast("Este archivo supera el límite de recepción de 500 MB.");
    return;
  }
  if ([...state.downloads.keys()].some((key) => key.startsWith(`${peerId}:`))) {
    showToast("Recibe una pista a la vez de cada dispositivo.");
    return;
  }
  const key = `${peerId}:${track.id}`;
  if (state.downloads.has(key)) return;
  state.downloads.set(key, { track, chunks: [], received: 0, autoPlay });
  if (!network.send(peerId, { type: "get-file", trackId: track.id })) {
    state.downloads.delete(key);
    renderCatalog();
    showToast("El dispositivo ya no está conectado.");
    return;
  }
  renderRemoteLibraries();
  renderCatalog();
}

async function handlePeerData(peerId, data) {
  if (data instanceof ArrayBuffer) {
    receiveChunk(peerId, data);
    return;
  }
  let message;
  try {
    message = JSON.parse(data);
  } catch {
    return;
  }
  if (message.type === "library") {
    const tracks = Array.isArray(message.tracks)
      ? message.tracks.filter((track) =>
        typeof track?.id === "string" &&
        typeof track?.name === "string" &&
        track.name.length <= 240 &&
        Number.isSafeInteger(track.size) &&
        track.size >= 0 &&
        track.size <= MAX_FILE_BYTES,
      ).slice(0, 500)
      : [];
    state.remoteLibraries.set(peerId, tracks);
    renderRemoteLibraries();
    return;
  }
  if (message.type === "get-file") {
    const track = state.tracks.find((item) => item.id === message.trackId && item.shared);
    if (!track) {
      network.send(peerId, { type: "file-error", trackId: message.trackId, message: "La pista ya no está disponible." });
      return;
    }
    if (state.outgoing.has(peerId)) {
      network.send(peerId, { type: "file-error", trackId: track.id, message: "Ya hay otra transferencia en curso." });
      return;
    }
    state.outgoing.add(peerId);
    try {
      await network.sendFile(peerId, track, () => state.tracks.some((item) => item.id === track.id && item.shared));
    } catch (error) {
      network.send(peerId, { type: "file-error", trackId: track.id, message: error.message });
      showToast(`No se pudo enviar ${track.name}: ${error.message}`);
    } finally {
      state.outgoing.delete(peerId);
    }
    return;
  }
  if (message.type === "file-start") {
    const key = `${peerId}:${message.trackId}`;
    const download = state.downloads.get(key);
    if (!download || message.size !== download.track.size || message.size > MAX_FILE_BYTES) {
      network.send(peerId, { type: "file-cancel", trackId: message.trackId });
      state.downloads.delete(key);
      renderRemoteLibraries();
      renderCatalog();
      return;
    }
    download.started = true;
    download.mime = typeof message.mime === "string" ? message.mime : download.track.type;
    download.name = download.track.name;
    return;
  }
  if (message.type === "file-complete") {
    await finishDownload(peerId, message.trackId);
    return;
  }
  if (message.type === "file-cancel" || message.type === "file-error") {
    const key = `${peerId}:${message.trackId}`;
    state.downloads.delete(key);
    renderRemoteLibraries();
    renderCatalog();
    if (message.type === "file-error") showToast(message.message || "El otro dispositivo no pudo enviar el archivo.");
  }
}

function receiveChunk(peerId, chunk) {
  const download = [...state.downloads.entries()].find(([key, value]) => key.startsWith(`${peerId}:`) && value.started);
  if (!download) return;
  const [key, record] = download;
  record.received += chunk.byteLength;
  if (record.received > record.track.size) {
    state.downloads.delete(key);
    showToast("La transferencia no coincide con el tamaño anunciado.");
    renderRemoteLibraries();
    renderCatalog();
    return;
  }
  record.chunks.push(chunk);
}

async function finishDownload(peerId, trackId) {
  const key = `${peerId}:${trackId}`;
  const record = state.downloads.get(key);
  if (!record || record.received !== record.track.size) {
    state.downloads.delete(key);
    showToast("La transferencia terminó incompleta; no se guardó el archivo.");
    renderRemoteLibraries();
    renderCatalog();
    return;
  }
  try {
    const blob = new Blob(record.chunks, { type: record.mime || record.track.type || "application/octet-stream" });
    const file = new File([blob], record.name || record.track.name, { type: blob.type, lastModified: Date.now() });
    const saved = createTrack(file);
    saved.originTrackId = record.track.id;
    await saveTrack(saved);
    state.tracks.push(saved);
    state.downloads.delete(key);
    renderTracks();
    renderRemoteLibraries();
    renderCatalog();
    showToast(`“${saved.name}” se guardó en tu biblioteca local.`);
    if (record.autoPlay) {
      await playTrack(saved, {
        failureMessage: `“${saved.name}” ya está guardada, pero no se pudo reproducir automáticamente. Toca Reproducir; si sigue sin sonar, el navegador quizá no admita este formato.`,
      });
    }
  } catch (error) {
    state.downloads.delete(key);
    renderRemoteLibraries();
    renderCatalog();
    showToast(`No se pudo guardar la transferencia: ${error.message}`);
  }
}

function syncLibraries() {
  const tracks = state.tracks
    .filter((track) => track.shared)
    .map(({ id, name, size, type }) => ({ id, name, size, type }));
  for (const peer of state.peers) {
    if (peer.status === "connected") network.send(peer.peerId, { type: "library", tracks });
  }
}

function renderNetworkState(status) {
  const isOnline = status === "online";
  const isConnecting = status === "connecting";
  const labelText = isOnline ? "Catálogo disponible" : isConnecting ? "Conectando…" : "Sin conexión al catálogo";
  for (const selector of ["#network-dot", "#sidebar-network-dot"]) {
    const dot = $(selector);
    dot.classList.toggle("status-dot-live", isOnline);
    dot.classList.toggle("status-dot-muted", !isOnline && !isConnecting);
    dot.classList.toggle("status-dot-warning", isConnecting);
  }
  $("#network-label").textContent = labelText;
  $("#sidebar-network-label").textContent = isOnline ? "Catálogo disponible" : isConnecting ? "Conectando al catálogo" : "Sin catálogo";
  $(".network-status").setAttribute("aria-label", labelText);
  $("#connect-button").disabled = status !== "online";
  $("#copy-code").disabled = !$("#my-peer-code").textContent.match(/^[A-F0-9]{12}$/);
  renderCatalog();
  renderPopularTracks();
}

function setCurrentTrack(track) {
  if (state.currentUrl) URL.revokeObjectURL(state.currentUrl);
  state.currentTrack = track;
  state.currentPlaybackCounted = false;
  state.currentUrl = URL.createObjectURL(track.file);
  audio.src = state.currentUrl;
  audio.load();
  $("#playing-title").textContent = track.name;
  $("#playing-subtitle").textContent = "Archivo local · solo en este dispositivo";
  $("#duration").textContent = "0:00";
  $("#current-time").textContent = "0:00";
  $("#seek-bar").value = "0";
  $("#play-toggle").disabled = false;
  $("#seek-bar").disabled = false;
}

function countCurrentPlayback() {
  if (!state.currentTrack || state.currentPlaybackCounted) return;
  const trackId = state.currentTrack.shared
    ? state.currentTrack.id
    : state.currentTrack.originTrackId;
  if (trackId && network.recordPlay(trackId)) state.currentPlaybackCounted = true;
}

async function playTrack(track, { failureMessage } = {}) {
  if (state.currentTrack?.id !== track.id) setCurrentTrack(track);
  try {
    await audio.play();
    countCurrentPlayback();
    $("#play-toggle").textContent = "Ⅱ";
    $("#play-toggle").setAttribute("aria-label", "Pausar");
    $("#play-toggle").title = "Pausar";
    if (state.audioContext?.state === "suspended") await state.audioContext.resume();
    return true;
  } catch (error) {
    showToast(failureMessage || `No se pudo reproducir este archivo: ${error.message}`);
    return false;
  }
}

function stopPlayback() {
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  if (state.currentUrl) URL.revokeObjectURL(state.currentUrl);
  state.currentUrl = null;
  state.currentTrack = null;
  state.currentPlaybackCounted = false;
  $("#playing-title").textContent = "Nada en reproducción";
  $("#playing-subtitle").textContent = "Importa una canción para escucharla";
  $("#play-toggle").textContent = "▶";
  $("#play-toggle").setAttribute("aria-label", "Reproducir");
  $("#play-toggle").disabled = true;
  $("#seek-bar").disabled = true;
  $("#record-disc").classList.remove("is-playing");
  $(".playing-mark").classList.remove("is-playing");
  drawVisualizer();
}

function currentTrackIndex() {
  return state.tracks.findIndex((track) => track.id === state.currentTrack?.id);
}

async function stepTrack(offset) {
  if (!state.tracks.length) return;
  const index = currentTrackIndex();
  const next = index < 0 ? 0 : (index + offset + state.tracks.length) % state.tracks.length;
  await playTrack(state.tracks[next]);
}

function startVisualizer() {
  if (!state.audioContext) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    state.audioContext = new AudioContextClass();
    const source = state.audioContext.createMediaElementSource(audio);
    state.analyser = state.audioContext.createAnalyser();
    state.analyser.fftSize = 128;
    source.connect(state.analyser);
    state.analyser.connect(state.audioContext.destination);
  }
  if (state.audioContext.state === "suspended") state.audioContext.resume();
  drawVisualizer();
}

function drawVisualizer() {
  cancelAnimationFrame(state.visualizerFrame);
  const canvas = $("#audio-visualizer");
  if (!canvas) return;
  const context = canvas.getContext("2d");
  const bounds = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(bounds.width * ratio));
  canvas.height = Math.max(1, Math.round(bounds.height * ratio));
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, bounds.width, bounds.height);
  const bars = 48;
  const gap = 3;
  const width = Math.max(2, (bounds.width - gap * (bars - 1)) / bars);
  const samples = new Uint8Array(state.analyser?.frequencyBinCount ?? bars);
  if (state.analyser && !audio.paused) state.analyser.getByteFrequencyData(samples);
  for (let index = 0; index < bars; index += 1) {
    const sample = state.analyser && !audio.paused ? samples[Math.floor(index * samples.length / bars)] / 255 : 0.035;
    const height = Math.max(2, sample * bounds.height * 0.86);
    context.fillStyle = state.analyser && !audio.paused ? "#b8336a" : "#e5b7ca";
    context.fillRect(index * (width + gap), (bounds.height - height) / 2, width, height);
  }
  if (state.analyser && !audio.paused) state.visualizerFrame = requestAnimationFrame(drawVisualizer);
}

async function importFiles(files) {
  let imported = false;
  for (const file of files) {
    if (!file.type.startsWith("audio/") && !/\.(mp3|m4a|aac|wav|ogg|flac|opus|aiff)$/i.test(file.name)) {
      showToast(`“${file.name}” no parece ser un archivo de audio.`);
      continue;
    }
    const duplicate = state.tracks.some((track) =>
      track.name === file.name && track.size === file.size && track.lastModified === file.lastModified,
    );
    if (duplicate) continue;
    try {
      const track = createTrack(file, state.autoShareImports);
      await saveTrack(track);
      state.tracks.push(track);
      imported = true;
    } catch (error) {
      showToast(`No se pudo importar “${file.name}”: ${error.message}`);
    }
  }
  renderTracks();
  if (imported) {
    syncLibraries();
    syncCatalog();
  }
}

function setupEvents() {
  const autoShareControl = $("#auto-share-imports");
  autoShareControl.checked = state.autoShareImports;
  autoShareControl.addEventListener("change", () => {
    const previousValue = state.autoShareImports;
    try {
      localStorage.setItem("sonora-auto-share-imports", String(autoShareControl.checked));
      state.autoShareImports = autoShareControl.checked;
      showToast(state.autoShareImports
        ? "Las próximas importaciones se compartirán automáticamente."
        : "La publicación automática quedó desactivada.");
    } catch (error) {
      autoShareControl.checked = previousValue;
      showToast(`No se pudo guardar esta preferencia: ${error.message}`);
    }
  });
  $("#audio-picker").addEventListener("change", async (event) => {
    await importFiles([...event.target.files]);
    event.target.value = "";
  });
  $("#connect-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const code = $("#peer-code").value.trim().toUpperCase();
    await connectToPeer(code);
  });
  $("#catalog-form").addEventListener("submit", (event) => {
    event.preventDefault();
    searchPublicCatalog($("#catalog-query").value);
  });
  $("#catalog-query").addEventListener("input", (event) => {
    clearTimeout(state.catalogSearchTimer);
    const query = event.target.value.trim();
    if (query.length < 2) {
      state.catalogQuery = query;
      state.catalogResults = [];
      state.catalogTotal = 0;
      state.catalogLoading = false;
      renderCatalog();
      return;
    }
    state.catalogSearchTimer = setTimeout(() => searchPublicCatalog(query), 250);
  });
  $("#copy-code").addEventListener("click", async () => {
    const code = $("#my-peer-code").textContent;
    try {
      await navigator.clipboard.writeText(code);
      showToast("Código copiado.");
    } catch {
      showToast(`Selecciona y copia tu código: ${code}`);
    }
  });
  $("#clear-library").addEventListener("click", async () => {
    if (!window.confirm("¿Quitar todas las canciones de esta biblioteca local?")) return;
    try {
      await clearTracks();
      state.tracks = [];
      stopPlayback();
      renderTracks();
      syncLibraries();
      syncCatalog();
    } catch (error) {
      showToast(`No se pudo vaciar la biblioteca: ${error.message}`);
    }
  });
  $("#play-toggle").addEventListener("click", async () => {
    if (!state.currentTrack) {
      if (state.tracks[0]) await playTrack(state.tracks[0]);
      return;
    }
    if (audio.paused) await playTrack(state.currentTrack);
    else audio.pause();
  });
  $("#previous-track").addEventListener("click", () => stepTrack(-1));
  $("#next-track").addEventListener("click", () => stepTrack(1));
  $("#volume").addEventListener("input", (event) => { audio.volume = Number(event.target.value); });
  $("#seek-bar").addEventListener("input", (event) => {
    if (Number.isFinite(audio.duration)) audio.currentTime = (Number(event.target.value) / 1000) * audio.duration;
  });
  audio.addEventListener("play", startVisualizer);
  audio.addEventListener("pause", () => {
    $("#play-toggle").textContent = "▶";
    $("#play-toggle").setAttribute("aria-label", "Reproducir");
    $("#play-toggle").title = "Reproducir";
    $("#record-disc").classList.remove("is-playing");
    $(".playing-mark").classList.remove("is-playing");
    drawVisualizer();
  });
  audio.addEventListener("play", () => {
    $("#record-disc").classList.add("is-playing");
    $(".playing-mark").classList.add("is-playing");
  });
  audio.addEventListener("ended", () => {
    state.currentPlaybackCounted = false;
    stepTrack(1);
  });
  audio.addEventListener("timeupdate", () => {
    $("#current-time").textContent = formatTime(audio.currentTime);
    $("#seek-bar").value = Number.isFinite(audio.duration) && audio.duration
      ? String(Math.round((audio.currentTime / audio.duration) * 1000))
      : "0";
  });
  audio.addEventListener("loadedmetadata", () => { $("#duration").textContent = formatTime(audio.duration); });
  audio.addEventListener("error", () => {
    if (state.currentTrack) showToast("El navegador no pudo leer este formato de audio.");
  });

  network.addEventListener("state", (event) => {
    renderNetworkState(event.detail.state);
    renderCatalog();
  });
  network.addEventListener("identity", (event) => {
    $("#my-peer-code").textContent = event.detail.peerId;
    renderNetworkState(network.state);
    syncCatalog();
    loadPopularTracks();
    if (state.catalogQuery.length >= 2) searchPublicCatalog(state.catalogQuery);
    if (!audio.paused) countCurrentPlayback();
  });
  network.addEventListener("error", (event) => {
    const { peerId, message } = event.detail;
    if (peerId && state.pendingCatalogTracks.has(peerId)) network.closePeer(peerId);
    showToast(message);
  });
  network.addEventListener("catalog-results", (event) => {
    const result = event.detail;
    if (result.requestId !== state.catalogRequestId || result.query !== state.catalogQuery) return;
    state.catalogLoading = false;
    state.catalogResults = Array.isArray(result.results) ? result.results : [];
    state.catalogTotal = Number.isSafeInteger(result.total) ? result.total : state.catalogResults.length;
    renderCatalog();
  });
  network.addEventListener("catalog-changed", () => {
    if (state.catalogQuery.length >= 2) searchPublicCatalog(state.catalogQuery);
  });
  network.addEventListener("popular-results", (event) => {
    const result = event.detail;
    if (result.requestId !== state.popularRequestId) return;
    state.popularLoading = false;
    state.popularTracks = Array.isArray(result.results)
      ? result.results.filter((track) =>
        typeof track?.trackId === "string" &&
        typeof track.name === "string" &&
        Number.isSafeInteger(track.plays) &&
        track.plays > 0
      ).slice(0, 10)
      : [];
    renderPopularTracks();
  });
  network.addEventListener("popular-changed", loadPopularTracks);
  network.addEventListener("incoming", (event) => {
    if (event.detail.removed) {
      state.incoming.delete(event.detail.peerId);
    } else {
      const requestedTrack = state.tracks.find(
        (track) => track.id === event.detail.trackId && track.shared,
      );
      if (requestedTrack) {
        network.accept(event.detail.peerId).catch((error) => showToast(error.message));
        return;
      }
      state.incoming.add(event.detail.peerId);
    }
    renderIncoming();
  });
  network.addEventListener("peers", (event) => {
    state.peers = event.detail.peers;
    renderPeers();
  });
  network.addEventListener("ready", (event) => {
    syncLibraries();
    const requestedTrack = state.pendingCatalogTracks.get(event.detail.peerId);
    if (requestedTrack) {
      state.pendingCatalogTracks.delete(event.detail.peerId);
      renderCatalog();
      requestTrack(event.detail.peerId, requestedTrack, { autoPlay: true });
    }
  });
  network.addEventListener("data", (event) => handlePeerData(event.detail.peerId, event.detail.data));
  network.addEventListener("closed", (event) => {
    const { peerId } = event.detail;
    state.remoteLibraries.delete(peerId);
    state.pendingCatalogTracks.delete(peerId);
    for (const key of state.downloads.keys()) {
      if (key.startsWith(`${peerId}:`)) state.downloads.delete(key);
    }
    renderRemoteLibraries();
    renderCatalog();
  });

  document.querySelectorAll(".view-switch[data-view]").forEach((button) => {
    button.addEventListener("click", () => setView(button.dataset.view));
  });
  window.addEventListener("resize", drawVisualizer);
}

const viewCopy = {
  library: ["Tu biblioteca", "Tu música, guardada en este dispositivo."],
  catalog: ["Explorar", "Busca y escucha canciones compartidas directamente desde los resultados."],
  sharing: ["Compartir", "Tú decides qué canciones aparecen en el catálogo."],
  connections: ["Conexiones", "Recibe música directamente desde otros dispositivos."],
};

function setView(viewName) {
  if (!viewCopy[viewName]) return;
  document.querySelectorAll("[data-app-view]").forEach((view) => {
    view.hidden = view.dataset.appView !== viewName;
  });
  document.querySelectorAll(".view-switch[data-view]").forEach((button) => {
    const active = button.dataset.view === viewName && button.closest(".sidebar-nav");
    button.classList.toggle("active", Boolean(active));
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  $("#screen-title").textContent = viewCopy[viewName][0];
  $("#screen-summary").textContent = viewCopy[viewName][1];
  $("#import-button").hidden = viewName === "catalog" || viewName === "connections";
  if (viewName === "catalog") $("#catalog-query").focus({ preventScroll: true });
}

async function initialize() {
  try {
    state.autoShareImports = localStorage.getItem("sonora-auto-share-imports") === "true";
  } catch (error) {
    showToast(`No se pudo leer la preferencia de publicación automática: ${error.message}`);
  }
  setupEvents();
  audio.volume = Number($("#volume").value);
  try {
    state.tracks = await listTracks();
    renderTracks();
  } catch (error) {
    showToast(`No se pudo abrir la biblioteca local: ${error.message}`);
  }
  network.start();
  drawVisualizer();
}

initialize();
