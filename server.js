// server.js
// This server ONLY relays WebRTC handshake data (SDP offers/answers, ICE candidates)
// so two browsers can find each other. It never sees chat messages, files, or the
// encryption key (the key lives after "#" in the URL, which browsers never send to
// any server). Nothing here is written to disk and nothing is logged.
//
// Rooms tolerate brief disconnects (switching apps, phone screen lock, a flaky
// network blip) without ending the chat: a side that drops gets a grace window
// to reconnect to the SAME room before the other person is told they left.
// Nothing about message content is held here either way — this is connection
// bookkeeping only (which socket belongs to which slot), never chat content.

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// no-cache (not no-store) means browsers still keep a local copy but must
// check back with the server on every load before using it — so a phone or
// PC that already has the page open never shows a stale version after a
// deploy, without needing a hard-refresh or re-downloading everything.
app.use(express.static("public", {
  setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
}));

// Chat links look like /c/<room> — serve the same page, the client-side
// JS reads the room id from the path and the key from the URL fragment.
app.get("/c/:room", (req, res) => {
  res.sendFile(__dirname + "/public/index.html");
});

const GRACE_MS = 60 * 60 * 1000; // how long a dropped side has to come back before the other is told they left (1 hour)

// room id -> { creator: socketId|null, guest: socketId|null, timers: { creator, guest } }
const rooms = new Map();

function randomRoomId() {
  return crypto.randomBytes(5).toString("base64url"); // short, URL-safe
}

// Endpoint the "Create chat" button calls to get a fresh room id.
app.get("/new-room", (req, res) => {
  const id = randomRoomId();
  rooms.set(id, { creator: null, guest: null, timers: { creator: null, guest: null } });
  res.json({ room: id });
});

// Tells the "Your chats" list, for each room, whether the creator and/or
// guest currently have a live connection — just presence (a socket id that's
// actually connected right now), nothing about messages or identity.
app.get("/rooms-status", (req, res) => {
  const ids = String(req.query.rooms || "").split(",").map((s) => s.trim()).filter(Boolean);
  const result = {};
  for (const id of ids) {
    const r = rooms.get(id);
    result[id] = {
      creator: !!(r && r.creator && io.sockets.sockets.get(r.creator)),
      guest: !!(r && r.guest && io.sockets.sockets.get(r.guest)),
    };
  }
  res.json(result);
});

io.on("connection", (socket) => {
  let joinedRoom = null;
  let myRole = null; // "creator" | "guest"

  socket.on("join", ({ room, isCreator }) => {
    const r = rooms.get(room);
    if (!r) {
      socket.emit("room-error", "This chat link doesn't exist or has expired.");
      return;
    }

    const role = isCreator ? "creator" : "guest";
    const otherRole = isCreator ? "guest" : "creator";

    // That slot is taken by someone currently connected (not just reconnecting
    // into their own slot) — this is a real conflict, e.g. the link opened in
    // a third place.
    if (r[role] && r[role] !== socket.id && io.sockets.sockets.get(r[role])) {
      socket.emit(
        "room-error",
        "You're already connected to this chat somewhere else (another tab, or it's still open elsewhere). Close that one, or wait a bit and try again."
      );
      return;
    }

    const isReconnect = r.timers[role] !== null;
    if (r.timers[role]) {
      clearTimeout(r.timers[role]);
      r.timers[role] = null;
    }

    r[role] = socket.id;
    joinedRoom = room;
    myRole = role;
    socket.join(room);

    const otherIsPresent = !!r[otherRole] && !!io.sockets.sockets.get(r[otherRole]);
    if (otherIsPresent) {
      // Tell both sides to (re)do the WebRTC handshake — covers both a fresh
      // join and a reconnect, where the old peer connection is dead.
      socket.to(room).emit("peer-joined", { isReconnect });
      socket.emit("peer-joined", { isReconnect: true });
    }
  });

  // Pure relay: pass WebRTC signaling data straight through, untouched, unread.
  socket.on("signal", ({ room, data }) => {
    socket.to(room).emit("signal", data);
  });

  socket.on("end-chat", (room) => {
    socket.to(room).emit("chat-ended");
    rooms.delete(room);
  });

  socket.on("disconnect", () => {
    if (!joinedRoom || !myRole) return;
    const r = rooms.get(joinedRoom);
    if (!r) return;

    // Don't tell the other side yet — give this slot a grace window to
    // reconnect (phone locked, app switched, brief network drop). The room
    // itself is NEVER deleted here, however long both sides stay away — the
    // same link has to keep working to rejoin whenever either of them comes
    // back, no matter how much time passed. A room is only ever removed by
    // an explicit "end-chat" (or by the process restarting, which wipes
    // everything in memory regardless).
    r.timers[myRole] = setTimeout(() => {
      const current = rooms.get(joinedRoom);
      if (!current) return;
      current[myRole] = null;
      current.timers[myRole] = null;
      const otherRole = myRole === "creator" ? "guest" : "creator";
      if (current[otherRole]) {
        io.to(current[otherRole]).emit("peer-left");
      }
    }, GRACE_MS);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Signaling server running on http://localhost:${PORT}`);
});
