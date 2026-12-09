// Lucky Car - server chơi chung (Node.js, không cần cài thêm thư viện)
// Chạy: node server.js  rồi mở http://localhost:3000
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, "data.json");
const INDEX_FILE = path.join(__dirname, "index.html");

// ===== LUẬT CHƠI =====
const CARS = [
  { name: "Super Motor", mult: 5 }, { name: "Bright Motor", mult: 5 },
  { name: "Super Motor", mult: 5 }, { name: "Bright Motor", mult: 5 },
  { name: "Magic Car", mult: 10 }, { name: "Luxury SUV", mult: 15 },
  { name: "Magic Sports", mult: 25 }, { name: "Magic Tank", mult: 45 },
];
const CHIPS = [10, 100, 1000, 10000];
const START_COINS = 3000, MAX_PICKS = 6;
const BET_TIME = 30, SPIN_TIME = 7, RESULT_TIME = 6;      // giây
const UNSAVED_TTL = 10 * 60 * 1000;                       // người chưa lưu: xoá sau 10 phút rời đi

// ===== DỮ LIỆU =====
// players: token -> { pid, name, balance, saved, lastSeen }
// daily:   { date, totals: pid -> { name, total } }  (reset lúc 0 giờ giờ Việt Nam)
// Có biến môi trường MONGODB_URI (trên Render) -> lưu vào MongoDB Atlas.
// Không có -> lưu ra file data.json (chạy trên máy).
let db = { players: {}, round: 484829, history: [], daily: { date: "", totals: {} } };
const MONGODB_URI = process.env.MONGODB_URI;
let mongoCol = null;   // collection "state", 1 document _id "game" chứa toàn bộ dữ liệu

async function loadData() {
  if (MONGODB_URI) {
    const { MongoClient } = require("mongodb");
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    mongoCol = client.db("luckycar").collection("state");
    const doc = await mongoCol.findOne({ _id: "game" });
    if (doc) { delete doc._id; Object.assign(db, doc); }
    console.log("Đã kết nối MongoDB");
  } else {
    try { Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))); } catch (e) {}
    console.log("Lưu dữ liệu vào", DATA_FILE);
  }
}

async function writeData() {
  if (mongoCol) await mongoCol.replaceOne({ _id: "game" }, db, { upsert: true });
  else await fs.promises.writeFile(DATA_FILE + ".tmp", JSON.stringify(db)).then(() => fs.promises.rename(DATA_FILE + ".tmp", DATA_FILE));
}

let saveTimer = null, writing = Promise.resolve();
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writing = writing.then(writeData).catch(err => console.error("Lỗi lưu dữ liệu:", err.message));
  }, 2000);
}
// Render tắt server (ngủ / cập nhật) -> ghi nốt dữ liệu rồi mới thoát
async function shutdown() {
  clearTimeout(saveTimer);
  try { await writing; await writeData(); } catch (e) {}
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

const vnDate = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
function checkDay() {
  const d = vnDate();
  if (db.daily.date !== d) { db.daily = { date: d, totals: {} }; persist(); }
}

// ===== VÁN CHƠI CHUNG =====
let phase = "bet", phaseEnd = Date.now() + BET_TIME * 1000;
let bets = {};          // token -> { slot: tiền }
let winner = null, lastResult = null, myPrizes = {};

function randomWinner() {
  const w = CARS.map(c => 1 / c.mult), total = w.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < w.length; i++) { r -= w[i]; if (r < 0) return i; }
  return 0;
}

function top10() {
  return Object.values(db.daily.totals).sort((a, b) => b.total - a.total).slice(0, 10)
    .map(t => ({ name: t.name, total: t.total }));
}

function payout() {
  checkDay();
  const car = CARS[winner], rows = [];
  myPrizes = {};
  for (const [token, b] of Object.entries(bets)) {
    const p = db.players[token];
    if (!p) continue;
    const prize = (b[winner] || 0) * car.mult;
    myPrizes[token] = prize;
    if (prize > 0) {
      p.balance += prize;
      const t = db.daily.totals[p.pid] || (db.daily.totals[p.pid] = { name: p.name, total: 0 });
      t.name = p.name; t.total += prize;
      rows.push({ name: p.name, prize });
    }
  }
  rows.sort((a, b) => b.prize - a.prize);
  lastResult = {
    round: db.round, winner,
    top3: rows.slice(0, 3),
    totalPrize: rows.reduce((s, r) => s + r.prize, 0),
  };
  db.history = [winner, ...db.history].slice(0, 7);
  bets = {};
  persist();
}

function tick() {
  const now = Date.now();
  checkDay();
  if (now >= phaseEnd) {
    if (phase === "bet") {
      phase = "spin"; winner = randomWinner(); phaseEnd = now + SPIN_TIME * 1000;
    } else if (phase === "spin") {
      payout(); phase = "result"; phaseEnd = now + RESULT_TIME * 1000;
    } else {
      db.round++; phase = "bet"; winner = null; myPrizes = {}; phaseEnd = now + BET_TIME * 1000;
      persist();
    }
  }
  broadcast();
  cleanup(now);
}

// Xoá người chơi chưa bấm "Lưu" đã rời đi quá lâu
function cleanup(now) {
  for (const [token, p] of Object.entries(db.players)) {
    if (!p.saved && !online(token) && !bets[token] && now - p.lastSeen > UNSAVED_TTL) {
      delete db.players[token]; persist();
    }
  }
}

// ===== GỬI TRẠNG THÁI THEO THỜI GIAN THỰC (Server-Sent Events) =====
const clients = new Set();   // { res, token }
const online = token => [...clients].some(c => c.token === token);

function stateFor(token) {
  const p = db.players[token];
  return {
    phase, timeLeft: Math.max(0, Math.ceil((phaseEnd - Date.now()) / 1000)),
    round: db.round, history: db.history, winner: phase === "bet" ? null : winner,
    lastResult, top10: top10(), online: new Set([...clients].map(c => c.token)).size,
    me: p ? {
      name: p.name, balance: p.balance, saved: p.saved, bets: bets[token] || {},
      prize: phase === "result" ? (myPrizes[token] || 0) : null,
      today: (db.daily.totals[p.pid] || { total: 0 }).total,
    } : null,
  };
}
function push(c) { c.res.write("data: " + JSON.stringify(stateFor(c.token)) + "\n\n"); }
function broadcast() { for (const c of clients) push(c); }

// ===== API =====
function readBody(req) {
  return new Promise(resolve => {
    let s = "";
    req.on("data", d => { s += d; if (s.length > 2000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(s)); } catch (e) { resolve({}); } });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

const routes = {
  // Vào game với tên mới: nhận 3000 xu
  "POST /api/join": async (req, res) => {
    const { name } = await readBody(req);
    const n = String(name || "").replace(/\s+/g, " ").trim().slice(0, 20);
    if (!n) return json(res, 400, { error: "Hãy nhập tên" });
    const token = crypto.randomBytes(12).toString("hex");
    db.players[token] = { pid: crypto.randomBytes(6).toString("hex"), name: n, balance: START_COINS, saved: false, lastSeen: Date.now() };
    persist();
    json(res, 200, { token });
  },
  // Đặt cược vào 1 ô
  "POST /api/bet": async (req, res) => {
    const { token, slot, chip } = await readBody(req);
    const p = db.players[token];
    if (!p) return json(res, 404, { error: "Không tìm thấy người chơi" });
    if (phase !== "bet") return json(res, 400, { error: "Đã hết giờ, hãy chờ lượt sau" });
    if (!Number.isInteger(slot) || slot < 0 || slot >= CARS.length || !CHIPS.includes(chip))
      return json(res, 400, { error: "Cược không hợp lệ" });
    const b = bets[token] || {};
    if (!b[slot] && Object.keys(b).length >= MAX_PICKS) return json(res, 400, { error: "Chỉ được chọn tối đa 6 ô" });
    if (p.balance <= 0) return json(res, 400, { error: "Không đủ xu" });
    const amount = Math.min(chip, p.balance);   // không đủ xu thì đặt hết số xu đang có
    p.balance -= amount;
    b[slot] = (b[slot] || 0) + amount;
    bets[token] = b;
    persist();
    for (const c of clients) if (c.token === token) push(c);
    json(res, 200, { ok: true, msg: amount < chip ? `Đặt hết ${amount} xu` : `Chọn thành công, tốn ${amount} xu` });
  },
  // Lưu tiến trình: giữ tài khoản vĩnh viễn, trả về link riêng
  "POST /api/save": async (req, res) => {
    const { token } = await readBody(req);
    const p = db.players[token];
    if (!p) return json(res, 404, { error: "Không tìm thấy người chơi" });
    p.saved = true; p.lastSeen = Date.now(); persist();
    json(res, 200, { ok: true });
  },
};

// Chỉ phục vụ đúng 1 trang giao diện index.html (nằm cạnh server.js)
function serveStatic(req, res) {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/" && url.pathname !== "/index.html") { res.writeHead(404); return res.end("Not found"); }
  fs.readFile(INDEX_FILE, (err, data) => {
    if (err) { res.writeHead(500); return res.end("Thiếu file index.html"); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const route = routes[req.method + " " + url.pathname];
  if (route) return route(req, res);

  // Kiểm tra link lưu tiến trình
  if (url.pathname === "/api/me") {
    const p = db.players[url.searchParams.get("p")];
    return p ? json(res, 200, { name: p.name, balance: p.balance }) : json(res, 404, { error: "Link không còn hiệu lực" });
  }
  // Kênh nhận trạng thái liên tục
  if (url.pathname === "/api/events") {
    const token = url.searchParams.get("p");
    const p = db.players[token];
    if (!p) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    const c = { res, token };
    clients.add(c); push(c);
    req.on("close", () => {
      clients.delete(c);
      if (db.players[token]) db.players[token].lastSeen = Date.now();
    });
    return;
  }
  serveStatic(req, res);
});

// ===== KHỞI ĐỘNG: tải dữ liệu xong mới mở cổng =====
loadData().then(() => {
  checkDay();
  setInterval(tick, 1000);
  server.listen(PORT, () => {
    console.log(`Lucky Car đang chạy: http://localhost:${PORT}`);
    for (const list of Object.values(os.networkInterfaces()))
      for (const a of list || []) if (a.family === "IPv4" && !a.internal)
        console.log(`  Bạn bè cùng WiFi vào: http://${a.address}:${PORT}`);
  });
}).catch(err => {
  console.error("Không tải được dữ liệu:", err.message);
  process.exit(1);
});
