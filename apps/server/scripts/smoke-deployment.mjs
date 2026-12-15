import { WebSocket } from "ws";

const url = process.env.YSYNC_WS_URL ?? "wss://ysync-server.vercel.app/api/ws";
const origin = process.env.YSYNC_ORIGIN ?? "https://ysync-web.vercel.app";
const docId = `smoke-${Date.now()}`;

function open() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { origin });

    const timer = setTimeout(
      () => reject(new Error("WebSocket open timed out")),
      20000,
    );
    socket.once("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", reject);
    socket.once("unexpected-response", (_req, res) =>
      reject(new Error(`WebSocket HTTP ${res.statusCode}`)),
    );
  });
}

function next(socket, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${type}`)),
      20000,
    );

    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString());

      if (message.type !== type) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(message);
    };
    socket.on("message", onMessage);
  });
}

function send(socket, message) {
  socket.send(JSON.stringify(message));
}

const sockets = [];

try {
  const alice = await open();
  sockets.push(alice);

  const aliceSync = next(alice, "sync");
  send(alice, { type: "join", docId, replicaId: "alice", sinceSeq: 0 });

  console.log("alice", await aliceSync);

  const bob = await open();
  sockets.push(bob);

  const bobSync = next(bob, "sync");
  send(bob, { type: "join", docId, replicaId: "bob", sinceSeq: 0 });

  console.log("bob", await bobSync);

  const ack = next(alice, "ack");

  const broadcast = next(bob, "broadcast-op");
  send(alice, {
    type: "op",
    docId,
    ops: [
      {
        type: "insert",
        id: { counter: 1, replicaId: "alice" },
        originId: null,
        value: "h",
      },
    ],
  });

  console.log("ack", await ack);

  console.log("broadcast", await broadcast);

  const presence = next(bob, "presence-update");
  send(alice, { type: "presence", docId, cursor: 1, name: "Alice" });

  console.log("presence", await presence);

  const charlie = await open();
  sockets.push(charlie);

  const replay = next(charlie, "sync");
  send(charlie, { type: "join", docId, replicaId: "charlie", sinceSeq: 0 });

  const catchUp = await replay;

  if (catchUp.seq !== 1 || catchUp.ops.length !== 1)
    throw new Error("Stored operation did not replay");

  console.log("replay", catchUp);

  console.log("smoke passed");
} finally {
  for (const socket of sockets) socket.close();
}
