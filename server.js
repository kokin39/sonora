import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const port = Number(process.env.PORT || 8787);
const peers = new Map();
const catalog = new Map();
const sharedTracks = new Map();
const popularTracks = new Map();
const MAX_FILE_BYTES = 500 * 1024 * 1024;
const MAX_CATALOG_TRACKS = 500;
const MAX_SEARCH_RESULTS = 100;
const MAX_POPULAR_TRACKS = 5000;
const MAX_TRACK_PLAY_EVENTS = 10000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const PLAY_DEBOUNCE_MS = 30 * 1000;
const TRACK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const mimeTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
]);

function send(socket, value) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
}

function sendError(socket, message, details = {}) {
  send(socket, { type: "error", message, ...details });
}

function notifyCatalogChanged() {
  for (const socket of peers.values()) send(socket, { type: "catalog-changed" });
}

function notifyPopularChanged() {
  for (const socket of peers.values()) send(socket, { type: "popular-changed" });
}

function normalizeSearchText(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function sanitizeCatalogTracks(tracks) {
  if (!Array.isArray(tracks) || tracks.length > MAX_CATALOG_TRACKS) return null;
  const sanitized = [];
  for (const track of tracks) {
    const id = track?.id ?? null;
    if (
      (id !== null && (typeof id !== "string" || !TRACK_ID_PATTERN.test(id))) ||
      typeof track?.name !== "string" ||
      !track.name.trim() ||
      track.name.length > 240 ||
      !Number.isSafeInteger(track.size) ||
      track.size < 0 ||
      track.size > MAX_FILE_BYTES
    ) return null;
    sanitized.push({ id, name: track.name, size: track.size });
  }
  return sanitized;
}

function replaceSharedTracks(peerId, previousTracks, tracks) {
  for (const track of previousTracks) {
    if (track.id && sharedTracks.get(track.id)?.peerId === peerId) {
      sharedTracks.delete(track.id);
    }
  }
  for (const track of tracks) {
    if (!track.id) continue;
    sharedTracks.set(track.id, { peerId, name: track.name, size: track.size });
    const popular = popularTracks.get(track.id);
    if (popular) {
      popular.name = track.name;
      popular.size = track.size;
    }
  }
}

function recordPlay(trackId, now) {
  const published = sharedTracks.get(trackId);
  if (!published) return false;
  let track = popularTracks.get(trackId);
  if (!track) {
    if (popularTracks.size >= MAX_POPULAR_TRACKS) return false;
    track = { name: published.name, size: published.size, plays: [] };
    popularTracks.set(trackId, track);
  }

  const cutoff = now - WEEK_MS;
  track.plays = track.plays.filter((playedAt) => playedAt >= cutoff);
  if (track.plays.length >= MAX_TRACK_PLAY_EVENTS) track.plays.shift();
  track.plays.push(now);
  return true;
}

function getPopularTracks(now) {
  const cutoff = now - WEEK_MS;
  const results = [];
  for (const [trackId, track] of popularTracks) {
    track.plays = track.plays.filter((playedAt) => playedAt >= cutoff);
    if (!track.plays.length) {
      if (!sharedTracks.has(trackId)) popularTracks.delete(trackId);
      continue;
    }
    const published = sharedTracks.get(trackId);
    results.push({
      trackId,
      name: published?.name ?? track.name,
      size: published?.size ?? track.size,
      plays: track.plays.length,
      peerId: published?.peerId ?? null,
    });
  }
  return results
    .sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
    .slice(0, 10);
}

async function serveFile(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end("Method not allowed");
    return;
  }
  try {
    const url = new URL(request.url || "/", "http://localhost");
    let relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (!relativePath || relativePath.endsWith("/")) relativePath += "index.html";
    const resolved = path.resolve(dist, relativePath);
    if (!resolved.startsWith(`${dist}${path.sep}`) && resolved !== path.join(dist, "index.html")) {
      response.writeHead(400).end("Invalid path");
      return;
    }

    let filePath = resolved;
    try {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) filePath = path.join(dist, "index.html");
    } catch {
      filePath = path.join(dist, "index.html");
    }

    const body = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": mimeTypes.get(path.extname(filePath)) || "application/octet-stream",
      "Content-Length": body.byteLength,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": path.basename(filePath) === "index.html" ? "no-cache" : "public, max-age=3600",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch (error) {
    response.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    response.end(`No se pudo servir la aplicación. Ejecuta npm run build. ${error.message}`);
  }
}

const server = createServer((request, response) => {
  void serveFile(request, response);
});
const webSocketServer = new WebSocketServer({ server, path: "/ws", maxPayload: 1024 * 1024 });

webSocketServer.on("connection", (socket) => {
  const peerId = randomBytes(6).toString("hex").toUpperCase();
  peers.set(peerId, socket);
  send(socket, { type: "welcome", peerId });

  const removePeer = () => {
    if (peers.get(peerId) !== socket) return;
    peers.delete(peerId);
    const tracks = catalog.get(peerId) ?? [];
    if (catalog.delete(peerId)) {
      replaceSharedTracks(peerId, tracks, []);
      notifyCatalogChanged();
      notifyPopularChanged();
    }
  };

  let windowStarted = Date.now();
  let messageCount = 0;
  const lastPlayByTrack = new Map();
  socket.on("message", (raw) => {
    const now = Date.now();
    if (now - windowStarted > 10_000) {
      windowStarted = now;
      messageCount = 0;
    }
    messageCount += 1;
    if (messageCount > 100) {
      sendError(socket, "Se recibieron demasiados mensajes de señalización.");
      socket.close(1008, "Rate limit exceeded");
      return;
    }

    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      sendError(socket, "El mensaje de señalización no es válido.");
      return;
    }
    if (message.type === "catalog-update") {
      const tracks = sanitizeCatalogTracks(message.tracks);
      if (!tracks) {
        sendError(socket, "La lista pública de canciones no es válida.");
        return;
      }
      const previous = catalog.get(peerId) ?? [];
      if (JSON.stringify(previous) !== JSON.stringify(tracks)) {
        replaceSharedTracks(peerId, previous, tracks);
        if (tracks.length) catalog.set(peerId, tracks);
        else catalog.delete(peerId);
        notifyCatalogChanged();
        notifyPopularChanged();
      }
      return;
    }
    if (message.type === "catalog-search") {
      if (
        !Number.isSafeInteger(message.requestId) ||
        typeof message.query !== "string" ||
        message.query.trim().length < 2 ||
        message.query.length > 80
      ) {
        sendError(socket, "Escribe al menos dos caracteres para buscar.");
        return;
      }
      const query = message.query.trim();
      const normalizedQuery = normalizeSearchText(query);
      const matches = [];
      for (const [ownerId, tracks] of catalog) {
        if (ownerId === peerId || peers.get(ownerId)?.readyState !== WebSocket.OPEN) continue;
        for (const track of tracks) {
          if (normalizeSearchText(track.name).includes(normalizedQuery)) {
            matches.push({ peerId: ownerId, trackId: track.id, name: track.name, size: track.size });
          }
        }
      }
      matches.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      send(socket, {
        type: "catalog-results",
        requestId: message.requestId,
        query,
        total: matches.length,
        results: matches.slice(0, MAX_SEARCH_RESULTS),
      });
      return;
    }
    if (message.type === "play-event") {
      if (typeof message.trackId !== "string" || !TRACK_ID_PATTERN.test(message.trackId)) return;
      const now = Date.now();
      const lastPlay = lastPlayByTrack.get(message.trackId) ?? 0;
      if (now - lastPlay < PLAY_DEBOUNCE_MS) return;
      if (recordPlay(message.trackId, now)) {
        lastPlayByTrack.set(message.trackId, now);
        if (lastPlayByTrack.size > MAX_CATALOG_TRACKS) {
          lastPlayByTrack.delete(lastPlayByTrack.keys().next().value);
        }
        notifyPopularChanged();
      }
      return;
    }
    if (message.type === "popular-request") {
      if (!Number.isSafeInteger(message.requestId)) {
        sendError(socket, "La solicitud del ranking no es válida.");
        return;
      }
      send(socket, {
        type: "popular-results",
        requestId: message.requestId,
        results: getPopularTracks(Date.now()),
      });
      return;
    }
    if (message.type !== "signal" || !/^[A-F0-9]{12}$/.test(message.target || "")) {
      sendError(socket, "La señal o el código de destino no son válidos.");
      return;
    }
    const { signal } = message;
    if (
      !signal ||
      !["offer", "answer"].includes(signal.kind) ||
      !signal.description ||
      !["offer", "answer"].includes(signal.description.type) ||
      typeof signal.description.sdp !== "string" ||
      signal.description.sdp.length > 900_000
    ) {
      sendError(socket, "La descripción de conexión no es válida.");
      return;
    }
    if (
      signal.trackId != null &&
      (
        typeof signal.trackId !== "string" ||
        !TRACK_ID_PATTERN.test(signal.trackId) ||
        !catalog.get(message.target)?.some((track) => track.id === signal.trackId)
      )
    ) {
      sendError(socket, "La pista solicitada ya no está publicada.", { target: message.target });
      return;
    }

    const destination = peers.get(message.target);
    if (!destination || destination.readyState !== WebSocket.OPEN) {
      sendError(socket, "No se encontró ese dispositivo. Comprueba el código y que siga conectado.", {
        target: message.target,
      });
      return;
    }
    send(destination, { type: "signal", from: peerId, signal });
  });

  socket.on("close", removePeer);
  socket.on("error", removePeer);
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Sonora HTTP y señalización WebSocket escuchando en el puerto ${port}.`);
  console.log("El catálogo público temporal guarda solo nombres/tamaños en memoria; los archivos no pasan por este servidor.");
});

function stop() {
  for (const socket of peers.values()) socket.close();
  webSocketServer.close();
  server.close(() => process.exit(0));
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
