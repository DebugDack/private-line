// server.js
// This server ONLY relays WebRTC handshake data (SDP offers/answers, ICE candidates)
// so two browsers can find each other. It never sees chat messages, files, or the
// encryption key (the key lives after "#" in the URL, which browsers never send to
// any server). Nothing here is written to disk and nothing is logged.

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

// Chat links look like /c/<room> — serve the same page, the client-side
// JS reads the room id from the path and the key from the URL fragment.
app.get("/c/:room", (req, res) => {
  res.sendFile(__dirname + "/public/index.html");
});

// room id -> array of socket ids currently in that room (max 2: creator + guest)
const rooms = new Map();

function randomRoomId() {
  return crypto.randomBytes(5).toString("base64url"); // short, URL-safe
}

// Endpoint the "Create chat" button calls to get a fresh room id.
app.get("/new-room", (req, res) => {
  const id = randomRoomId();
  rooms.set(id, []);
  res.json({ room: id });
});

io.on("connection", (socket) => {
  let joinedRoom = null;

  socket.on("join", (room) => {
    const members = rooms.get(room);

    if (members === undefined) {
      socket.emit("room-error", "This chat link doesn't exist or has expired.");
      return;
    }
    if (members.length >= 2) {
      socket.emit("room-error", "This chat already has two people in it.");
      return;
    }

    members.push(socket.id);
    joinedRoom = room;
    socket.join(room);

    // Tell the other person (if any) that someone joined, so they can start
    // the WebRTC offer/answer handshake.
    socket.to(room).emit("peer-joined");
    socket.emit("joined", { isFirst: members.length === 1 });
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
    if (joinedRoom) {
      socket.to(joinedRoom).emit("peer-left");
      const members = rooms.get(joinedRoom);
      if (members) {
        rooms.set(
          joinedRoom,
          members.filter((id) => id !== socket.id)
        );
        // If nobody's left, forget the room ever existed.
        if (rooms.get(joinedRoom).length === 0) {
          rooms.delete(joinedRoom);
        }
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Signaling server running on http://localhost:${PORT}`);
});
