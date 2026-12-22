// 에어소프트 전술 보드 — 링크 공유 서버 (의존성 0, Node 내장 모듈만)
// 실행:  node server.js   →  http://localhost:3000
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");
const DATA = path.join(__dirname, "data");
fs.mkdirSync(DATA, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function send(res, code, body, type) {
  res.writeHead(code, { "Content-Type": type || "text/plain; charset=utf-8" });
  res.end(body);
}
function sendJson(res, code, obj) { send(res, code, JSON.stringify(obj), MIME[".json"]); }

// 유효한 전술 id인지(파일 경로 조작 방지)
function safeId(id) { return /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : null; }

function serveStatic(res, rel) {
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) return send(res, 403, "forbidden");
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, "not found");
    send(res, 200, buf, MIME[path.extname(file).toLowerCase()] || "application/octet-stream");
  });
}

// --- 실시간 방(room): 롱폴링 방식(프록시/터널 버퍼링에 강함) ---
const roomVersion = new Map(); // id -> 버전 번호
const roomSender = new Map();  // id -> 마지막 편집자 clientId
const waiters = new Map();     // id -> Set(콜백)
function bump(id, senderId) {
  const v = (roomVersion.get(id) || 0) + 1;
  roomVersion.set(id, v);
  roomSender.set(id, senderId || null);
  const set = waiters.get(id);
  if (set) { for (const cb of set) { try { cb(); } catch {} } waiters.delete(id); }
}

// --- 전술 목록(라이브러리): 모든 전술을 서버에서 관리하고 실시간 공유 ---
const roomMeta = new Map();    // id -> {id, name, updated}
let listVersion = 0;
const listWaiters = new Set();
function bumpList() { listVersion++; for (const cb of listWaiters) { try { cb(); } catch {} } listWaiters.clear(); }
function metaFromDoc(id, doc) { return { id, name: (doc && doc.name) || "무제", updated: (doc && doc.updated) || Date.now() }; }
// 서버 시작 시 기존 파일들로 목록 채우기
try {
  for (const f of fs.readdirSync(DATA)) {
    if (!f.endsWith(".json")) continue;
    const id = f.slice(0, -5);
    try { roomMeta.set(id, metaFromDoc(id, JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8")))); } catch {}
  }
} catch {}

function readBody(req, limitBytes, cb) {
  let size = 0; const chunks = [];
  req.on("data", (c) => {
    size += c.length;
    if (size > limitBytes) { req.destroy(); cb(new Error("too large")); return; }
    chunks.push(c);
  });
  req.on("end", () => cb(null, Buffer.concat(chunks).toString("utf8")));
  req.on("error", (e) => cb(e));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const p = u.pathname;

  // --- API: 새 전술 생성 ---
  if (p === "/api/tactics" && req.method === "POST") {
    readBody(req, 30 * 1024 * 1024, (err, body) => {   // 최대 30MB(사진 포함)
      if (err) return sendJson(res, 413, { error: "too large" });
      let doc;
      try { doc = JSON.parse(body); } catch { return sendJson(res, 400, { error: "bad json" }); }
      const id = crypto.randomBytes(5).toString("hex");  // 10자리 공유 id
      doc.id = id; doc.updated = Date.now();
      fs.writeFile(path.join(DATA, id + ".json"), JSON.stringify(doc), (e) => {
        if (e) return sendJson(res, 500, { error: "save failed" });
        roomMeta.set(id, metaFromDoc(id, doc)); bumpList();  // 목록에 추가 → 모두에게 실시간 반영
        sendJson(res, 200, { id });
      });
    });
    return;
  }

  // --- API: 전술 목록(롱폴링) — 추가/삭제/이름변경이 실시간 반영됨 ---
  if (p === "/api/tactics-list" && req.method === "GET") {
    const since = parseInt(u.searchParams.get("v") || "-1", 10);
    const respond = () => {
      const items = [...roomMeta.values()].sort((a, b) => b.updated - a.updated);
      sendJson(res, 200, { version: listVersion, items });
    };
    if (listVersion > since) return respond();
    const cb = () => { clearTimeout(timer); respond(); };
    const timer = setTimeout(() => { listWaiters.delete(cb); sendJson(res, 200, { version: listVersion, items: null, noChange: true }); }, 25000);
    listWaiters.add(cb);
    req.on("close", () => { clearTimeout(timer); listWaiters.delete(cb); });
    return;
  }

  // --- API: 전술 삭제 → 모두의 목록에서 사라짐 ---
  if (p.startsWith("/api/tactics/") && req.method === "DELETE") {
    const id = safeId(p.slice("/api/tactics/".length));
    if (!id) return sendJson(res, 400, { error: "bad id" });
    fs.unlink(path.join(DATA, id + ".json"), () => {});
    roomMeta.delete(id); bumpList();
    bump(id, "__deleted__");   // 그 전술을 열고 있던 사람에게도 알림
    sendJson(res, 200, { ok: true });
    return;
  }

  // --- 실시간 폴링: 내 버전(v)보다 새 게 있으면 즉시, 없으면 대기했다 응답 ---
  if (p.startsWith("/api/rooms/") && p.endsWith("/poll") && req.method === "GET") {
    const id = safeId(p.slice("/api/rooms/".length, p.length - "/poll".length));
    if (!id) return sendJson(res, 400, { error: "bad id" });
    const since = parseInt(u.searchParams.get("v") || "-1", 10);
    const respond = () => {
      const v = roomVersion.get(id) || 0;
      fs.readFile(path.join(DATA, id + ".json"), (err, buf) => {
        let doc = null;
        if (!err) { try { doc = JSON.parse(buf); } catch {} }
        sendJson(res, 200, { version: v, senderId: roomSender.get(id) || null, doc });
      });
    };
    const cur = roomVersion.get(id) || 0;
    if (cur > since) return respond();           // 새 버전 있음 → 즉시
    // 없으면 대기(최대 25초)
    let set = waiters.get(id); if (!set) { set = new Set(); waiters.set(id, set); }
    const timer = setTimeout(() => { set.delete(cb); sendJson(res, 200, { version: cur, doc: null, noChange: true }); }, 25000);
    const cb = () => { clearTimeout(timer); respond(); };
    set.add(cb);
    req.on("close", () => { clearTimeout(timer); set.delete(cb); });
    return;
  }

  // --- 실시간 업데이트 전송 → 저장 + 버전 올리고 대기중인 폴러 깨우기 ---
  if (p.startsWith("/api/rooms/") && p.endsWith("/update") && req.method === "POST") {
    const id = safeId(p.slice("/api/rooms/".length, p.length - "/update".length));
    if (!id) return sendJson(res, 400, { error: "bad id" });
    readBody(req, 30 * 1024 * 1024, (err, body) => {
      if (err) return sendJson(res, 413, { error: "too large" });
      let msg; try { msg = JSON.parse(body); } catch { return sendJson(res, 400, { error: "bad json" }); }
      const doc = msg.doc || msg; doc.id = id; doc.updated = Date.now();
      fs.writeFile(path.join(DATA, id + ".json"), JSON.stringify(doc), (e) => {
        if (e) return sendJson(res, 500, { error: "save failed" });
        const prev = roomMeta.get(id);
        roomMeta.set(id, metaFromDoc(id, doc));
        if (!prev || prev.name !== (doc.name || "무제")) bumpList();  // 새 전술 등장/이름변경 → 목록 갱신
        bump(id, msg.senderId || null);
        sendJson(res, 200, { ok: true });
      });
    });
    return;
  }

  // --- API: 전술 불러오기 ---
  if (p.startsWith("/api/tactics/") && req.method === "GET") {
    const id = safeId(p.slice("/api/tactics/".length));
    if (!id) return sendJson(res, 400, { error: "bad id" });
    fs.readFile(path.join(DATA, id + ".json"), (err, buf) => {
      if (err) return sendJson(res, 404, { error: "not found" });
      send(res, 200, buf, MIME[".json"]);
    });
    return;
  }

  // --- 공유 링크 /t/:id → 뷰어(index.html) 서빙 ---
  if (p.startsWith("/t/")) return serveStatic(res, "index.html");

  // --- 정적 파일 ---
  if (p === "/") return serveStatic(res, "index.html");
  return serveStatic(res, p.replace(/^\/+/, ""));
});

server.listen(PORT, "0.0.0.0", () => {
  // 같은 와이파이의 폰에서 접속할 LAN 주소 안내
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list) if (ni.family === "IPv4" && !ni.internal) ips.push(ni.address);
  }
  console.log("에어소프트 전술 보드 서버 실행 중");
  console.log("  이 PC에서:      http://localhost:" + PORT);
  ips.forEach((ip) => console.log("  같은 와이파이 폰: http://" + ip + ":" + PORT));
  console.log("Ctrl+C 로 종료");
});
