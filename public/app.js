// app.js
// Runs entirely in the browser. The encryption key never leaves this file's
// memory except inside the URL fragment (after #), which browsers never send
// to any server. The signaling server only ever sees WebRTC handshake junk,
// never your key, messages, or files.
//
// "Your chats" list: there is still no server-side storage of any kind. The
// list of chats you see below is saved only in THIS browser's localStorage —
// it's a private address book that lives on this one device/browser, and it
// never moves to another device on its own. "Export chats"/"Import chats"
// moves it between YOUR OWN devices by turning it into a text code you copy
// over yourself — still nothing stored on any server. A chat's name, and the
// name you go by in it, never leave your device except as the display name
// sent to the other person once you actually join. Your own name (set once,
// remembered for every chat you create after) rides inside the link itself,
// after the "#" — same as the key, it never reaches the server either.
//
// The 1–50g picker: the GUEST sets this (next to their name) before joining,
// and it IS sent to the person who created the chat, once connected — that's
// the one thing in this whole app that deliberately crosses over. The
// creator only ever sees a readout of it, never a control to set their own.
//
// Read receipts are one-directional by design: a GUEST'S view of what the
// creator sent is reported back automatically (the creator can always see
// "Seen" once it happens) — but only the CREATOR gets a "Mark read" button,
// so the creator alone controls whether the guest ever learns the creator
// has read something.

const CHUNK_SIZE = 12000;
const DEFAULT_OWNER_NAME = "JimmySmåSure";
const CHATS_KEY = "privateLineChats";
const OWNER_NAME_KEY = "privateLineOwnerName";
const DEFAULT_AMOUNT = 25;
const MAX_QR_CHARS = 1500; // past this, jsQR/QRCode get too dense to scan reliably on a phone camera

let sodiumReady = sodium.ready;
let socket, peerConnection, dataChannel;
let key = null;
let room = null;
let isCreator = false;
let myDisplayName = "";
let incomingFile = null;
let lastMineRow = null; // the most recent "me" bubble row, for stamping Seen
let pendingReadAck = false; // guest only: a read receipt is owed once the tab is visible again
let pendingRoom = null;
let pendingKeyB64 = null;
let expandedLinks = new Set(); // room ids whose "resend the link" box is currently open
let myAmount = DEFAULT_AMOUNT; // only meaningful when joining as a guest — this is what gets sent
let busy = false; // guards against a double-tap starting two overlapping setups
let visibilityHandler = null; // only one of these should ever be listening at a time

const setupEl = document.getElementById("setup");
const setupTitle = document.getElementById("setupTitle");
const setupSub = document.getElementById("setupSub");
const chatListWrap = document.getElementById("chatListWrap");
const chatListEl = document.getElementById("chatList");
const createBtn = document.getElementById("createBtn");
const exportBtn = document.getElementById("exportBtn");
const importBtn = document.getElementById("importBtn");
const chatEl = document.getElementById("chatScreen");
const ownerNameRow = document.getElementById("ownerNameRow");
const joinPanel = document.getElementById("joinPanel");
const joinNameInput = document.getElementById("joinNameInput");
const joinBtn = document.getElementById("joinBtn");
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const messagesEl = document.getElementById("messages");
const textInput = document.getElementById("textInput");
const fileInput = document.getElementById("fileInput");
const amountBar = document.getElementById("amountBar");
const amountValue = document.getElementById("amountValue");
const joinAmountSlider = document.getElementById("joinAmountSlider");
const joinAmountValue = document.getElementById("joinAmountValue");
const homeBtn = document.getElementById("homeBtn");
const markReadBtn = document.getElementById("markReadBtn");
const ownerNameInput = document.getElementById("ownerNameInput");
const exportModal = document.getElementById("exportModal");
const exportQrWrap = document.getElementById("exportQrWrap");
const exportCode = document.getElementById("exportCode");
const exportTooSmallNote = document.getElementById("exportTooSmallNote");
const importModal = document.getElementById("importModal");
const importCodeInput = document.getElementById("importCodeInput");
const scanBtn = document.getElementById("scanBtn");
const scanWrap = document.getElementById("scanWrap");
const scanVideo = document.getElementById("scanVideo");
const scanStatus = document.getElementById("scanStatus");

createBtn.addEventListener("click", createChat);
exportBtn.addEventListener("click", exportChats);
importBtn.addEventListener("click", importChats);
document.getElementById("exportCloseBtn").addEventListener("click", closeExportModal);
document.getElementById("exportCopyBtn").addEventListener("click", () => {
  navigator.clipboard.writeText(exportCode.value).then(() => {
    const btn = document.getElementById("exportCopyBtn");
    const original = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = original; }, 1500);
  });
});
document.getElementById("importCloseBtn").addEventListener("click", closeImportModal);
document.getElementById("importSubmitBtn").addEventListener("click", () => runImport(importCodeInput.value));
scanBtn.addEventListener("click", startScan);
ownerNameInput.addEventListener("input", () => {
  try { localStorage.setItem(OWNER_NAME_KEY, ownerNameInput.value.trim()); } catch {}
});
exportModal.addEventListener("click", (e) => { if (e.target === exportModal) closeExportModal(); });
importModal.addEventListener("click", (e) => { if (e.target === importModal) closeImportModal(); });
joinBtn.addEventListener("click", joinChat);
document.getElementById("attachBtn").addEventListener("click", () => fileInput.click());
document.getElementById("sendBtn").addEventListener("click", sendText);
document.getElementById("endBtn").addEventListener("click", endChat);
markReadBtn.addEventListener("click", markAsRead);
textInput.addEventListener("keydown", (e) => { if (e.key === "Enter") sendText(); });
fileInput.addEventListener("change", sendFile);
joinAmountSlider.addEventListener("input", () => {
  joinAmountValue.textContent = `${joinAmountSlider.value} g`;
});
homeBtn.addEventListener("click", goHome);

let scanStream = null;
let scanRAF = null;

// The inviter's name is optional, plain text, and never secret — but it still
// rides inside the URL fragment (after #), never the query string, so it
// never reaches the server (same promise as the encryption key).
function encodeName(name) {
  const trimmed = (name || "").trim();
  if (!trimmed) return "";
  return btoa(unescape(encodeURIComponent(trimmed)));
}
function decodeName(b64) {
  try { return decodeURIComponent(escape(atob(b64))); } catch { return ""; }
}

function buildLink(roomId, keyB64, name) {
  const nameB64 = encodeName(name);
  return `${location.origin}/c/${roomId}#${keyB64}${nameB64 ? "~" + nameB64 : ""}`;
}

function setStatus(dotClass, text) {
  statusDot.className = `dot ${dotClass}`;
  statusText.textContent = text;
}

// ---------- Local "your lines" list (localStorage only — never sent anywhere) ----------

function loadChats() {
  try { return JSON.parse(localStorage.getItem(CHATS_KEY) || "[]"); }
  catch { return []; }
}

function saveChatsList(list) {
  try { localStorage.setItem(CHATS_KEY, JSON.stringify(list)); } catch {}
}

function getChat(roomId) {
  return loadChats().find((c) => c.room === roomId);
}

// Default chat names: "Chat 1", "Chat 2", ... worked out fresh from whatever
// is currently in the list — no separate persisted counter to go stale or
// drift from reality. Empty list (or every chat already renamed to something
// custom) starts back at "Chat 1"; otherwise it continues one past the
// highest "Chat N" label still present, so deleting one from the middle
// never collides with number reuse, and deleting the lot resets cleanly.
function nextChatName() {
  const list = loadChats();
  let maxN = 0;
  for (const c of list) {
    const m = /^Chat (\d+)$/.exec(c.label || "");
    if (m) maxN = Math.max(maxN, parseInt(m[1], 10));
  }
  return `Chat ${maxN + 1}`;
}

function upsertChat(entry) {
  const list = loadChats();
  const i = list.findIndex((c) => c.room === entry.room);
  if (i >= 0) list[i] = { ...list[i], ...entry };
  else list.unshift({ createdAt: Date.now(), label: "", myName: "", amount: DEFAULT_AMOUNT, ...entry });
  saveChatsList(list);
  renderChatList();
}

function removeChatFromList(roomId) {
  saveChatsList(loadChats().filter((c) => c.room !== roomId));
  renderChatList();
}

// ---------- Export/Import: moving "Your chats" between your own devices ----------
// Still no server storage involved — this just turns your local list into a
// text code you copy to your other device yourself (phone <-> PC). The code
// contains your chats' encryption keys, so treat it like a password: paste it
// only into "Import chats" on a device that's yours.

function exportChats() {
  const list = loadChats();
  if (!list.length) {
    alert("You don't have any chats saved yet.");
    return;
  }
  const code = btoa(unescape(encodeURIComponent(JSON.stringify(list))));
  exportCode.value = code;
  exportQrWrap.innerHTML = "";
  if (code.length <= MAX_QR_CHARS) {
    exportTooSmallNote.style.display = "none";
    exportQrWrap.style.display = "flex";
    new QRCode(exportQrWrap, { text: code, width: 220, height: 220, colorDark: "#1b1e24", colorLight: "#ffffff", correctLevel: QRCode.CorrectLevel.L });
  } else {
    exportQrWrap.style.display = "none";
    exportTooSmallNote.style.display = "block";
  }
  exportModal.classList.add("open");
}

function closeExportModal() {
  exportModal.classList.remove("open");
}

function importChats() {
  importCodeInput.value = "";
  importModal.classList.add("open");
}

function closeImportModal() {
  stopScan();
  importModal.classList.remove("open");
}

function runImport(code) {
  if (!code || !code.trim()) return;
  let imported;
  try {
    imported = JSON.parse(decodeURIComponent(escape(atob(code.trim()))));
  } catch {
    alert("That code looks broken or incomplete.");
    return;
  }
  if (!Array.isArray(imported)) {
    alert("That code looks broken or incomplete.");
    return;
  }
  const current = loadChats();
  const byRoom = new Map(current.map((c) => [c.room, c]));
  let added = 0;
  for (const c of imported) {
    if (c && c.room && !byRoom.has(c.room)) {
      byRoom.set(c.room, c);
      added++;
    }
  }
  saveChatsList(Array.from(byRoom.values()));
  renderChatList();
  closeImportModal();
  alert(added ? `Added ${added} chat${added === 1 ? "" : "s"} to your list.` : "Nothing new to add — you already have all of these.");
}

// ---------- QR camera scanning (import side only — export just draws one) ----------

async function startScan() {
  if (scanStream) return;
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  } catch {
    scanStatus.textContent = "Couldn't access the camera — check your browser's permission, or just paste the code instead.";
    scanWrap.style.display = "block";
    return;
  }
  scanVideo.srcObject = scanStream;
  scanWrap.style.display = "block";
  scanStatus.textContent = "Point the camera at the QR code…";
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  const tick = () => {
    if (!scanStream) return; // stopped
    if (scanVideo.readyState === scanVideo.HAVE_ENOUGH_DATA) {
      canvas.width = scanVideo.videoWidth;
      canvas.height = scanVideo.videoHeight;
      ctx.drawImage(scanVideo, 0, 0, canvas.width, canvas.height);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const result = jsQR(imageData.data, canvas.width, canvas.height);
      if (result && result.data) {
        scanStatus.textContent = "Got it!";
        const code = result.data;
        stopScan();
        runImport(code);
        return;
      }
    }
    scanRAF = requestAnimationFrame(tick);
  };
  scanRAF = requestAnimationFrame(tick);
}

function stopScan() {
  if (scanRAF) cancelAnimationFrame(scanRAF);
  scanRAF = null;
  if (scanStream) {
    scanStream.getTracks().forEach((t) => t.stop());
    scanStream = null;
  }
  scanVideo.srcObject = null;
  scanWrap.style.display = "none";
}

// ---------- "Is the other person currently in this chat?" status dots ----------
// Polls the server every 10s for which rooms currently have a live
// connection on each side — just presence, same thing the role-conflict
// check already uses server-side, nothing about message content.

let statusPollTimer = null;

function startStatusPolling() {
  if (statusPollTimer) return;
  refreshChatStatuses();
  statusPollTimer = setInterval(refreshChatStatuses, 10000);
}

async function refreshChatStatuses() {
  const list = loadChats();
  if (!list.length) return;
  const ids = list.map((c) => c.room).join(",");
  let statuses;
  try {
    const res = await fetch(`/rooms-status?rooms=${encodeURIComponent(ids)}`);
    statuses = await res.json();
  } catch {
    return; // offline or the server's asleep — leave the dots as they are
  }
  for (const c of list) {
    const s = statuses[c.room];
    const otherOnline = s ? (c.isCreator ? s.guest : s.creator) : false;
    const dot = chatListEl.querySelector(`.chat-row[data-room="${CSS.escape(c.room)}"] .led-dot`);
    if (dot) dot.className = `dot led-dot ${otherOnline ? "connected" : "ended"}`;
  }
}

function renderChatList() {
  const list = loadChats();
  chatListWrap.style.display = list.length ? "block" : "none";
  chatListEl.innerHTML = "";
  for (const c of list) {
    const row = document.createElement("div");
    row.className = "chat-row";
    row.dataset.room = c.room;

    const top = document.createElement("div");
    top.className = "chat-row-top";

    const main = document.createElement("div");
    main.className = "chat-row-main";
    const label = document.createElement("div");
    label.className = "chat-row-label";
    label.textContent = c.label || "Untitled chat";
    const meta = document.createElement("div");
    meta.className = "chat-row-meta";
    meta.textContent = new Date(c.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    main.appendChild(label);
    main.appendChild(meta);

    const actions = document.createElement("div");
    actions.className = "chat-row-actions";
    const ledDot = document.createElement("span");
    ledDot.className = "dot led-dot ended"; // red until the status poll says otherwise
    ledDot.title = "Whether the other person is currently in this chat";
    actions.appendChild(ledDot);
    const renameBtn = document.createElement("button");
    renameBtn.textContent = "✎";
    renameBtn.title = "Rename";
    renameBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const newLabel = prompt("Name this chat:", c.label || "");
      if (newLabel !== null) upsertChat({ room: c.room, label: newLabel.trim() });
    });
    const isOpen = expandedLinks.has(c.room);
    const linkBtn = document.createElement("button");
    linkBtn.textContent = isOpen ? "Hide" : "Link";
    linkBtn.title = isOpen ? "Hide the link" : "Show the link again, to resend it";
    linkBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (expandedLinks.has(c.room)) expandedLinks.delete(c.room);
      else expandedLinks.add(c.room);
      renderChatList();
    });
    const delBtn = document.createElement("button");
    delBtn.textContent = "×";
    delBtn.title = "Remove from your list";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (confirm("Remove this from your list? If the chat is still open, this won't end it for the other side.")) {
        removeChatFromList(c.room);
      }
    });
    actions.appendChild(renameBtn);
    actions.appendChild(linkBtn);
    actions.appendChild(delBtn);

    top.appendChild(main);
    top.appendChild(actions);
    row.appendChild(top);

    if (isOpen && c.link) {
      const linkBox = document.createElement("div");
      linkBox.className = "chat-row-linkbox";
      linkBox.addEventListener("click", (e) => e.stopPropagation());

      const qrWrap = document.createElement("div");
      qrWrap.className = "chat-row-linkbox-qr";
      new QRCode(qrWrap, { text: c.link, width: 90, height: 90, colorDark: "#1b1e24", colorLight: "#ffffff" });

      const mainCol = document.createElement("div");
      mainCol.className = "chat-row-linkbox-main";
      const code = document.createElement("code");
      code.className = "mono";
      code.textContent = c.link;
      const copyBtn = document.createElement("button");
      copyBtn.textContent = "Copy link";
      copyBtn.addEventListener("click", () => {
        navigator.clipboard.writeText(c.link).then(() => {
          const original = copyBtn.textContent;
          copyBtn.textContent = "Copied";
          setTimeout(() => { copyBtn.textContent = original; }, 1500);
        });
      });
      mainCol.appendChild(code);
      mainCol.appendChild(copyBtn);

      linkBox.appendChild(qrWrap);
      linkBox.appendChild(mainCol);
      row.appendChild(linkBox);
    }

    row.addEventListener("click", () => openSavedChat(c));
    chatListEl.appendChild(row);
  }
}

function resetSetupScreen() {
  setupTitle.textContent = "Open a chat nobody else can read.";
  setupSub.textContent = "No accounts, no history, nothing kept on any server. Share one link — it closes the moment either of you leaves.";
  joinPanel.style.display = "none";
  createBtn.style.display = "inline-block";
  ownerNameRow.style.display = "block";
  renderChatList();
}

// Step back to the home/list screen without touching the live connection —
// the chat stays open in the background exactly like switching away from
// this tab would, and nothing ends until "End chat" is pressed.
function goHome() {
  chatEl.style.display = "none";
  setupEl.style.display = "block";
  resetSetupScreen();
}

async function openSavedChat(entry) {
  if (busy) return;
  busy = true;
  try {
    // Already connected to this exact chat (e.g. you pressed Home and came
    // right back) — just show it again, no need to tear down and reconnect.
    if (room === entry.room && socket && socket.connected) {
      setupEl.style.display = "none";
      chatEl.style.display = "flex";
      return;
    }
    await sodiumReady;
    let k;
    try {
      k = sodium.from_base64(entry.keyB64, sodium.base64_variants.URLSAFE_NO_PADDING);
    } catch {
      alert("This saved chat looks corrupted and can't be reopened.");
      return;
    }
    teardownSession(); // only one chat is ever live in this tab at a time
    key = k;
    myDisplayName = entry.myName || "";
    myAmount = entry.amount ?? DEFAULT_AMOUNT;
    // The amount is only ever something the GUEST picks (next to their name,
    // on the join screen) and sends to the CREATOR to see. So only show the
    // readout bar if we're the creator and we've actually heard a number
    // before (shows last-known until a fresh one arrives again).
    if (entry.isCreator && entry.amount != null) {
      amountValue.textContent = `${entry.amount} g`;
      amountBar.style.display = "flex";
    } else {
      amountBar.style.display = "none";
    }
    setupEl.style.display = "none";
    chatEl.style.display = "flex";
    startSignaling(entry.room, entry.isCreator);
  } finally {
    busy = false;
  }
}

// ---------- Setup: creating or joining a room ----------

// Creates the room, builds its link, and drops it straight into "Your
// chats" with its Link box already open — no separate in-between screen.
// Sharing, QR, and "is the other side here yet" all live in that one row
// now (the same place every other saved chat uses), so there's nothing
// different about a brand new chat versus one you're resharing.
async function createChat() {
  if (busy) return; // a double-tap must not fire this twice — that would create two
  busy = true;       // rooms and race two "join" calls against each other
  createBtn.disabled = true;
  try {
    await sodiumReady;
    teardownSession(); // only one chat is ever live in this tab at a time
    key = sodium.randombytes_buf(32);
    const res = await fetch("/new-room");
    const { room: newRoom } = await res.json();
    const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING);

    let ownerName = "";
    try { ownerName = localStorage.getItem(OWNER_NAME_KEY) || ""; } catch {}
    const link = buildLink(newRoom, keyB64, ownerName);
    myDisplayName = ownerName || DEFAULT_OWNER_NAME;

    const defaultLabel = nextChatName();
    amountBar.style.display = "none"; // nothing to show until the other side joins and sends their pick
    amountValue.textContent = "–";

    expandedLinks.add(newRoom); // brand new — show its link/QR right away, same box as resharing one
    upsertChat({
      room: newRoom, keyB64, isCreator: true, label: defaultLabel, myName: myDisplayName,
      createdAt: Date.now(), link,
    });

    startSignaling(newRoom, true);
  } finally {
    busy = false;
    createBtn.disabled = false;
  }
}

async function joinFromUrl() {
  const path = location.pathname;
  const match = path.match(/^\/c\/([A-Za-z0-9_-]+)$/);
  if (!match) { renderChatList(); return; }
  const hash = location.hash.slice(1);
  if (!hash) {
    alert("This link is missing its encryption key. It won't work.");
    renderChatList();
    return;
  }

  // Opening a shared link always goes through the join screen as a guest —
  // even if this browser was the one that created this chat. That's what
  // keeps "I opened my own link in another tab to preview it" from fighting
  // with the tab that's still connected as creator for the same slot.
  // To resume a chat you created or already joined, use it from your list
  // on the home screen instead — that reconnects you as whichever role you
  // were, via openSavedChat() below.
  const [keyPart, namePart] = hash.split("~");
  pendingRoom = match[1];
  pendingKeyB64 = keyPart;
  const inviterName = namePart ? decodeName(namePart) : "";

  setupTitle.textContent = inviterName
    ? `${inviterName} invited you to a private, encrypted chat.`
    : "You've been invited to a private chat.";
  setupSub.textContent = "No accounts, no history, nothing kept on any server. This chat closes automatically the moment either of you leaves.";
  createBtn.style.display = "none";
  chatListWrap.style.display = "none";
  ownerNameRow.style.display = "none";
  joinPanel.style.display = "block";
}

async function joinChat() {
  if (busy) return;
  busy = true;
  joinBtn.disabled = true;
  try {
    await sodiumReady;
    let k;
    try {
      k = sodium.from_base64(pendingKeyB64, sodium.base64_variants.URLSAFE_NO_PADDING);
    } catch {
      alert("This link's encryption key looks broken.");
      return;
    }
    teardownSession(); // only one chat is ever live in this tab at a time
    key = k;
    const theRoom = pendingRoom;
    myDisplayName = joinNameInput.value.trim();
    myAmount = Number(joinAmountSlider.value); // this is what gets sent to the other side, once connected
    amountBar.style.display = "none"; // the readout is for the creator to see what you picked, not for you

    upsertChat({
      room: theRoom, keyB64: pendingKeyB64, isCreator: false, label: nextChatName(),
      myName: myDisplayName, amount: myAmount, createdAt: Date.now(), link: location.href,
    });

    history.replaceState(null, "", "/"); // stop keeping the secret key sitting in the visible URL
    setupEl.style.display = "none";
    chatEl.style.display = "flex";
    startSignaling(theRoom, false);
  } finally {
    busy = false;
    joinBtn.disabled = false;
  }
}

// ---------- Signaling + WebRTC ----------

function startSignaling(myRoom, myIsCreator) {
  // myRoom/myIsCreator are captured here and used directly in every handler
  // below, instead of re-reading the shared `room`/`isCreator` globals later —
  // that's what keeps this session's join from ever being corrupted by a
  // second create/join happening (double-tap, or reopening another saved
  // line) while this one is still connecting.
  room = myRoom;
  isCreator = myIsCreator;
  // Only the creator (always you, the one who made/owns this app) gets the
  // "Mark read" button — it's how you control whether the other side ever
  // learns you've read something. The guest's side of that is automatic
  // instead (see wireDataChannel/handleIncoming), so you always see "Seen"
  // without them needing a button of their own.
  markReadBtn.style.display = myIsCreator ? "inline-block" : "none";
  socket = io();

  socket.on("connect", () => socket.emit("join", { room: myRoom, isCreator: myIsCreator }));

  socket.on("room-error", (msg) => {
    setStatus("ended", msg);
    alert(msg);
    removeChatFromList(myRoom);
    cleanup();
    chatEl.style.display = "none";
    setupEl.style.display = "block";
    resetSetupScreen();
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
    if (myIsCreator) {
      dataChannel = peerConnection.createDataChannel("chat");
      wireDataChannel();
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);
      socket.emit("signal", { room: myRoom, data: { type: "offer", sdp: offer } });
    }
  });

  socket.on("signal", async (data) => {
    if (!peerConnection) await setupPeerConnection();
    if (data.type === "offer") {
      await peerConnection.setRemoteDescription(data.sdp);
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      socket.emit("signal", { room: myRoom, data: { type: "answer", sdp: answer } });
    } else if (data.type === "answer") {
      await peerConnection.setRemoteDescription(data.sdp);
    } else if (data.type === "candidate") {
      try { await peerConnection.addIceCandidate(data.candidate); } catch (e) {}
    }
  });

  socket.on("peer-left", () => {
    setStatus("ended", "Other person left");
    addSystemMessage("The other person left. This chat is now closed.");
    cleanup();
  });

  socket.on("chat-ended", () => {
    setStatus("ended", "Chat closed");
    addSystemMessage("Chat closed.");
    removeChatFromList(myRoom);
    cleanup();
  });

  // Coming back from the background (switched apps, phone locked, tab
  // unfocused) — if the live connection didn't survive it, actively try to
  // pick the chat back up instead of waiting for the grace window to decide.
  // Only one of these should ever be listening at a time, so drop any
  // previous one first instead of letting them stack up across chats opened
  // in the same page load.
  if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
  visibilityHandler = () => {
    if (document.visibilityState !== "visible") return;
    if (chatEl.style.display !== "flex") return; // not in a chat right now
    if (pendingReadAck && !myIsCreator && dataChannel && dataChannel.readyState === "open") {
      pendingReadAck = false;
      sendEncrypted({ type: "read" });
    }
    const broken = !dataChannel || dataChannel.readyState !== "open";
    if (!broken) return;
    if (socket.connected) {
      socket.emit("join", { room: myRoom, isCreator: myIsCreator });
    } else {
      socket.connect();
    }
  };
  document.addEventListener("visibilitychange", visibilityHandler);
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
  dataChannel.onopen = () => {
    setStatus("connected", "Connected · end-to-end encrypted");
    // Only the guest ever has a number to report — send it once the channel
    // is actually open (including after a reconnect, so it's never stale).
    if (!isCreator) {
      sendEncrypted({ type: "meta", amount: myAmount });
    }
  };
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
  await sendEncrypted({ type: "text", text, name: myDisplayName || null });
  addBubble(text, "me");
  textInput.value = "";
}

// Creator only (the button is hidden for guests — see startSignaling). The
// guest never gets to choose whether you've "Seen" something: that's always
// manual, under your control, same as before. What's changed is the other
// direction — see sendReadAck()/handleIncoming for the guest's automatic side.
async function markAsRead() {
  await sendEncrypted({ type: "read" });
}

// Guest side only: automatically tells the creator "I've seen that" the
// moment a message is actually visible — no button, no choice, so the
// creator can always trust what "Seen" means. If the tab isn't in front
// right now, it waits and sends as soon as it is (see the visibilitychange
// handler in startSignaling).
function sendReadAck() {
  if (document.visibilityState === "visible") {
    sendEncrypted({ type: "read" });
  } else {
    pendingReadAck = true;
  }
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
  if (room) {
    socket.emit("end-chat", room);
    removeChatFromList(room);
  }
  addSystemMessage("You closed the chat.");
  cleanup();
}

function cleanup() {
  if (dataChannel) dataChannel.close();
  if (peerConnection) peerConnection.close();
  if (socket) socket.disconnect();
}

// Fully tears down whatever chat session is currently live in this tab —
// socket, peer connection, data channel, and the one visibilitychange
// listener — before a new one is allowed to start. Without this, starting
// chat 2 while chat 1 was still connected just overwrote the shared
// `socket`/`peerConnection` variables out from under chat 1's still-running
// event handlers, which could misfire using chat 2's connection (this is
// what caused "already has someone in that role" errors when opening a
// second chat: chat 1's leftover handlers were emitting on chat 2's socket).
// Only one chat is ever actually live in this tab at a time — switching to
// another one (or starting a new one) puts the previous one "in the
// background," relying on the server's reconnect grace window, exactly like
// switching away from this tab or app would.
function teardownSession() {
  if (visibilityHandler) {
    document.removeEventListener("visibilitychange", visibilityHandler);
    visibilityHandler = null;
  }
  if (dataChannel) { try { dataChannel.close(); } catch (e) {} }
  if (peerConnection) { try { peerConnection.close(); } catch (e) {} }
  if (socket) { try { socket.disconnect(); } catch (e) {} }
  socket = null;
  peerConnection = null;
  dataChannel = null;
  incomingFile = null;
  lastMineRow = null;
  pendingReadAck = false;
}

// ---------- Receiving ----------

function handleIncoming(msg) {
  if (msg.type === "text") {
    addBubble(msg.text, "them", msg.name);
    if (!isCreator) sendReadAck(); // automatic for the guest — see sendReadAck()
  } else if (msg.type === "read") {
    // Guard against stamping twice: a dedicated class, checked before adding
    // another, so repeated "read" signals (or a manual re-click) never stack
    // up multiple "Seen" labels under the same bubble.
    if (lastMineRow && !lastMineRow.querySelector(".seen-marker")) {
      const seen = document.createElement("div");
      seen.className = "timestamp seen-marker";
      seen.textContent = "Seen";
      lastMineRow.appendChild(seen);
    }
  } else if (msg.type === "meta") {
    if (typeof msg.amount === "number") {
      amountValue.textContent = `${msg.amount} g`;
      amountBar.style.display = "flex";
      if (room) upsertChat({ room, amount: msg.amount });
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
  const displayName = who === "me" ? (myDisplayName || null) : senderName;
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
try { ownerNameInput.value = localStorage.getItem(OWNER_NAME_KEY) || ""; } catch {}
joinFromUrl();
startStatusPolling();
