import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

// Address parser — loaded lazily so boot never crashes on missing ton deps
let _parseAddress = null;
async function ensureTonCore() {
  if (_parseAddress) return _parseAddress;
  try {
    const core = await import("@ton/core");
    _parseAddress = (a) => {
      try { return core.Address.parse(String(a || "").trim()); } catch { return null; }
    };
  } catch (e) {
    console.error("@ton/core missing:", e.message);
    _parseAddress = () => null;
  }
  return _parseAddress;
}
function parseAddress(a) {
  // sync best-effort: if core not loaded yet, basic base64url check only
  if (_parseAddress) return _parseAddress(a);
  const s = String(a || "").trim();
  if (!s || s.length < 10) return null;
  // return a dummy-like object only after ensureTonCore; callers that need real Address must await ensureTonCore first
  try {
    // last resort: try require-style not available; return null until loaded
    return null;
  } catch { return null; }
}
let createPayoutFn = null;
async function loadPayoutModule() {
  if (createPayoutFn) return createPayoutFn;
  await ensureTonCore();
  try {
    const mod = await import("./payout.js");
    createPayoutFn = mod.createPayout;
    if (mod.parseAddress) _parseAddress = mod.parseAddress;
    console.log("payout module loaded");
    return createPayoutFn;
  } catch (e) {
    console.error("payout.js load failed — auto-withdraw OFF:", e.message);
    return null;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Prefer DB_PATH env (e.g. /data/db.json on Railway Volume). Fallback to local ./data
let DB_FILE = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, "data", "db.json");
let DATA = path.dirname(DB_FILE);
try {
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
  // probe write
  fs.accessSync(DATA, fs.constants.W_OK);
} catch (e) {
  console.warn("DB path not writable:", DB_FILE, e.message, "— falling back to ./data");
  DATA = path.join(__dirname, "data");
  DB_FILE = path.join(DATA, "db.json");
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
}
console.log("DB file:", DB_FILE);
process.on("unhandledRejection", (e) => console.error("unhandledRejection", e));
process.on("uncaughtException", (e) => console.error("uncaughtException", e));
const now = () => Date.now();
const toNano = (g) => Math.round(Number(g) * 1e9);
const toGram = (n) => Number(n) / 1e9;
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    const init = {
      balances: {},
      users: {},
      processedTx: {},
      withdraws: [],
      depositCodes: {},
      arena_rounds: [],
      bans: {},
      config: { commissionArena: 5, arenaMinBet: 0.01, arenaMaxBet: 50, botEnabled: true, botAmount: 0.01 }
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(init, null, 2));
    return init;
  }
  const db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  db.balances ||= {};
  db.users ||= {};
  db.processedTx ||= {};
  db.withdraws ||= [];
  db.depositCodes ||= {};
  db.arena_rounds ||= [];
  db.config ||= {};
  if (db.config.botEnabled == null) db.config.botEnabled = true;
  if (db.config.botAmount == null) db.config.botAmount = 0.01;

  db.unmatched ||= [];
  db.bans ||= {};
  db.wallets ||= {};
  db.walletToUser ||= {};
  // Rebuild deposit code index from users (survives partial data loss)
  for (const [uid, u] of Object.entries(db.users || {})) {
    if (u && u.depositCode) {
      db.depositCodes[String(u.depositCode).toUpperCase()] = { userId: uid, created: u.created || now() };
    }
  }
  for (const [raw, uid] of Object.entries(db.walletToUser || {})) {
    if (uid && !db.wallets[uid]) db.wallets[uid] = raw;
  }
  db.lb ||= {};
  db.lbClosed ||= {};
  db.notes ||= [];
  db.eventHistory ||= [];
  db.config ||= { commissionArena: 5, arenaMinBet: 0.01, arenaMaxBet: 50 };
  db.config.withdrawOpen ??= true;
  db.config.withdrawMin ??= Number(process.env.MIN_WITHDRAW || 0.5);
  db.config.withdrawMax ??= 1e3;
  return db;
}
function saveDB(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function balanceOf(uid) {
  return loadDB().balances[String(uid)] || 0;
}

function isBanned(uid) {
  const id = String(uid);
  // Admins can never be banned
  if (adminIds().includes(id)) return false;
  const db = loadDB();
  return !!(db.bans && db.bans[id]);
}
function banInfo(uid) {
  const id = String(uid);
  if (adminIds().includes(id)) return null;
  const db = loadDB();
  const b = db.bans && db.bans[id];
  if (!b) return null;
  return { banned: true, reason: b.reason || "Violation of rules", at: b.at || null };
}
function move(uid, deltaGram, reason) {
  const db = loadDB();
  const id = String(uid);
  const cur = db.balances[id] || 0;
  const next = +(cur + deltaGram).toFixed(9);
  if (next < -1e-12) throw Object.assign(new Error("insufficient"), { status: 400 });
  db.balances[id] = Math.max(0, next);
  saveDB(db);
  return db.balances[id];
}
const FREEZE_MS = 0;
const SPIN_MS = Number(process.env.SPIN_MS || 22e3);
const RESULT_MS = Number(process.env.RESULT_MS || 6e3);
const MAX_ENTRIES = 50;
const BOT = "bot_0";
const S = {
  phase: "WAITING",
  // WAITING | COUNTDOWN | SPINNING | RESULT
  roundNo: 1,
  entries: [],
  // { uid, name, stake (GRAM), photo }
  seed: "",
  seedHash: "",
  countdownEndsAt: 0,
  spinEndsAt: 0,
  winner: null,
  prize: 0,
  fee: 0,
  timers: [],
  countdownSec: 15,
  alwaysOpen: true,
  botOn: true,
  botAmount: 0.01,
  botUnlimited: true,
  hist: [],
  played: 0
};
const watchers = /* @__PURE__ */ new Set();
try {
  const _c = loadDB().config || {};
  if (_c.botEnabled != null) S.botOn = !!_c.botEnabled;
  if (_c.botAmount != null) S.botAmount = Number(_c.botAmount) || 0.01;
} catch {}

function clearTimers() {
  S.timers.forEach(clearTimeout);
  S.timers = [];
}
function later(fn, ms) {
  S.timers.push(setTimeout(fn, Math.max(0, ms)));
}
function newSeed() {
  S.seed = crypto.randomBytes(32).toString("hex");
  S.seedHash = sha256(S.seed);
}
newSeed();
function pot() {
  return S.entries.reduce((a, e) => a + e.stake, 0);
}
function isOpen() {
  return S.alwaysOpen;
}
function feePct() {
  const db = loadDB();
  return Math.min(50, Math.max(0, Number(db.config.commissionArena ?? 5)));
}
function minBet() {
  return Math.max(0.01, Number(loadDB().config.arenaMinBet) || 0.01);
}
function maxBet() {
  return Number(loadDB().config.arenaMaxBet) || 50;
}
function loadHist() {
  const db = loadDB();
  S.hist = (db.arena_rounds || []).slice().reverse().slice(0, 15).map((r) => ({
    round: r.round_no,
    uid: r.winner_id,
    winner: r.winner_name,
    stake: r.winner_stake,
    pct: r.winner_pct,
    pot: r.pot,
    prize: r.prize,
    at: r.at
  }));
  S.played = (db.arena_rounds || []).length;
  if (db.arena_rounds?.length) S.roundNo = Math.max(...db.arena_rounds.map((r) => r.round_no)) + 1;
}
loadHist();
function view() {
  const total = pot();
  const spun = S.phase === "SPINNING" || S.phase === "RESULT";
  return {
    open: isOpen(),
    serverNow: now(),
    roundId: "a" + S.roundNo,
    roundNo: S.roundNo,
    roundsPlayed: S.played,
    seedHash: S.seedHash,
    serverSeed: S.phase === "RESULT" ? S.seed : void 0,
    phase: S.phase,
    pot: total,
    entries: S.entries.map((e) => ({
      userId: String(e.uid),
      username: e.name,
      photoUrl: e.photo || null,
      stake: e.stake,
      pct: total ? e.stake / total * 100 : 0,
      bot: e.uid === BOT,
      shape: e.shape
    })),
    countdownEndsAt: S.phase === "COUNTDOWN" ? S.countdownEndsAt : void 0,
    countdownSec: S.countdownSec,
    freezeMs: FREEZE_MS,
    spinEndsAt: S.phase === "SPINNING" ? S.spinEndsAt : void 0,
    spinMs: SPIN_MS,
    winnerUserId: spun && S.winner != null ? String(S.winner) : void 0,
    prize: spun ? S.prize : void 0,
    feePct: feePct(),
    minBet: minBet(),
    maxBet: maxBet(),
    history: S.hist
  };
}
function startCountdown() {
  S.phase = "COUNTDOWN";
  const ms = S.countdownSec * 1e3;
  S.countdownEndsAt = now() + ms;
  later(spin, ms);
}
function backToWaiting() {
  clearTimers();
  S.phase = "WAITING";
  S.countdownEndsAt = 0;
}
function maybeBot() {
  if (!S.botOn || S.phase !== "WAITING" || !isOpen()) return;
  if (S.entries.length > 1) return;
  if (S.entries.length === 1 && S.entries[0].uid === BOT) return;
  const amt = Math.min(Math.max(S.botAmount, minBet()), maxBet());
  try {
    if (!S.botUnlimited && balanceOf(BOT) < amt) return;
    if (S.botUnlimited) {
      const b = balanceOf(BOT);
      if (b < amt) move(BOT, amt - b, "arena_house_topup");
    }
    move(BOT, -amt, "arena_bet");
    S.entries.push({ uid: BOT, name: "Espalls Bot", stake: amt, shape: "hex", photo: null });
  } catch (e) {
    console.error("bot", e.message);
  }
}
function spin() {
  if (S.entries.length < 2) {
    backToWaiting();
    return;
  }
  const total = pot();
  const r = parseInt(
    crypto.createHmac("sha256", S.seed).update("arena" + S.roundNo).digest("hex").slice(0, 13),
    16
  ) / 2 ** 52;
  let t = r * total, win = S.entries.at(-1);
  for (const e of S.entries) {
    if (t < e.stake) {
      win = e;
      break;
    }
    t -= e.stake;
  }
  S.winner = win.uid;
  const base = total - win.stake;
  S.fee = +(base * feePct() / 100).toFixed(9);
  S.prize = +(total - S.fee).toFixed(9);
  S.phase = "SPINNING";
  S.spinEndsAt = now() + SPIN_MS;
  later(finish, SPIN_MS);
}
function finish() {
  const total = pot();
  const w = S.entries.find((e) => e.uid === S.winner);
  try {
    if (w) move(w.uid, S.prize, "arena_win");
    const db = loadDB();
    db.arena_rounds.push({
      round_no: S.roundNo,
      seed_hash: S.seedHash,
      server_seed: S.seed,
      winner_id: w?.uid,
      winner_name: w?.name,
      pot: total,
      prize: S.prize,
      at: now(),
      winner_stake: w?.stake,
      winner_pct: w ? w.stake / total * 100 : 0
    });
    saveDB(db);
  } catch (e) {
    console.error("payout failed, refund", e);
    for (const e2 of S.entries) {
      try {
        move(e2.uid, e2.stake, "arena_refund");
      } catch {
      }
    }
    S.winner = null;
    S.prize = 0;
    S.roundNo++;
    newSeed();
    backToWaiting();
    return;
  }
  try {
    recordRound(w);
  } catch (e) {
    console.error("recordRound", e.message);
  }
  S.phase = "RESULT";
  S.played++;
  loadHist();
  later(() => {
    S.roundNo++;
    S.entries = [];
    S.winner = null;
    S.prize = 0;
    S.fee = 0;
    newSeed();
    backToWaiting();
    maybeBot();
  }, RESULT_MS);
}
function join(userId, name, amount, photo) {
  if (!isOpen()) throw Object.assign(new Error("Arena closed"), { status: 400 });
  if (S.phase === "SPINNING" || S.phase === "RESULT")
    throw Object.assign(new Error("Round locked"), { status: 400 });
  const min = minBet(), max = maxBet();
  const amt = Math.round(Number(amount) * 1e3) / 1e3;
  if (!Number.isFinite(amt) || amt < min)
    throw Object.assign(new Error(`Min bet ${min}`), { status: 400 });
  const cur = S.entries.find((e) => e.uid === userId);
  if (!cur && S.entries.length >= MAX_ENTRIES)
    throw Object.assign(new Error("Round full"), { status: 400 });
  if ((cur?.stake || 0) + amt > max)
    throw Object.assign(new Error(`Max bet ${max}`), { status: 400 });
  move(userId, -amt, "arena_bet");
  if (cur) cur.stake += amt;
  else {
    const shapes = ["circle", "square", "triangle", "diamond", "hex", "star", "pentagon", "cross"];
    S.entries.push({
      uid: userId,
      name: name || userId,
      stake: amt,
      photo: photo || null,
      shape: shapes[S.entries.length % shapes.length]
    });
  }
  maybeBot();
  if (S.phase === "WAITING" && S.entries.length >= 2) startCountdown();
  return view();
}
function leave(userId) {
  if (S.phase === "SPINNING" || S.phase === "RESULT")
    throw Object.assign(new Error("Frozen"), { status: 400 });
  const e = S.entries.find((x) => x.uid === userId);
  if (!e) throw Object.assign(new Error("No stake"), { status: 400 });
  move(userId, e.stake, "arena_refund");
  S.entries = S.entries.filter((x) => x !== e);
  if (S.phase === "COUNTDOWN" && S.entries.length < 2) backToWaiting();
  return view();
}
setInterval(() => {
  if (S.phase === "WAITING" && S.entries.length === 0 && S.botOn) maybeBot();
}, 3e3);
const app = express();
app.use(cors());
app.use(express.json());
const PORT = process.env.PORT || 3e3;
const TREASURY = process.env.TREASURY_ADDRESS || "UQBeNBFJhEYQ25bg-P-RWj1Eda1D7PLEpo0SfBHPgXi9RCOv";
const ADMIN_SECRET = process.env.ADMIN_SECRET || "change-me";
const TONAPI = process.env.TONAPI_URL || "https://tonapi.io/v2";
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const MINIAPP_URL = process.env.MINIAPP_URL || "https://alirezapn10-lang.github.io/espalls-arena1/";
const CHANNEL_URL = process.env.CHANNEL_URL || "https://t.me/";
const SUPPORT_URL = process.env.SUPPORT_URL || "https://t.me/";
const ALLOW_INSECURE = process.env.ALLOW_INSECURE === "1";
const MIN_DEPOSIT = Number(process.env.MIN_DEPOSIT || 0.1);
function verifyInitData(init) {
  if (!init || !BOT_TOKEN) return null;
  const p = new URLSearchParams(init);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const str = [...p.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(str).digest("hex");
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  if (now() / 1e3 - Number(p.get("auth_date") || 0) > 86400) return null;
  try {
    return JSON.parse(p.get("user"));
  } catch {
    return null;
  }
}
function authUser(req, res, next) {
  const u = verifyInitData(req.headers["x-tg-init"]);
  if (u) {
    req.uid = "tg_" + u.id;
    req.uname = u.username || u.first_name || "Player";
    req.photo = u.photo_url || null;
    return next();
  }
  if (ALLOW_INSECURE && req.headers["x-user-id"]) {
    req.uid = String(req.headers["x-user-id"]).slice(0, 64);
    req.uname = String(req.headers["x-user-name"] || "Player").slice(0, 32);
    req.photo = null;
    return next();
  }
  res.status(401).json({ error: "unauthorized" });
}

const adminIds = () =>
  String(process.env.ADMIN_TG_ID || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((id) => (id.startsWith("tg_") ? id : "tg_" + id));

function authAdmin(req, res, next) {
  const secret = req.headers["x-admin-secret"] || req.query?.secret;
  if (secret && String(secret) === String(ADMIN_SECRET)) return next();
  const u = verifyInitData(req.headers["x-tg-init"]);
  if (u && adminIds().includes("tg_" + u.id)) return next();
  if (ALLOW_INSECURE && req.headers["x-admin-secret"] === ADMIN_SECRET) return next();
  return res.status(401).json({ error: "unauthorized" });
}

const maskName = (n) => { const c = Array.from(String(n || "Player")); return c.length > 4 ? c.slice(0, 2).join("") + "***" + c.slice(-2).join("") : c[0] + "***"; };
const rankTop = (board, n) => Object.entries(board || {}).map(([uid, v]) => ({ uid, name: v.name, pts: +v.pts.toFixed(4), played: v.played, wagered: +v.wagered.toFixed(4) })).sort((a, b) => b.pts - a.pts).slice(0, n).map((x, i) => ({ rank: i + 1, ...x }));

/** Leaderboard period length in days (admin-configurable). Default 30. */
function lbDays() {
  const d = Number(loadDB().config?.lbDays);
  return Number.isFinite(d) && d >= 1 ? Math.min(365, Math.floor(d)) : 30;
}
function periodLabel(startedAt, days) {
  const s = new Date(startedAt);
  const e = new Date(startedAt + days * 864e5);
  const f = (d) => d.toISOString().slice(0, 10);
  return `${f(s)} → ${f(e)} (${days}روز)`;
}
/** Ensure current open period exists; returns { id, startedAt, endsAt, days, label }. */
function ensureLbPeriod(db = loadDB()) {
  db.config ||= {};
  const days = lbDays();
  let p = db.config.lbCurrent;
  if (!p || !p.id || !p.startedAt || !p.endsAt) {
    const startedAt = now();
    p = {
      id: "lb_" + startedAt,
      startedAt,
      endsAt: startedAt + days * 864e5,
      days
    };
    db.config.lbCurrent = p;
    saveDB(db);
  }
  // if admin changed days mid-period, keep endsAt based on startedAt + new days
  // (only extend/shorten remaining; do not rewrite id)
  if (Number(p.days) !== days) {
    p.days = days;
    p.endsAt = p.startedAt + days * 864e5;
    db.config.lbCurrent = p;
    saveDB(db);
  }
  return { ...p, label: periodLabel(p.startedAt, p.days || days) };
}
/** Active period key for scoring. */
function lbKey(db = loadDB()) {
  return ensureLbPeriod(db).id;
}
/** Close current period (top3) and open a fresh one. */
function rotateLbPeriod(db = loadDB(), reason = "auto") {
  const cur = ensureLbPeriod(db);
  const board = db.lb[cur.id] || {};
  const top3 = rankTop(board, 3);
  if (!db.lbClosed[cur.id]) {
    db.lbClosed[cur.id] = {
      id: cur.id,
      month: cur.label, // keep field name for old admin UI
      label: cur.label,
      days: cur.days || lbDays(),
      startedAt: cur.startedAt,
      endsAt: cur.endsAt,
      top3,
      closedAt: now(),
      reason
    };
    note(
      "leaderboard",
      `🏆 لیدربرد تمام شد (${cur.label}). ` +
        (top3.map((t) => `#${t.rank} ${t.name} (${t.uid}) ${t.pts} pts`).join(" | ") || "بدون بازیکن")
    );
  }
  const startedAt = now();
  const days = lbDays();
  db.config.lbCurrent = {
    id: "lb_" + startedAt,
    startedAt,
    endsAt: startedAt + days * 864e5,
    days
  };
  saveDB(db);
  return db.config.lbCurrent;
}
// legacy alias used in a few places
const monthKey = () => lbKey();
function note(type, text) {
  const db = loadDB();
  db.notes.unshift({ id: "n_" + now() + "_" + crypto.randomBytes(2).toString("hex"), type, text, at: now(), read: false });
  db.notes = db.notes.slice(0, 200);
  saveDB(db);
  if (process.env.ADMIN_TG_ID) tell("tg_" + process.env.ADMIN_TG_ID, "🔔 " + text);
}
function newEvent(db, id, opts = {}) {
  const days = Math.min(365, Math.max(1, Number(opts.days) || 30));
  db.event = {
    id,
    status: "running",
    startedAt: now(),
    endsAt: now() + days * 864e5,
    minRounds: Math.max(1, Number(opts.minRounds) || 20),
    lotteryMin: Math.max(1, Number(opts.lotteryMin) || 100),
    users: {},
    result: null
  };
}
function ensureEvent() {
  const db = loadDB();
  if (!db.event) {
    newEvent(db, 1);
    saveDB(db);
  }
}
const qualifiedOf = (ev) => Object.entries(ev.users || {}).filter(([, u]) => u.rounds >= ev.minRounds).map(([uid, u]) => ({ uid, name: u.name, rounds: u.rounds, wagered: +u.wagered.toFixed(4) })).sort((a, b) => b.rounds - a.rounds || b.wagered - a.wagered);
function recordRound(w) {
  const db = loadDB();
  const key = lbKey(db);
  const board = db.lb[key] ||= {};
  const ev = db.event;
  const evOn = ev && ev.status === "running" && now() >= ev.startedAt && now() < ev.endsAt;
  for (const e of S.entries) {
    if (e.uid === BOT) continue;
    const uRec = db.users[e.uid] ||= { id: e.uid, name: e.name, created: now() };
    uRec.name = e.name;
    uRec.played = (uRec.played || 0) + 1;
    const p = board[e.uid] ||= { name: e.name, pts: 0, played: 0, wagered: 0 };
    p.name = e.name;
    p.played++;
    p.wagered += e.stake;
    if (e.photo) p.photo = e.photo;
    p.pts += e === w ? S.prize : e.stake * 0.1;
    if (evOn) {
      const u = ev.users[e.uid] ||= { name: e.name, rounds: 0, wagered: 0 };
      u.name = e.name;
      u.rounds++;
      u.wagered = +(u.wagered + e.stake).toFixed(9);
    }
  }
  saveDB(db);
}
function finishEvent() {
  const db = loadDB(), ev = db.event;
  if (!ev || ev.status !== "running") return;
  const q = qualifiedOf(ev);
  ev.status = "finished";
  ev.finishedAt = now();
  if (q.length >= ev.lotteryMin) {
    const win = q[crypto.randomInt(q.length)];
    ev.result = { qualified: q.length, drawn: true, winner: win, drawnAt: now() };
  } else ev.result = { qualified: q.length, drawn: false, drawnAt: now() };
  saveDB(db);
  note("event", ev.result.drawn ? `🎁 Launch event finished: ${q.length} players reached ${ev.minRounds}+ rounds. Lottery winner: ${ev.result.winner.name} (${ev.result.winner.uid}), ${ev.result.winner.rounds} rounds, ${ev.result.winner.wagered} GRAM played.` : `🎁 Launch event finished: only ${q.length} players reached ${ev.minRounds}+ rounds (need ${ev.lotteryMin} for the lottery). No draw was made.`);
}
function housekeeping() {
  try {
    const db = loadDB();
    const cur = ensureLbPeriod(db);
    // Close period when time is up
    if (now() >= cur.endsAt) {
      rotateLbPeriod(db, "auto");
    }
    // Also close any old open boards that are not the current id and not already closed
    const currentId = db.config.lbCurrent?.id;
    for (const id of Object.keys(db.lb || {})) {
      if (id === currentId) continue;
      if (db.lbClosed[id]) continue;
      // legacy month keys like "2026-12" or previous period ids
      const top3 = rankTop(db.lb[id], 3);
      db.lbClosed[id] = {
        id,
        month: id,
        label: id,
        top3,
        closedAt: now(),
        reason: "legacy-close"
      };
      saveDB(db);
      note("leaderboard", `🏆 لیدربرد ${id} بسته شد. ` + (top3.map((t) => `#${t.rank} ${t.name} ${t.pts} pts`).join(" | ") || "بدون بازیکن"));
    }
    if (db.event && db.event.status === "running" && now() >= db.event.endsAt) finishEvent();
  } catch (e) {
    console.error("housekeeping", e.message);
  }
}
const WD_MIN = Number(process.env.MIN_WITHDRAW || 0.5);
const WD_FEE = Number(process.env.WITHDRAW_FEE || 0.05);
const WD_AUTO_MAX = Number(process.env.AUTO_WITHDRAW_MAX || 20);
let payout = null;
async function initPayout() {
  if (!process.env.TREASURY_MNEMONIC) {
    console.warn("Auto-withdraw OFF (TREASURY_MNEMONIC empty) - admin must pay manually");
    return;
  }
  try {
    const createPayout = await loadPayoutModule();
    if (!createPayout) return;
    payout = await createPayout({ mnemonic: process.env.TREASURY_MNEMONIC, treasury: TREASURY, tonapi: TONAPI, apiKey: process.env.TONAPI_KEY });
    console.log("Auto-withdraw ON, wallet", payout.address.toString({ bounceable: false }));
  } catch (e) {
    console.error("Auto-withdraw OFF:", e.message);
    payout = null;
  }
}
function setWd(id, patch) {
  const db = loadDB();
  const w = db.withdraws.find((x) => x.id === id);
  if (w) {
    Object.assign(w, patch);
    saveDB(db);
  }
  return w;
}
function tell(uid, text) {
  if (BOT_TOKEN && String(uid).startsWith("tg_"))
    fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: String(uid).slice(3), text }) }).catch(() => {
    });
}
let paying = false;
async function processWithdraws() {
  if (!payout || paying) return;
  paying = true;
  try {
    const db = loadDB();

    // Unstick old sending/check items so the queue never freezes forever
    for (const w2 of db.withdraws) {
      if (w2.status === "sending" && w2.startedAt && now() - w2.startedAt > 120_000) {
        w2.status = "pending";
        w2.lastError = "sending timeout — retry";
        w2.tries = (w2.tries || 0) + 1;
        console.warn("unstick sending", w2.id);
      }
      if (w2.status === "check" && w2.startedAt && now() - w2.startedAt > 180_000) {
        // After 3 min in check, retry or fail
        const tries = (w2.tries || 0) + 1;
        w2.status = tries >= 5 ? "failed" : "pending";
        w2.tries = tries;
        w2.lastError = (w2.lastError || "") + " | check timeout";
        console.warn("unstick check", w2.id, "tries", tries);
      }
    }
    saveDB(db);

    // Still actively sending (fresh) — wait
    if (db.withdraws.some((w2) => w2.status === "sending" && w2.startedAt && now() - w2.startedAt < 120_000)) return;
    if (db.withdraws.some((w2) => w2.status === "broadcast" && w2.sentAt && now() - w2.sentAt < 90_000)) return;

    const w = db.withdraws
      .slice()
      .reverse()
      .find((x) =>
        x.status === "pending" &&
        x.amount <= WD_AUTO_MAX &&
        (!x.nextTryAt || x.nextTryAt <= now())
      );
    if (!w) return;

    const amt = +(w.amount - WD_FEE).toFixed(9);
    if (!(amt > 0)) {
      setWd(w.id, { status: "failed", lastError: "amount below fee" });
      return;
    }

    let bal = 0;
    try {
      bal = await payout.balance();
    } catch (e) {
      console.warn("treasury balance check failed", e.message);
      try {
        const alt = await readTreasuryTon();
        if (alt.ton != null) bal = alt.ton;
        else {
          console.warn("no balance source — skip withdraw for now");
          return;
        }
      } catch {
        return;
      }
    }
    if (bal < amt + 0.05) {
      console.warn("treasury balance too low for withdraw", w.id, "need", amt, "have", bal);
      setWd(w.id, { lastError: "treasury low: have " + bal.toFixed(4) + " need " + amt });
      return;
    }

    await ensureTonCore();
    const to = parseAddress(w.toAddress);
    if (!to) {
      setWd(w.id, { status: "failed", lastError: "invalid toAddress" });
      // refund user
      try { move(w.userId, w.amount, "withdraw_refund"); } catch {}
      tell(w.userId, "❌ Withdrawal failed: invalid address. Balance refunded.");
      return;
    }

    setWd(w.id, { status: "sending", startedAt: now() });
    try {
      const r = await payout.send(to, amt, "Espalls withdraw");
      setWd(w.id, {
        status: r.confirmed ? "sent" : "broadcast",
        sentAmount: amt,
        seqno: r.seqno,
        sentAt: now()
      });
      console.log("withdraw sent", w.id, amt, "->", w.toAddress);
      tell(w.userId, `✅ Withdrawal sent: ${amt} TON`);
    } catch (e) {
      console.error("withdraw error", w.id, e.message);
      const tries = (w.tries || 0) + 1;
      // Only permanent fail on bad address / impossible amount — never on network
      if (e.definite && /invalid toAddress|amount below fee/i.test(String(e.message))) {
        setWd(w.id, { status: "failed", tries, lastError: e.message });
        try { move(w.userId, w.amount, "withdraw_refund"); } catch {}
        tell(w.userId, `❌ Withdrawal failed. Balance refunded.`);
      } else {
        // always keep pending for auto-retry (fully automatic)
        setWd(w.id, {
          status: "pending",
          tries,
          lastError: e.message,
          startedAt: null,
          nextTryAt: now() + Math.min(60_000, 3000 * tries)
        });
        console.warn("withdraw will auto-retry", w.id, "try", tries);
      }
    }
  } catch (e) {
    console.error("processWithdraws", e.message);
  } finally {
    paying = false;
  }
}
function codeFromUid(uid) {
  const hash = crypto.createHash("sha256").update("espalls-dep:" + String(uid)).digest();
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c = "";
  for (let i = 0; i < 6; i++) c += chars[hash[i] % chars.length];
  return c;
}
function codeFor(db, uid) {
  db.users[uid] ||= { name: uid, created: now() };
  // Prefer existing stored code (old random codes still work)
  let c = db.users[uid].depositCode ? String(db.users[uid].depositCode).toUpperCase() : null;
  if (!c) {
    c = codeFromUid(uid);
    // rare collision: append variation
    let n = 0;
    while (db.depositCodes[c] && db.depositCodes[c].userId !== uid && n < 10) {
      c = codeFromUid(uid + ":" + (++n));
    }
  }
  db.users[uid].depositCode = c;
  db.depositCodes[c] = { userId: uid, created: db.users[uid].created || now() };
  return c;
}

function normAddr(a) {
  try {
    const addr = parseAddress(a);
    if (!addr) return "";
    // Always compare as raw lowercase so UQ/EQ/0: forms match
    return addr.toRawString().toLowerCase();
  } catch {
    return String(a || "")
      .toLowerCase()
      .replace(/^address</, "")
      .replace(/>$/, "")
      .trim();
  }
}
function findOwnerBySender(db, from) {
  const raw = normAddr(from);
  if (!raw) return null;

  // Direct lookup
  if (db.walletToUser && db.walletToUser[raw]) return db.walletToUser[raw];

  // Compare every stored key after normalizing (handles UQ vs EQ vs raw)
  for (const [k, uid] of Object.entries(db.walletToUser || {})) {
    if (normAddr(k) === raw) return uid;
  }

  // Fallback: scan wallets map (uid -> display address)
  for (const [uid, addr] of Object.entries(db.wallets || {})) {
    if (normAddr(addr) === raw) return uid;
  }
  return null;
}

function extractComment(msg = {}) {
  const candidates = [
    msg.decoded_body?.text,
    msg.decoded_body?.comment,
    msg.decoded_body?.message,
    msg.decoded_comment,
    msg.comment,
    msg.message,
    msg.message_content?.decoded?.comment,
    msg.message_content?.decoded?.text,
    msg.in_msg?.message,
  ];
  for (const c of candidates) {
    if (c != null && String(c).trim()) return String(c).trim();
  }
  const raw = msg.raw_body || msg.body || msg.message_content?.body;
  if (typeof raw === "string" && raw.length > 4) {
    try {
      const buf = Buffer.from(raw, "base64");
      if (buf.length >= 5 && buf.readUInt32BE(0) === 0) {
        const t = buf.slice(4).toString("utf8").replace(/\0/g, "").trim();
        if (t) return t;
      }
    } catch {}
  }
  return "";
}

function findOwnerByComment(db, text) {
  const up = String(text || "").toUpperCase();
  if (!up) return null;
  if (db.depositCodes[up]?.userId) return db.depositCodes[up].userId;
  const tokens = up.match(/[A-Z0-9]{4,8}/g) || [];
  for (const t of tokens) {
    if (db.depositCodes[t]?.userId) return db.depositCodes[t].userId;
  }
  return null;
}

async function tonFetch(url, headers = {}) {
  const h = { Accept: "application/json", ...headers };
  if (process.env.TONAPI_KEY) h.Authorization = `Bearer ${process.env.TONAPI_KEY}`;
  const r = await fetch(url, { headers: h });
  return r;
}

// Fetch recent incoming transfers without requiring API key
async function fetchIncoming() {
  const items = [];
  // 1) tonapi events (best comments)
  try {
    const r = await tonFetch(`${TONAPI}/accounts/${TREASURY}/events?limit=30`);
    if (r.status === 429) return { items, rateLimited: true };
    if (r.ok) {
      const j = await r.json();
      for (const ev of j.events || []) {
        for (const act of ev.actions || []) {
          const t = act.TonTransfer;
          if (!t || !(Number(t.amount) > 0)) continue;
          const txHash = (act.base_transactions && act.base_transactions[0]) || ev.event_id;
          items.push({
            hash: String(txHash),
            ton: Number(t.amount) / 1e9,
            comment: String(t.comment || "").trim(),
            from: t.sender?.address || t.sender || ""
          });
        }
      }
    }
  } catch (e) {
    console.warn("events fetch", e.message);
  }

  if (items.length) return { items, rateLimited: false };

  // 2) tonapi transactions
  try {
    const r = await tonFetch(`${TONAPI}/blockchain/accounts/${TREASURY}/transactions?limit=30`);
    if (r.status === 429) return { items, rateLimited: true };
    if (r.ok) {
      const txs = (await r.json()).transactions || [];
      for (const tx of txs) {
        const m = tx.in_msg;
        if (!m || !m.source) continue;
        if (m.bounced) continue;
        const nano = BigInt(m.value || 0);
        if (nano <= 0n) continue;
        items.push({
          hash: String(tx.hash),
          ton: Number(nano) / 1e9,
          comment: extractComment(m),
          from: m.source?.address || m.source || ""
        });
      }
    }
  } catch (e) {
    console.warn("tx fetch", e.message);
  }

  if (items.length) return { items, rateLimited: false };

  // 3) toncenter public (no key) — last resort
  try {
    const url =
      "https://toncenter.com/api/v2/getTransactions?address=" +
      encodeURIComponent(TREASURY) +
      "&limit=30";
    const r = await fetch(url);
    if (r.ok) {
      const j = await r.json();
      for (const tx of j.result || []) {
        const inMsg = tx.in_msg || {};
        const val = Number(inMsg.value || 0);
        if (!(val > 0)) continue;
        let comment = "";
        try {
          const msg = inMsg.message || inMsg.msg_data?.text || "";
          comment = String(msg || "").trim();
          if (!comment && inMsg.msg_data?.body) {
            // body sometimes base64
            comment = extractComment({ raw_body: inMsg.msg_data.body });
          }
        } catch {}
        items.push({
          hash: String(tx.transaction_id?.hash || tx.transaction_id?.lt || Math.random()),
          ton: val / 1e9,
          comment,
          from: inMsg.source || ""
        });
      }
    }
  } catch (e) {
    console.warn("toncenter fetch", e.message);
  }

  return { items, rateLimited: false };
}

async function readTreasuryTon() {
  // try tonapi
  try {
    const r = await tonFetch(`${TONAPI}/accounts/${TREASURY}`);
    if (r.ok) {
      const j = await r.json();
      return { ton: Number(j.balance || 0) / 1e9, err: null };
    }
    if (r.status === 429) {
      // fall through
    }
  } catch {}
  // toncenter public
  try {
    const r = await fetch(
      "https://toncenter.com/api/v2/getAddressBalance?address=" + encodeURIComponent(TREASURY)
    );
    const j = await r.json();
    if (j.ok || j.result != null) return { ton: Number(j.result || 0) / 1e9, err: null };
  } catch (e) {
    return { ton: null, err: e.message };
  }
  return { ton: null, err: "balance unavailable" };
}

let scanning = false;
let scanBackoffUntil = 0;
async function scanDeposits() {
  if (scanning) return false;
  if (Date.now() < scanBackoffUntil) return false;

  scanning = true;
  try {
    const { items, rateLimited } = await fetchIncoming();
    if (rateLimited) {
      scanBackoffUntil = Date.now() + 60_000;
      console.warn("scanDeposits rate limited — backoff 60s");
      return false;
    }

    const db = loadDB();
    db.processedTx ||= {};
    db.depositCodes ||= {};
    db.unmatched ||= [];
    db.users ||= {};
    db.balances ||= {};

    // Rebuild FULL code map:
    // 1) stored codes  2) deterministic codes for every known user
    for (const [uid, u] of Object.entries(db.users)) {
      if (u?.depositCode) {
        db.depositCodes[String(u.depositCode).toUpperCase()] = { userId: uid };
      }
      try {
        const det = codeFromUid(uid);
        db.depositCodes[det] = { userId: uid };
        // keep stored code if any, else set deterministic
        if (!u.depositCode) {
          u.depositCode = det;
        }
      } catch {}
    }

    const done = [];
    const seen = new Set();

    for (const it of items) {
      const key = String(it.hash || "");
      if (!key || seen.has(key)) continue;
      seen.add(key);

      // already credited
      if (db.processedTx[key]?.userId) continue;

      let owner =
        findOwnerByComment(db, it.comment) || findOwnerBySender(db, it.from);

      // Extra: raw comment exact / trimmed tokens against ALL codes
      if (!owner && it.comment) {
        const up = String(it.comment).toUpperCase().replace(/[^A-Z0-9]/g, " ");
        for (const tok of up.split(/\s+/).filter(Boolean)) {
          if (db.depositCodes[tok]?.userId) {
            owner = db.depositCodes[tok].userId;
            break;
          }
        }
      }

      if (!owner) {
        const already = (db.unmatched || []).some((u) => u.hash === key);
        // do NOT freeze forever — mark unmatched but allow later credit if code appears
        db.processedTx[key] = {
          unmatched: true,
          ton: it.ton,
          at: now(),
          comment: it.comment || ""
        };
        if (!already) {
          db.unmatched.push({
            hash: key,
            from: it.from,
            ton: it.ton,
            comment: it.comment || "",
            at: now()
          });
          if (db.unmatched.length > 300) db.unmatched = db.unmatched.slice(-200);
        }
        console.log("unmatched deposit", it.ton, "comment=", JSON.stringify(it.comment || ""), "from=", String(it.from || "").slice(0, 20));
        continue;
      }

      // credit
      db.balances[owner] = +((db.balances[owner] || 0) + Number(it.ton)).toFixed(9);
      db.processedTx[key] = {
        userId: owner,
        ton: it.ton,
        at: now(),
        comment: it.comment || ""
      };
      db.unmatched = (db.unmatched || []).filter((u) => u.hash !== key);
      done.push({ owner, ton: it.ton, comment: it.comment || "" });
    }

    saveDB(db);

    for (const d of done) {
      console.log("deposit credited", d.owner, d.ton);
      if (BOT_TOKEN && d.owner.startsWith("tg_")) {
        fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: d.owner.slice(3),
            text: `✅ Deposit received: +${d.ton} GRAM`
          })
        }).catch(() => {});
      }
    }
    return true;
  } catch (e) {
    console.error("scanDeposits", e.message);
    return false;
  } finally {
    scanning = false;
  }
}


function broadcast() {
  const data = `data: ${JSON.stringify(view())}\n\n`;
  for (const res of [...watchers]) {
    try { res.write(data); } catch { watchers.delete(res); }
  }
}

// patch phase changes to broadcast — wrap later callbacks already call view via poll
const _origStart = startCountdown;
// keep simple: interval already? add light poll broadcast
setInterval(() => {
  if (watchers.size) broadcast();
}, 1000);

app.get("/api/me", authUser, (req, res) => {
  const db = loadDB();
  db.users[req.uid] ||= { name: req.uname, created: now() };
  db.users[req.uid].name = req.uname;
  if (db.balances[req.uid] == null) db.balances[req.uid] = 0;
  saveDB(db);
  const ban = banInfo(req.uid);
  res.json({
    ok: true,
    userId: req.uid,
    admin: adminIds().includes(req.uid),
    balance: db.balances[req.uid],
    banned: !!ban,
    banReason: ban?.reason || null,
    supportUrl: process.env.SUPPORT_URL || "https://t.me/",
    wallet: db.wallets?.[req.uid] || null,
    withdraw: {
      open: db.config.withdrawOpen,
      min: db.config.withdrawMin,
      max: db.config.withdrawMax,
      fee: WD_FEE,
      autoMax: WD_AUTO_MAX,
      auto: !!payout
    }
  });
});

app.get("/api/arena", (req, res) => {
  res.json(view());
});
app.get("/api/arena/state", (req, res) => {
  res.json(view());
});

app.get("/api/arena/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify(view())}\n\n`);
  watchers.add(res);
  req.on("close", () => watchers.delete(res));
});

app.post("/api/arena/join", authUser, (req, res) => {
  try {
    if (isBanned(req.uid)) return res.status(403).json({ error: "banned", banned: true });
    const v = join(req.uid, req.uname, req.body?.amount, req.photo);
    broadcast();
    res.json({ ok: true, state: v, balance: balanceOf(req.uid) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post("/api/arena/leave", authUser, (req, res) => {
  try {
    const v = leave(req.uid);
    broadcast();
    res.json({ ok: true, state: v, balance: balanceOf(req.uid) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get("/api/leaderboard", (req, res) => {
  const db = loadDB();
  const period = ensureLbPeriod(db);
  const m = period.id;
  const board = db.lb[m] || {};
  const all = rankTop(board, 1e5);
  const u = verifyInitData(req.headers["x-tg-init"]);
  const me = u
    ? all.find((x) => x.uid === "tg_" + u.id)
    : ALLOW_INSECURE
      ? all.find((x) => x.uid === req.headers["x-user-id"])
      : null;
  res.json({
    month: period.label, // keep field for old clients
    period: {
      id: period.id,
      label: period.label,
      days: period.days || lbDays(),
      startedAt: period.startedAt,
      endsAt: period.endsAt,
      remainingMs: Math.max(0, period.endsAt - now())
    },
    top: all.slice(0, 100).map(({ rank, uid, name, pts }) => ({
      rank,
      name: maskName(name),
      pts,
      photo: board[uid]?.photo || null
    })),
    me: me ? { rank: me.rank, pts: me.pts } : null
  });
});


function depositInfo(req, res) {
  const db = loadDB();
  const code = codeFor(db, req.uid);
  saveDB(db);
  res.json({ ok: true, code, memo: code, address: TREASURY, minDeposit: MIN_DEPOSIT });
}
app.post("/api/deposit/info", authUser, depositInfo);
app.post("/api/deposit/code", authUser, depositInfo);
app.post("/api/deposit/sync", authUser, async (req, res) => {
  // unlock previous unmatched so scanner can credit if code now known
  try {
    const db = loadDB();
    let n = 0;
    for (const [k, v] of Object.entries(db.processedTx || {})) {
      if (v && v.unmatched && !v.userId) {
        delete db.processedTx[k];
        n++;
      }
    }
    if (n) saveDB(db);
  } catch {}
  const ok = await scanDeposits();
  res.json({ ok, balance: balanceOf(req.uid), error: ok ? void 0 : "chain lookup failed" });
});
app.post("/api/withdraw", authUser, async (req, res) => {
  if (isBanned(req.uid)) return res.status(403).json({ error: "banned", banned: true });
  const { amount, toAddress, walletAddress } = req.body || {};
  const amt = Math.round(Number(amount) * 1e9) / 1e9;
  await ensureTonCore();
  const addr = parseAddress(toAddress || walletAddress);
  if (!addr || !(amt > 0)) return res.status(400).json({ error: "Invalid address or amount" });
  const wc = loadDB().config;
  if (!wc.withdrawOpen) return res.status(400).json({ error: "Withdrawals are temporarily closed" });
  if (amt < wc.withdrawMin) return res.status(400).json({ error: `Minimum withdraw is ${wc.withdrawMin}` });
  if (amt > wc.withdrawMax) return res.status(400).json({ error: `Maximum withdraw is ${wc.withdrawMax}` });
  const db0 = loadDB();
  if (db0.withdraws.some((w) => w.userId === req.uid && ["pending", "sending", "check"].includes(w.status)))
    return res.status(400).json({ error: "You already have a withdrawal in progress" });
  try {
    move(req.uid, -amt, "withdraw");
    const db = loadDB();
    const item = { id: "wd_" + now() + "_" + crypto.randomBytes(3).toString("hex"), userId: req.uid, amount: amt, toAddress: addr.toString({ bounceable: false }), status: "pending", created: now() };
    db.withdraws.unshift(item);
    saveDB(db);
    setTimeout(processWithdraws, 50);
    res.json({ ok: true, request: item, balance: balanceOf(req.uid), auto: !!payout && amt <= WD_AUTO_MAX });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.get("/api/withdraws", authUser, (req, res) => res.json({ items: loadDB().withdraws.filter((w) => w.userId === req.uid).slice(0, 5).map(({ id, amount, status, created, sentAmount }) => ({ id, amount, status, created, sentAmount })) }));
app.get("/api/admin/arena", authAdmin, (req, res) => {
  res.json({
    open: isOpen(),
    alwaysOpen: S.alwaysOpen,
    countdownSec: S.countdownSec,
    phase: S.phase,
    roundNo: S.roundNo,
    players: S.entries.length,
    pot: pot(),
    botEnabled: S.botOn,
    botAmount: S.botAmount,
    botUnlimited: S.botUnlimited,
    history: S.hist.slice(0, 10),
    config: loadDB().config
  });
});
app.post("/api/admin/arena/settings", authAdmin, (req, res) => {
  const d = req.body || {};
  if (d.countdownSeconds != null) {
    const sec = Math.round(Number(d.countdownSeconds));
    if (sec >= 5 && sec <= 3600) S.countdownSec = sec;
  }
  if (d.botEnabled != null) S.botOn = !!d.botEnabled;
  if (d.botAmount != null) S.botAmount = Math.max(0.01, Number(d.botAmount) || 0.01);
  if (d.botUnlimited != null) S.botUnlimited = !!d.botUnlimited;
  if (d.alwaysOpen != null) S.alwaysOpen = !!d.alwaysOpen;
  const db = loadDB();
  if (d.commissionArena != null) db.config.commissionArena = Number(d.commissionArena);
  if (d.arenaMinBet != null) db.config.arenaMinBet = Math.max(0.01, Number(d.arenaMinBet));
  if (d.arenaMaxBet != null) db.config.arenaMaxBet = Number(d.arenaMaxBet);
  if (d.botEnabled != null) db.config.botEnabled = S.botOn;
  if (d.botAmount != null) db.config.botAmount = S.botAmount;
  saveDB(db);
  maybeBot();
  res.json({ ok: true, state: view() });
});
app.post("/api/admin/credit", authAdmin, (req, res) => {
  let { userId, amount } = req.body || {};
  if (!userId || !Number.isFinite(Number(amount))) return res.status(400).json({ error: "bad" });
  userId = String(userId).trim();
  if (/^\d+$/.test(userId)) userId = "tg_" + userId;
  if (!userId.startsWith("tg_")) userId = "tg_" + userId;
  const amt = Number(amount);
  try {
    move(userId, amt, amt >= 0 ? "admin_credit" : "admin_debit");
    res.json({ ok: true, userId, balance: balanceOf(userId) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post("/api/admin/bonus", authAdmin, (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount > 0)) return res.status(400).json({ error: "amount must be > 0" });
  const db = loadDB();
  const ids = new Set([...Object.keys(db.balances || {}), ...Object.keys(db.users || {})]);
  let n = 0;
  for (const uid of ids) {
    if (!String(uid).startsWith("tg_")) continue;
    db.balances[uid] = +((db.balances[uid] || 0) + amount).toFixed(9);
    n++;
  }
  saveDB(db);
  note("bonus", `بونوس همگانی ${amount} به ${n} کاربر`);
  res.json({ ok: true, users: n, amount });
});

app.post("/api/admin/zero-all", authAdmin, (req, res) => {
  const db = loadDB();
  let n = 0;
  for (const uid of Object.keys(db.balances || {})) {
    if (!String(uid).startsWith("tg_")) continue;
    if ((db.balances[uid] || 0) !== 0) {
      db.balances[uid] = 0;
      n++;
    }
  }
  saveDB(db);
  res.json({ ok: true, users: n });
});
app.post("/api/admin/debit-all", authAdmin, (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount > 0)) return res.status(400).json({ error: "amount must be > 0" });
  const db = loadDB();
  let n = 0;
  for (const uid of Object.keys(db.balances || {})) {
    if (!String(uid).startsWith("tg_")) continue;
    const cur = db.balances[uid] || 0;
    if (cur <= 0) continue;
    db.balances[uid] = +Math.max(0, cur - amount).toFixed(9);
    n++;
  }
  saveDB(db);
  res.json({ ok: true, users: n, amount });
});
app.post("/api/admin/bonus-players", authAdmin, (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount > 0)) return res.status(400).json({ error: "amount must be > 0" });
  const db = loadDB();
  let n = 0;
  for (const [uid, u] of Object.entries(db.users || {})) {
    if (!String(uid).startsWith("tg_")) continue;
    const played = Number(u?.played || 0);
    // also check leaderboard history
    let lbPlayed = 0;
    for (const board of Object.values(db.lb || {})) {
      if (board[uid]?.played) lbPlayed += board[uid].played;
    }
    if (played < 1 && lbPlayed < 1) continue;
    db.balances[uid] = +((db.balances[uid] || 0) + amount).toFixed(9);
    n++;
  }
  saveDB(db);
  res.json({ ok: true, users: n, amount });
});
app.post("/api/admin/wipe-db", authAdmin, (req, res) => {
  if (req.body?.confirm !== "WIPE") return res.status(400).json({ error: "confirm must be WIPE" });
  const init = {
    balances: {},
    users: {},
    processedTx: {},
    withdraws: [],
    depositCodes: {},
    arena_rounds: [],
    unmatched: [],
    lb: {},
    lbClosed: {},
    notes: [],
    config: {
      commissionArena: 5,
      arenaMinBet: 0.01,
      arenaMaxBet: 50,
      botEnabled: S.botOn,
      botAmount: S.botAmount
    }
  };
  saveDB(init);
  S.entries = [];
  S.phase = "WAITING";
  S.hist = [];
  S.played = 0;
  S.roundNo = 1;
  newSeed();
  maybeBot();
  res.json({ ok: true, wiped: true });
});



app.post("/api/wallet/connect", authUser, (req, res) => {
  const db = loadDB();
  db.wallets ||= {};
  db.walletToUser ||= {};
  const address = req.body?.address ? String(req.body.address) : null;
  // clear previous binding for this user (all possible norm forms)
  const prev = db.wallets[req.uid];
  if (prev) {
    const prevRaw = normAddr(prev);
    if (db.walletToUser[prevRaw] === req.uid) delete db.walletToUser[prevRaw];
    // also drop any stale keys that normalize to the same address
    for (const [k, uid] of Object.entries(db.walletToUser)) {
      if (uid === req.uid && normAddr(k) === prevRaw) delete db.walletToUser[k];
    }
  }
  if (!address) {
    delete db.wallets[req.uid];
    saveDB(db);
    return res.json({ ok: true, address: null });
  }
  const raw = normAddr(address);
  if (!raw) return res.status(400).json({ error: "invalid address" });
  // if another user has this wallet, reassign
  db.walletToUser[raw] = req.uid;
  // also store the original form so display stays stable
  db.wallets[req.uid] = address;
  saveDB(db);
  // Immediately try to credit any pending unmatched deposits from this wallet
  setTimeout(() => scanDeposits().catch(() => {}), 500);
  // try to credit any recent unmatched from this sender
  let credited = 0;
  db.unmatched = (db.unmatched || []).filter((u) => {
    if (normAddr(u.from) !== raw) return true;
    if (u.hash && db.processedTx[u.hash]?.userId) return false;
    db.balances[req.uid] = +((db.balances[req.uid] || 0) + Number(u.ton || 0)).toFixed(9);
    if (u.hash) db.processedTx[u.hash] = { userId: req.uid, ton: u.ton, at: now(), via: "wallet-bind" };
    credited += 1;
    console.log("deposit credited via wallet bind", req.uid, u.ton);
    return false;
  });
  saveDB(db);
  res.json({ ok: true, address, credited, balance: db.balances[req.uid] || 0 });
});

app.post("/api/admin/rescan-deposits", authAdmin, async (req, res) => {
  // clear unmatched locks so scanner retries everything
  const db = loadDB();
  let cleared = 0;
  for (const [k, v] of Object.entries(db.processedTx || {})) {
    if (v && v.unmatched && !v.userId) {
      delete db.processedTx[k];
      cleared++;
    }
  }
  saveDB(db);
  const ok = await scanDeposits();
  const db2 = loadDB();
  res.json({
    ok,
    cleared,
    unmatched: (db2.unmatched || []).slice(-20).reverse(),
    depositCodes: Object.keys(db2.depositCodes || {}).length
  });
});

app.post("/api/admin/unmatched/credit", authAdmin, (req, res) => {
  const hash = String(req.body?.hash || "").trim();
  const userId = String(req.body?.userId || "").trim();
  if (!hash || !userId) return res.status(400).json({ error: "hash and userId required" });
  const db = loadDB();
  const item = (db.unmatched || []).find((u) => u.hash === hash);
  if (!item) return res.status(404).json({ error: "unmatched not found" });
  if (db.processedTx[hash]?.userId) return res.status(400).json({ error: "already credited" });
  db.balances[userId] = +((db.balances[userId] || 0) + Number(item.ton || 0)).toFixed(9);
  db.processedTx[hash] = { userId, ton: item.ton, at: now(), via: "admin-unmatched" };
  db.unmatched = db.unmatched.filter((u) => u.hash !== hash);
  saveDB(db);
  note("deposit", "Manual match " + item.ton + " -> " + userId);
  res.json({ ok: true, userId, ton: item.ton, balance: db.balances[userId] });
});

app.post("/api/admin/ban", authAdmin, (req, res) => {
  const userId = String(req.body?.userId || "").trim();
  const ban = !!req.body?.ban;
  const reason = String(req.body?.reason || "Violation of community rules").slice(0, 200);
  if (!userId) return res.status(400).json({ error: "userId required" });
  // Never allow banning admin accounts
  if (ban && adminIds().includes(userId)) {
    return res.status(400).json({ error: "Cannot ban admin account" });
  }
  const db = loadDB();
  db.bans ||= {};
  db.wallets ||= {};
  db.walletToUser ||= {};
  // Rebuild deposit code index from users (survives partial data loss)
  for (const [uid, u] of Object.entries(db.users || {})) {
    if (u && u.depositCode) {
      db.depositCodes[String(u.depositCode).toUpperCase()] = { userId: uid, created: u.created || now() };
    }
  }
  for (const [raw, uid] of Object.entries(db.walletToUser || {})) {
    if (uid && !db.wallets[uid]) db.wallets[uid] = raw;
  }
  // If this user is admin, force-clear any existing ban
  if (adminIds().includes(userId)) {
    delete db.bans[userId];
    saveDB(db);
    return res.json({ ok: true, userId, banned: false, reason: null, note: "admin cannot be banned" });
  }
  if (ban) {
    db.bans[userId] = { reason, at: now(), by: "admin" };
    note("ban", "Banned " + userId + " — " + reason);
  } else {
    delete db.bans[userId];
    note("unban", "Unbanned " + userId);
  }
  saveDB(db);
  res.json({ ok: true, userId, banned: ban, reason: ban ? reason : null });
});

app.get("/api/admin/users", authAdmin, (req, res) => {
  const db = loadDB();
  db.bans ||= {};
  db.wallets ||= {};
  db.walletToUser ||= {};
  // Rebuild deposit code index from users (survives partial data loss)
  for (const [uid, u] of Object.entries(db.users || {})) {
    if (u && u.depositCode) {
      db.depositCodes[String(u.depositCode).toUpperCase()] = { userId: uid, created: u.created || now() };
    }
  }
  for (const [raw, uid] of Object.entries(db.walletToUser || {})) {
    if (uid && !db.wallets[uid]) db.wallets[uid] = raw;
  }
  const items = Object.keys(db.users || {}).map((uid) => ({
    userId: uid,
    name: db.users[uid]?.name || uid,
    balance: db.balances[uid] || 0,
    depositCode: db.users[uid]?.depositCode || null,
    banned: !!db.bans[uid],
    banReason: db.bans[uid]?.reason || null
  })).sort((a, b) => b.balance - a.balance).slice(0, 200);
  res.json({ items, unmatched: (db.unmatched || []).slice(-30).reverse() });
});
app.get("/api/admin/dashboard", authAdmin, async (req, res) => {
  const db = loadDB(), ev = db.event;
  const period = ensureLbPeriod(db);
  const m = req.query.month && db.lb[req.query.month] ? req.query.month : period.id;
  const totalUserBalances = Object.values(db.balances || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  const balInfo = await readTreasuryTon();
  const treasuryTon = balInfo.ton;
  const treasuryErr = balInfo.err;

  const q = ev ? qualifiedOf(ev) : [];
  const periodMeta = m === period.id
    ? period
    : { id: m, label: db.lbClosed[m]?.label || m, days: db.lbClosed[m]?.days, startedAt: db.lbClosed[m]?.startedAt, endsAt: db.lbClosed[m]?.endsAt };

  res.json({
    now: now(),
    treasury: {
      address: TREASURY,
      onChainTon: treasuryTon,
      totalUserBalances: +totalUserBalances.toFixed(9),
      difference: treasuryTon == null ? null : +(treasuryTon - totalUserBalances).toFixed(9),
      error: treasuryErr,
      hasTonApiKey: !!process.env.TONAPI_KEY
    },
    config: {
      commissionArena: db.config.commissionArena,
      arenaMinBet: db.config.arenaMinBet,
      arenaMaxBet: db.config.arenaMaxBet,
      countdownSec: S.countdownSec,
      botEnabled: S.botOn,
      botAmount: S.botAmount,
      withdrawOpen: db.config.withdrawOpen,
      withdrawMin: db.config.withdrawMin,
      withdrawMax: db.config.withdrawMax,
      withdrawFee: WD_FEE,
      autoMax: WD_AUTO_MAX,
      autoWithdraw: !!payout,
      lbDays: lbDays(),
      lbCurrent: period
    },
    notes: db.notes.slice(0, 40),
    withdraws: db.withdraws.slice(0, 100),
    leaderboard: {
      month: periodMeta.label || m,
      periodId: m,
      period: periodMeta,
      days: lbDays(),
      months: Object.keys(db.lb).sort().reverse(),
      top: rankTop(db.lb[m], 100)
    },
    leaderboardResults: Object.values(db.lbClosed).sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0)),
    event: ev ? {
      id: ev.id,
      status: ev.status,
      startedAt: ev.startedAt,
      endsAt: ev.endsAt,
      minRounds: ev.minRounds,
      lotteryMin: ev.lotteryMin,
      participants: Object.keys(ev.users).length,
      qualified: q,
      result: ev.result
    } : null,
    eventHistory: db.eventHistory.slice(0, 20)
  });
});
app.post("/api/admin/config", authAdmin, (req, res) => {
  const d = req.body || {}, db = loadDB(), c = db.config;
  const num = (v, lo, hi) => {
    v = Number(v);
    return Number.isFinite(v) && v >= lo && v <= hi ? v : void 0;
  };
  const set = (k, v, lo, hi) => {
    if (v == null) return true;
    const x = num(v, lo, hi);
    if (x == null) return false;
    c[k] = x;
    return true;
  };
  const ok = set("commissionArena", d.commissionArena, 0, 50) && set("arenaMinBet", d.arenaMinBet, 0.01, 1e5) && set("arenaMaxBet", d.arenaMaxBet, 0.01, 1e5) && set("withdrawMin", d.withdrawMin, 0.01, 1e9) && set("withdrawMax", d.withdrawMax, 0.01, 1e9) && set("lbDays", d.lbDays, 1, 365);
  if (!ok) return res.status(400).json({ error: "Invalid value" });
  if (d.withdrawOpen != null) c.withdrawOpen = !!d.withdrawOpen;
  if (c.withdrawMax < c.withdrawMin) return res.status(400).json({ error: "Max withdraw is below min" });
  if (c.arenaMaxBet < c.arenaMinBet) return res.status(400).json({ error: "Max bet is below min bet" });
  if (d.countdownSec != null) {
    const sec = Math.round(Number(d.countdownSec));
    if (sec >= 5 && sec <= 3600) S.countdownSec = sec;
  }
  if (d.botEnabled != null) {
    S.botOn = !!d.botEnabled;
    c.botEnabled = S.botOn;
  }
  if (d.botAmount != null) {
    S.botAmount = Math.max(0.01, Number(d.botAmount) || 0.01);
    c.botAmount = S.botAmount;
  }
  // Apply new period length to current open period end time
  if (d.lbDays != null) {
    const p = ensureLbPeriod(db);
    p.days = lbDays();
    p.endsAt = p.startedAt + p.days * 864e5;
    c.lbCurrent = p;
  }
  saveDB(db);
  maybeBot();
  res.json({ ok: true, botEnabled: S.botOn, botAmount: S.botAmount, lbDays: lbDays(), lbCurrent: db.config.lbCurrent });
});
// Force-close current leaderboard and start a new period now
app.post("/api/admin/leaderboard/rotate", authAdmin, (req, res) => {
  const db = loadDB();
  if (req.body?.days != null) {
    const d = Math.floor(Number(req.body.days));
    if (Number.isFinite(d) && d >= 1 && d <= 365) db.config.lbDays = d;
  }
  const next = rotateLbPeriod(db, "admin");
  res.json({
    ok: true,
    closed: Object.values(db.lbClosed).slice(-1)[0] || null,
    current: { ...next, label: periodLabel(next.startedAt, next.days || lbDays()) },
    lbDays: lbDays()
  });
});
app.post("/api/admin/event", authAdmin, (req, res) => {
  const a = req.body?.action, db = loadDB();
  if (a === "draw") {
    if (!db.event || db.event.status !== "running") return res.status(400).json({ error: "Event is not running" });
    finishEvent();
    return res.json({ ok: true });
  }
  if (a === "restart") {
    if (db.event) {
      const q = qualifiedOf(db.event);
      db.eventHistory.unshift({ id: db.event.id, startedAt: db.event.startedAt, endedAt: db.event.finishedAt || now(), status: db.event.status, qualified: q.length, result: db.event.result });
    }
    newEvent(db, (db.event?.id || 0) + 1, req.body || {});
    saveDB(db);
    return res.json({ ok: true });
  }
  res.status(400).json({ error: "unknown action" });
});
app.post("/api/admin/notes/read", authAdmin, (req, res) => {
  const db = loadDB();
  db.notes.forEach((n) => {
    n.read = true;
  });
  saveDB(db);
  res.json({ ok: true });
});
app.get("/api/admin/withdraws", authAdmin, (req, res) => res.json({ auto: !!payout, items: loadDB().withdraws.slice(0, 200) }));
app.post("/api/admin/withdraws/:id", authAdmin, async (req, res) => {
  const db = loadDB();
  const w = db.withdraws.find((x) => x.id === req.params.id);
  if (!w) return res.status(404).json({ error: "not found" });
  const a = req.body?.action;
  if (a === "retry" && ["pending", "failed", "check", "sending"].includes(w.status)) {
    w.status = "pending";
    w.tries = 0;
    w.lastError = null;
    w.startedAt = null;
    saveDB(db);
    // fire auto-send immediately
    try {
      await processWithdraws();
    } catch (e) {
      console.error("retry processWithdraws", e.message);
    }
    const w2 = loadDB().withdraws.find((x) => x.id === req.params.id);
    return res.json({
      ok: true,
      item: w2,
      auto: !!payout,
      hint: w2?.status === "pending"
        ? (w2?.lastError || "still pending — check treasury balance / auto-withdraw")
        : w2?.status
    });
  } else if (a === "paid" && w.status !== "sent" && w.status !== "refunded") {
    w.status = "sent";
    w.manual = true;
    w.sentAt = now();
  } else if (a === "refund" && ["pending", "failed", "check"].includes(w.status)) {
    db.balances[w.userId] = +((db.balances[w.userId] || 0) + w.amount).toFixed(9);
    w.status = "refunded";
  } else return res.status(400).json({ error: "action not allowed in status " + w.status });
  saveDB(db);
  res.json({ ok: true, item: w });
});
app.get("/api/admin/unmatched", authAdmin, (req, res) => res.json({ items: loadDB().unmatched.slice(-100).reverse() }));

app.post("/telegram/webhook", express.json(), (req, res) => {
  res.sendStatus(200);
  try {
    const msg = req.body?.message;
    if (!msg?.chat?.id) return;
    const text = String(msg.text || "");
    if (!text.startsWith("/start") && !text.startsWith("/help")) return;
    if (!BOT_TOKEN) return;
    const name = msg.from?.first_name || "بازیکن";
    const body = {
      chat_id: msg.chat.id,
      text: `سلام ${name} 👋\n\nبه ربات Espalls Arena خوش آمدید.\nبازی کن، جایزه بگیر و در لیدربرد رقابت کن.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: "🎮 شروع بازی", web_app: { url: MINIAPP_URL } }],
          [{ text: "📢 کانال", url: CHANNEL_URL }, { text: "💬 پشتیبانی", url: SUPPORT_URL }]
        ]
      }
    };
    fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }).catch(() => {});
  } catch (e) {
    console.error("tg webhook", e.message);
  }
});

async function setupTelegram() {
  if (!BOT_TOKEN) return;
  const base = process.env.PUBLIC_URL || process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${(process.env.PUBLIC_URL || process.env.RAILWAY_PUBLIC_DOMAIN).replace(/^https?:\/\//, "")}`
    : "";
  // Railway provides RAILWAY_PUBLIC_DOMAIN without scheme sometimes
  let hook = process.env.WEBHOOK_URL || "";
  if (!hook && process.env.RAILWAY_PUBLIC_DOMAIN) {
    hook = `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/telegram/webhook`;
  }
  if (!hook) {
    // try from common railway service domain pattern - skip if unknown
    console.warn("WEBHOOK_URL not set — set WEBHOOK_URL=https://YOUR-DOMAIN/telegram/webhook for welcome message");
    return;
  }
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: hook, allowed_updates: ["message"] })
    });
    const j = await r.json();
    console.log("Telegram webhook", j.ok ? "OK " + hook : JSON.stringify(j));
  } catch (e) {
    console.error("setWebhook", e.message);
  }
}

// Health before anything heavy
app.get("/", (_req, res) => res.json({ ok: true, service: "espalls-backend" }));
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    treasury: TREASURY,
    phase: S.phase,
    autoWithdraw: !!payout,
    time: Date.now()
  });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("Espalls Arena backend listening 0.0.0.0:" + PORT);
  console.log("Treasury", TREASURY);
  if (!BOT_TOKEN && !ALLOW_INSECURE) console.warn("WARNING: BOT_TOKEN is empty - every user request will be rejected (401)");
  if (ADMIN_SECRET === "change-me") console.warn("WARNING: ADMIN_SECRET is still the default");

  // defer heavy work so Railway healthcheck passes
  setTimeout(() => {
    try { ensureEvent(); } catch (e) { console.error("ensureEvent", e.message); }
    try { housekeeping(); } catch (e) { console.error("housekeeping", e.message); }
    setInterval(() => { try { housekeeping(); } catch {} }, 30_000);
    // Faster auto-credit: scan every 10s so users rarely need "I paid"
    setInterval(scanDeposits, 10_000);
    setTimeout(() => scanDeposits().catch(() => {}), 3_000);
    initPayout()
      .then(() => {
        setInterval(processWithdraws, 3_000);
        // Kick the queue once right after wallet is ready
        setTimeout(() => processWithdraws().catch(() => {}), 1_000);
      })
      .catch((e) => console.error("initPayout", e.message));
    setupTelegram().catch(() => {});
    try { maybeBot(); } catch {}
  }, 1500);
});

server.on("error", (e) => console.error("server error", e));

