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
const MAX_FILE_BYTES = 500 * 1024 * 1024;
const MAX_CATALOG_TRACKS = 500;
const MAX_SEARCH_RESULTS = 100;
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

function sendError(socket, message) {
  send(socket, { type: "error", message });
}

function notifyCatalogChanged() {
  for (const socket of peers.values()) send(socket, { type: "catalog-changed" });
}

function normalizeSearchText(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function sanitizeCatalogTracks(tracks) {
  if (!Array.isArray(tracks) || tracks.length > MAX_CATALOG_TRACKS) return null;
  const sanitized = [];
  for (const track of tracks) {
    if (
      typeof track?.name !== "string" ||
      !track.name.trim() ||
      track.name.length > 240 ||
      !Number.isSafeInteger(track.size) ||
      track.size < 0 ||
      track.size > MAX_FILE_BYTES
    ) return null;
    sanitized.push({ name: track.name, size: track.size });
  }
  return sanitized;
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
    if (catalog.delete(peerId)) notifyCatalogChanged();
  };

  let windowStarted = Date.now();
  let messageCount = 0;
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
        if (tracks.length) catalog.set(peerId, tracks);
        else catalog.delete(peerId);
        notifyCatalogChanged();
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
            matches.push({ peerId: ownerId, name: track.name, size: track.size });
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

    const destination = peers.get(message.target);
    if (!destination || destination.readyState !== WebSocket.OPEN) {
      sendError(socket, "No se encontró ese dispositivo. Comprueba el código y que siga conectado.");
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
