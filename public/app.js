// app.js
// Runs entirely in the browser. The encryption key never leaves this file's
// memory except inside the URL fragment (after #), which browsers never send
// to any server. The signaling server only ever sees WebRTC handshake junk,
// never your key, messages, or files.

const CHUNK_SIZE = 12000;
const OWNER_NAME = "JimmySmåSure";

let sodiumReady = sodium.ready;
let socket, peerConnection, dataChannel;
let key = null;
let room = null;
let isCreator = false;
let incomingFile = null;
let lastMineRow = null; // the most recent "me" bubble row, for stamping Seen

const setupEl = document.getElementById("setup");
const chatEl = document.getElementById("chatScreen");
const linkPanel = document.getElementById("linkPanel");
const linkCode = document.getElementById("linkCode");
const qrCanvas = document.getElementById("qrCanvas");
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const messagesEl = document.getElementById("messages");
const textInput = document.getElementById("textInput");
const fileInput = document.getElementById("fileInput");

document.getElementById("createBtn").addEventListener("click", createChat);
document.getElementById("copyBtn").addEventListener("click", copyLink);
document.getElementById("continueBtn").addEventListener("click", () => {
  setupEl.style.display = "none";
  chatEl.style.display = "flex";
});
document.getElementById("attachBtn").addEventListener("click", () => fileInput.click());
document.getElementById("sendBtn").addEventListener("click", sendText);
document.getElementById("endBtn").addEventListener("click", endChat);
document.getElementById("markReadBtn").addEventListener("click", markAsRead);
textInput.addEventListener("keydown", (e) => { if (e.key === "Enter") sendText(); });
fileInput.addEventListener("change", sendFile);

let currentLink = "";

function setStatus(dotClass, text) {
  statusDot.className = `dot ${dotClass}`;
  statusText.textContent = text;
}

// ---------- Setup: creating or joining a room ----------

async function createChat() {
  await sodiumReady;
  key = sodium.randombytes_buf(32);
  const res = await fetch("/new-room");
  const { room: newRoom } = await res.json();
  const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING);
  currentLink = `${location.origin}/c/${newRoom}#${keyB64}`;

  linkCode.textContent = currentLink;
  linkPanel.style.display = "block";

  // Draw QR code (works offline too since qrcode.js just draws to canvas)
  qrCanvas.width = 180;
  qrCanvas.height = 180;
  const qr = new QRCode(document.createElement("div"), { text: currentLink, width: 180, height: 180 });
  // qrcodejs draws into a div; re-render directly to our canvas via its img/table fallback
  document.getElementById("qrWrap").innerHTML = "";
  new QRCode(document.getElementById("qrWrap"), { text: currentLink, width: 180, height: 180, colorDark: "#1b1e24", colorLight: "#ffffff" });

  isCreator = true;
  room = newRoom;
  startSignaling();
}

function copyLink() {
  navigator.clipboard.writeText(currentLink).then(() => {
    const btn = document.getElementById("copyBtn");
    const original = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = original; }, 1500);
  });
}

async function joinFromUrl() {
  const path = location.pathname;
  const match = path.match(/^\/c\/([A-Za-z0-9_-]+)$/);
  if (!match) return;
  const hash = location.hash.slice(1);
  if (!hash) {
    alert("This link is missing its encryption key. It won't work.");
    return;
  }
  await sodiumReady;
  key = sodium.from_base64(hash, sodium.base64_variants.URLSAFE_NO_PADDING);
  room = match[1];
  isCreator = false;
  setupEl.style.display = "none";
  chatEl.style.display = "flex";
  startSignaling();
}

// ---------- Signaling + WebRTC ----------

function startSignaling() {
  socket = io();

  socket.on("connect", () => socket.emit("join", { room, isCreator }));

  socket.on("room-error", (msg) => {
    setStatus("ended", msg);
    alert(msg);
  });

  socket.on("joined", () => {});

  socket.on("peer-joined", async ({ isReconnect } = {}) => {
    // A reconnect means our old peer connection is dead weight — drop it and
    // build a fresh one rather than trying to reuse a broken RTCPeerConnection.
    if (isReconnect && peerConnection) {
      peerConnection.close();
      peerConnection = null;
      dataChannel = null;
      setStatus("connecting", "Reconnecting…");
    }
    await setupPeerConnection();
    if (isCreator) {
      if (document.querySelector(".waiting-row span:last-child")) {
        document.querySelector(".waiting-row span:last-child").textContent = "Other side connected.";
      }
      dataChannel = peerConnection.createDataChannel("chat");
      wireDataChannel();
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);
      socket.emit("signal", { room, data: { type: "offer", sdp: offer } });
    }
  });

  socket.on("signal", async (data) => {
    if (!peerConnection) await setupPeerConnection();
    if (data.type === "offer") {
      await peerConnection.setRemoteDescription(data.sdp);
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      socket.emit("signal", { room, data: { type: "answer", sdp: answer } });
    } else if (data.type === "answer") {
      await peerConnection.setRemoteDescription(data.sdp);
    } else if (data.type === "candidate") {
      try { await peerConnection.addIceCandidate(data.candidate); } catch (e) {}
    }
  });

  socket.on("peer-left", () => {
    setStatus("ended", "Other person left");
    addSystemMessage("The other person left. This line is now closed.");
    cleanup();
  });

  socket.on("chat-ended", () => {
    setStatus("ended", "Line closed");
    addSystemMessage("Line closed.");
    cleanup();
  });

  // Coming back from the background (switched apps, phone locked, tab
  // unfocused) — if the live connection didn't survive it, actively try to
  // pick the chat back up instead of waiting for the grace window to decide.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (chatEl.style.display !== "flex") return; // not in a chat right now
    const broken = !dataChannel || dataChannel.readyState !== "open";
    if (!broken) return;
    if (socket.connected) {
      socket.emit("join", { room, isCreator });
    } else {
      socket.connect();
    }
  });
}

async function setupPeerConnection() {
  peerConnection = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });

  peerConnection.onicecandidate = (e) => {
    if (e.candidate) {
      socket.emit("signal", { room, data: { type: "candidate", candidate: e.candidate } });
    }
  };

  peerConnection.ondatachannel = (e) => {
    dataChannel = e.channel;
    wireDataChannel();
  };

  peerConnection.onconnectionstatechange = () => {
    if (peerConnection.connectionState === "connected") {
      setStatus("connected", "Connected · end-to-end encrypted");
    } else if (["disconnected", "failed", "closed"].includes(peerConnection.connectionState)) {
      setStatus("ended", "Disconnected");
    }
  };
}

function wireDataChannel() {
  dataChannel.onopen = () => setStatus("connected", "Connected · end-to-end encrypted");
  dataChannel.onmessage = async (e) => {
    const envelope = JSON.parse(e.data);
    const plaintext = await decrypt(envelope);
    const msg = JSON.parse(plaintext);
    handleIncoming(msg);
  };
}

// ---------- Encryption ----------

async function encrypt(plaintextStr) {
  await sodiumReady;
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const cipher = sodium.crypto_secretbox_easy(plaintextStr, nonce, key);
  return JSON.stringify({
    n: sodium.to_base64(nonce, sodium.base64_variants.ORIGINAL),
    c: sodium.to_base64(cipher, sodium.base64_variants.ORIGINAL),
  });
}

async function decrypt(envelope) {
  await sodiumReady;
  const nonce = sodium.from_base64(envelope.n, sodium.base64_variants.ORIGINAL);
  const cipher = sodium.from_base64(envelope.c, sodium.base64_variants.ORIGINAL);
  const plain = sodium.crypto_secretbox_open_easy(cipher, nonce, key);
  return sodium.to_string(plain);
}

async function sendEncrypted(obj) {
  if (!dataChannel || dataChannel.readyState !== "open") {
    alert("Not connected yet.");
    return;
  }
  const envelope = await encrypt(JSON.stringify(obj));
  dataChannel.send(envelope);
}

// ---------- Sending ----------

async function sendText() {
  const text = textInput.value.trim();
  if (!text) return;
  await sendEncrypted({ type: "text", text, name: isCreator ? OWNER_NAME : null });
  addBubble(text, "me");
  textInput.value = "";
}

// Manual only — nothing is sent just because a message was displayed.
// The other side only ever learns you've read something when you choose
// to tell them; there's no "delivered"/"unread" signal shown either way.
async function markAsRead() {
  await sendEncrypted({ type: "read" });
}

async function sendFile() {
  const file = fileInput.files[0];
  if (!file) return;
  const buf = new Uint8Array(await file.arrayBuffer());
  const totalChunks = Math.ceil(buf.length / CHUNK_SIZE);

  await sendEncrypted({ type: "file-meta", name: file.name, mime: file.type, size: file.size, totalChunks });

  for (let i = 0; i < totalChunks; i++) {
    const slice = buf.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    const b64 = btoa(String.fromCharCode(...slice));
    await sendEncrypted({ type: "file-chunk", index: i, data: b64 });
  }

  const blobUrl = URL.createObjectURL(file);
  addMediaBubble(blobUrl, file.type, "me");
  fileInput.value = "";
}

function endChat() {
  if (room) socket.emit("end-chat", room);
  addSystemMessage("You closed the line.");
  cleanup();
}

function cleanup() {
  if (dataChannel) dataChannel.close();
  if (peerConnection) peerConnection.close();
  if (socket) socket.disconnect();
}

// ---------- Receiving ----------

function handleIncoming(msg) {
  if (msg.type === "text") {
    addBubble(msg.text, "them", msg.name);
  } else if (msg.type === "read") {
    if (lastMineRow) {
      const seen = document.createElement("div");
      seen.className = "timestamp";
      seen.textContent = "Seen";
      lastMineRow.appendChild(seen);
    }
  } else if (msg.type === "file-meta") {
    incomingFile = { name: msg.name, mime: msg.mime, size: msg.size, chunks: new Array(msg.totalChunks) };
  } else if (msg.type === "file-chunk") {
    if (!incomingFile) return;
    const binary = atob(msg.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    incomingFile.chunks[msg.index] = bytes;
    if (incomingFile.chunks.every((c) => c !== undefined)) {
      const blob = new Blob(incomingFile.chunks, { type: incomingFile.mime });
      const url = URL.createObjectURL(blob);
      addMediaBubble(url, incomingFile.mime, "them");
      incomingFile = null;
    }
  }
}

// ---------- UI helpers ----------

function timeNow() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function addBubble(text, who, senderName) {
  const row = document.createElement("div");
  row.className = `row ${who}`;
  const displayName = who === "me" ? (isCreator ? OWNER_NAME : null) : senderName;
  if (displayName) {
    const name = document.createElement("div");
    name.className = "sender-name";
    name.textContent = displayName;
    row.appendChild(name);
  }
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  const ts = document.createElement("div");
  ts.className = "timestamp";
  ts.textContent = timeNow();
  row.appendChild(bubble);
  row.appendChild(ts);
  messagesEl.appendChild(row);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  if (who === "me") lastMineRow = row;
}

function addMediaBubble(url, mime, who) {
  const row = document.createElement("div");
  row.className = `row ${who}`;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (mime.startsWith("image/")) {
    bubble.innerHTML = `<img src="${url}" />`;
  } else if (mime.startsWith("video/")) {
    bubble.innerHTML = `<video src="${url}" controls></video>`;
  } else {
    bubble.innerHTML = `<a href="${url}" download style="color:inherit;">Download file</a>`;
  }
  const ts = document.createElement("div");
  ts.className = "timestamp";
  ts.textContent = timeNow();
  row.appendChild(bubble);
  row.appendChild(ts);
  messagesEl.appendChild(row);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addSystemMessage(text) {
  const row = document.createElement("div");
  row.className = "system-row";
  row.textContent = text;
  messagesEl.appendChild(row);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// ---------- Boot ----------
joinFromUrl();
