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

  const published = requester.next((message) => message.type === "catalog-changed");
  owner.send({ type: "catalog-update", tracks: [{ name: "Árbol.wav", size: 123 }] });
  await published;

  const search = requester.next((message) => message.type === "catalog-results" && message.requestId === 1);
  requester.send({ type: "catalog-search", requestId: 1, query: "arbol" });
  const result = await search;
  assert.equal(result.total, 1);
  assert.deepEqual(result.results, [{ peerId: ownerId, name: "Árbol.wav", size: 123 }]);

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
