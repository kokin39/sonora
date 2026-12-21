import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createTcpServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import WebSocket from "ws";

const root = fileURLToPath(new URL("../", import.meta.url));

async function availablePort() {
  const server = createTcpServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startServer() {
  const port = await availablePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 5000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("escuchando en el puerto")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (code !== null) {
        clearTimeout(timer);
        reject(new Error(`Server exited with ${code}: ${output}`));
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}/ws`,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([exited, delay(2000)]);
    },
  };
}

function connect(url) {
  const socket = new WebSocket(url);
  const messages = [];
  const waiters = [];

  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    const index = waiters.findIndex(({ predicate }) => predicate(message));
    if (index === -1) {
      messages.push(message);
      return;
    }
    const [{ resolve, timer }] = waiters.splice(index, 1);
    clearTimeout(timer);
    resolve(message);
  });

  return {
    socket,
    open: once(socket, "open"),
    next(predicate, timeout = 3000) {
      const index = messages.findIndex(predicate);
      if (index !== -1) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index !== -1) waiters.splice(index, 1);
            reject(new Error("Timed out waiting for a WebSocket message."));
          }, timeout),
        };
        waiters.push(waiter);
      });
    },
    send(message) {
      socket.send(JSON.stringify(message));
    },
  };
}

test("public catalog is searchable while users are online and removes unshared tracks", async (t) => {
  const server = await startServer();
  const owner = connect(server.url);
  const requester = connect(server.url);
  t.after(async () => {
    owner.socket.close();
    requester.socket.close();
    await server.stop();
  });

  await Promise.all([owner.open, requester.open]);
  const [ownerWelcome, requesterWelcome] = await Promise.all([
    owner.next((message) => message.type === "welcome"),
    requester.next((message) => message.type === "welcome"),
  ]);
  const ownerId = ownerWelcome.peerId;
  const trackId = "9ac3a2f0-825e-4e56-a74f-092eeec00101";

  const published = requester.next((message) => message.type === "catalog-changed");
  owner.send({ type: "catalog-update", tracks: [{ id: trackId, name: "Árbol.wav", size: 123 }] });
  await published;

  const search = requester.next((message) => message.type === "catalog-results" && message.requestId === 1);
  requester.send({ type: "catalog-search", requestId: 1, query: "arbol" });
  const result = await search;
  assert.equal(result.total, 1);
  assert.deepEqual(result.results, [{ peerId: ownerId, trackId, name: "Árbol.wav", size: 123 }]);

  const ownSearch = owner.next((message) => message.type === "catalog-results" && message.requestId === 2);
  owner.send({ type: "catalog-search", requestId: 2, query: "arbol" });
  assert.equal((await ownSearch).total, 0);

  const unpublished = requester.next((message) => message.type === "catalog-changed");
  owner.send({ type: "catalog-update", tracks: [] });
  await unpublished;

  const emptySearch = requester.next((message) => message.type === "catalog-results" && message.requestId === 3);
  requester.send({ type: "catalog-search", requestId: 3, query: "arbol" });
  assert.equal((await emptySearch).total, 0);

  const republished = requester.next((message) => message.type === "catalog-changed");
  owner.send({ type: "catalog-update", tracks: [{ name: "Árbol.wav", size: 123 }] });
  await republished;
  const removed = requester.next((message) => message.type === "catalog-changed");
  owner.socket.close();
  await removed;

  const afterDisconnect = requester.next((message) => message.type === "catalog-results" && message.requestId === 4);
  requester.send({ type: "catalog-search", requestId: 4, query: "arbol" });
  assert.equal((await afterDisconnect).total, 0);

  assert.equal(requesterWelcome.peerId.length, 12);
});

test("weekly ranking counts only plays of published tracks and keeps history after unsharing", async (t) => {
  const server = await startServer();
  const owner = connect(server.url);
  const listener = connect(server.url);
  t.after(async () => {
    owner.socket.close();
    listener.socket.close();
    await server.stop();
  });

  await Promise.all([owner.open, listener.open]);
  const [ownerWelcome] = await Promise.all([
    owner.next((message) => message.type === "welcome"),
    listener.next((message) => message.type === "welcome"),
  ]);
  const trackId = "9ac3a2f0-825e-4e56-a74f-092eeec00102";
  const publication = listener.next((message) => message.type === "popular-changed");
  owner.send({
    type: "catalog-update",
    tracks: [{ id: trackId, name: "Audio.opus", size: 2048 }],
  });
  await publication;

  const firstPlay = listener.next((message) => message.type === "popular-changed");
  owner.send({ type: "play-event", trackId });
  await firstPlay;
  const secondPlay = owner.next((message) => message.type === "popular-changed");
  listener.send({ type: "play-event", trackId });
  await secondPlay;

  const ranking = listener.next((message) => message.type === "popular-results" && message.requestId === 1);
  listener.send({ type: "popular-request", requestId: 1 });
  assert.deepEqual((await ranking).results, [{
    trackId,
    name: "Audio.opus",
    size: 2048,
    plays: 2,
    peerId: ownerWelcome.peerId,
  }]);

  await listener.next((message) => message.type === "popular-changed");
  const unpublished = listener.next((message) => message.type === "popular-changed");
  owner.send({ type: "catalog-update", tracks: [] });
  await unpublished;
  const afterUnshare = listener.next((message) => message.type === "popular-results" && message.requestId === 2);
  listener.send({ type: "popular-request", requestId: 2 });
  assert.deepEqual((await afterUnshare).results, [{
    trackId,
    name: "Audio.opus",
    size: 2048,
    plays: 2,
    peerId: null,
  }]);
});

test("weekly ranking returns at most ten tracks ordered by play count", async (t) => {
  const server = await startServer();
  const owner = connect(server.url);
  const firstListener = connect(server.url);
  const secondListener = connect(server.url);
  t.after(async () => {
    owner.socket.close();
    firstListener.socket.close();
    secondListener.socket.close();
    await server.stop();
  });

  await Promise.all([owner.open, firstListener.open, secondListener.open]);
  await Promise.all([
    owner.next((message) => message.type === "welcome"),
    firstListener.next((message) => message.type === "welcome"),
    secondListener.next((message) => message.type === "welcome"),
  ]);
  const tracks = Array.from({ length: 12 }, (_, index) => ({
    id: `9ac3a2f0-825e-4e56-a74f-${String(index + 300).padStart(12, "0")}`,
    name: `Ranking ${String(index + 1).padStart(2, "0")}.wav`,
    size: 1024,
  }));
  const publication = owner.next((message) => message.type === "popular-changed");
  owner.send({ type: "catalog-update", tracks });
  await publication;

  for (const track of tracks) firstListener.send({ type: "play-event", trackId: track.id });
  for (const track of tracks.slice(0, 2)) secondListener.send({ type: "play-event", trackId: track.id });
  for (let index = 0; index < 14; index += 1) {
    await owner.next((message) => message.type === "popular-changed");
  }

  const ranking = firstListener.next((message) => message.type === "popular-results" && message.requestId === 1);
  firstListener.send({ type: "popular-request", requestId: 1 });
  const { results } = await ranking;
  assert.equal(results.length, 10);
  assert.deepEqual(results.slice(0, 2).map((track) => track.plays), [2, 2]);
  assert.ok(results.slice(2).every((track) => track.plays === 1));
  assert.deepEqual(results.slice(2).map((track) => track.name), [
    "Ranking 03.wav",
    "Ranking 04.wav",
    "Ranking 05.wav",
    "Ranking 06.wav",
    "Ranking 07.wav",
    "Ranking 08.wav",
    "Ranking 09.wav",
    "Ranking 10.wav",
  ]);
});

test("track-specific connection offers are routed only for a currently shared track", async (t) => {
  const server = await startServer();
  const owner = connect(server.url);
  const requester = connect(server.url);
  t.after(async () => {
    owner.socket.close();
    requester.socket.close();
    await server.stop();
  });

  await Promise.all([owner.open, requester.open]);
  const [ownerWelcome] = await Promise.all([
    owner.next((message) => message.type === "welcome"),
    requester.next((message) => message.type === "welcome"),
  ]);
  const trackId = "9ac3a2f0-825e-4e56-a74f-092eeec00201";
  const published = owner.next((message) => message.type === "catalog-changed");
  owner.send({ type: "catalog-update", tracks: [{ id: trackId, name: "Pública.wav", size: 1024 }] });
  await published;

  const forwarded = owner.next((message) => message.type === "signal");
  requester.send({
    type: "signal",
    target: ownerWelcome.peerId,
    signal: { kind: "offer", trackId, description: { type: "offer", sdp: "v=0\r\n" } },
  });
  assert.equal((await forwarded).signal.trackId, trackId);

  const rejected = requester.next((message) => message.type === "error");
  requester.send({
    type: "signal",
    target: ownerWelcome.peerId,
    signal: {
      kind: "offer",
      trackId: "9ac3a2f0-825e-4e56-a74f-092eeec00202",
      description: { type: "offer", sdp: "v=0\r\n" },
    },
  });
  assert.match((await rejected).message, /ya no está publicada/);

  const manualOffer = owner.next(
    (message) => message.type === "signal" && message.signal.kind === "offer",
  );
  requester.send({
    type: "signal",
    target: ownerWelcome.peerId,
    signal: { kind: "offer", description: { type: "offer", sdp: "v=0\r\n" } },
  });
  assert.equal("trackId" in (await manualOffer).signal, false);
});
