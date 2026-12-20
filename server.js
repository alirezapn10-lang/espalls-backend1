import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { createPayout, parseAddress } from "./payout.js";
import { Cell } from "@ton/core";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(__dirname, "data");
const DB_FILE = path.join(DATA, "db.json");
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
const now = () => Date.now();
const toNano = (g) => Math.round(Number(g) * 1e9);
const toGram = (n) => Number(n) / 1e9;
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
function loadDB() {
  const backupFile = DB_FILE + ".bak";
  if (!fs.existsSync(DB_FILE) && fs.existsSync(backupFile)) {
    fs.copyFileSync(backupFile, DB_FILE);
    console.error("Recovered missing database file from persistent backup");
  }
  if (!fs.existsSync(DB_FILE)) {
    const init = {
      balances: {},
      users: {},
      processedTx: {},
      withdraws: [],
      depositCodes: {},
      arena_rounds: [],
      config: { commissionArena: 5, arenaMinBet: 0.01, arenaMaxBet: 50 }
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(init, null, 2));
    return init;
  }
  let db;
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (error) {
    if (!fs.existsSync(backupFile)) throw error;
    db = JSON.parse(fs.readFileSync(backupFile, "utf8"));
    fs.copyFileSync(backupFile, DB_FILE);
    console.error("Recovered invalid database file from persistent backup:", error.message);
  }
  db.balances ||= {};
  db.users ||= {};
  db.processedTx ||= {};
  db.withdraws ||= [];
  db.depositCodes ||= {};
  db.arena_rounds ||= [];
  db.unmatched ||= [];
  db.lb ||= {};
  db.lbClosed ||= {};
  db.notes ||= [];
  db.eventHistory ||= [];
  db.config ||= { commissionArena: 5, arenaMinBet: 0.01, arenaMaxBet: 50 };
  db.config.withdrawOpen ??= true;
  db.config.botEnabled ??= true;
  db.config.botAmount ??= 0.01;
  db.config.botUnlimited ??= true;
  db.config.withdrawMin ??= Number(process.env.MIN_WITHDRAW || 0.5);
  db.config.withdrawMax ??= 1e3;
  return db;
}
function saveDB(db) {
  const tmp = DB_FILE + ".tmp";
  const backup = DB_FILE + ".bak";
  const data = JSON.stringify(db, null, 2);
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, backup);
  fs.renameSync(tmp, DB_FILE);
}
function zeroAllUserBalancesOnce() {
  const db = loadDB();
  db.maintenance ||= {};
  const resetKey = "zero-user-balances-2026-12-20";
  if (db.maintenance[resetKey]) return;
  const snapshot = DB_FILE + ".pre-zero-20261220";
  if (fs.existsSync(DB_FILE) && !fs.existsSync(snapshot)) fs.copyFileSync(DB_FILE, snapshot);
  const ids = new Set([
    ...Object.keys(db.balances || {}),
    ...Object.keys(db.users || {})
  ]);
  let previousTotal = 0;
  let affected = 0;
  for (const uid of ids) {
    if (!String(uid).startsWith("tg_")) continue;
    previousTotal += Number(db.balances[uid] || 0);
    db.balances[uid] = 0;
    affected++;
  }
  db.maintenance[resetKey] = {
    at: now(),
    accounts: affected,
    previousTotal: +previousTotal.toFixed(9),
    snapshot: "db.json.pre-zero-20261220"
  };
  saveDB(db);
  console.log("ONE_TIME_USER_BALANCE_RESET", JSON.stringify(db.maintenance[resetKey]));
}
function balanceOf(uid) {
  return loadDB().balances[String(uid)] || 0;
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
const BOT_CFG = loadDB().config;
const S = {
  phase: "WAITING",
  roundNo: 1,
  entries: [],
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
  botOn: BOT_CFG.botEnabled !== false,
  botAmount: Number(BOT_CFG.botAmount) || 0.01,
  botUnlimited: BOT_CFG.botUnlimited !== false,
  hist: [],
  played: 0
};
const watchers = /* @__PURE__ */ new Set();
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
function loadHist(syncRound = true) {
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
  if (syncRound && db.arena_rounds?.length) S.roundNo = Math.max(...db.arena_rounds.map((r) => r.round_no)) + 1;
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
  loadHist(false);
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
  if (cur) {
  cur.stake += amt;
  cur.name = name;
  cur.photo = photo || cur.photo || null;
} else {
  S.entries.push({
    uid: userId,
    name,
    stake: amt,
    photo: photo || null,
    shape: "circle"
  });
}
if (S.phase === "WAITING" && S.entries.length >= 2) startCountdown();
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
const TONAPI = (process.env.TONAPI_URL || "https://tonapi.io/v2").replace(/\/+$/, "");
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const MINIAPP_URL = process.env.MINIAPP_URL || "https://espalls-arena-frontend-production.up.railway.app/";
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
const monthKey = (t = now()) => new Date(t).toISOString().slice(0, 7);
const rankTop = (board, n) => Object.entries(board || {}).map(([uid, v]) => ({ uid, name: v.name, pts: +v.pts.toFixed(4), played: v.played, wagered: +v.wagered.toFixed(4) })).sort((a, b) => b.pts - a.pts).slice(0, n).map((x, i) => ({ rank: i + 1, ...x }));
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
  const db = loadDB(), board = db.lb[monthKey()] ||= {}, ev = db.event;
  const evOn = ev && ev.status === "running" && now() >= ev.startedAt && now() < ev.endsAt;
  for (const e of S.entries) {
    if (e.uid === BOT) continue;
    const p = board[e.uid] ||= { name: e.name, pts: 0, played: 0, wagered: 0 };
    p.name = e.name;
    p.played++;
    p.wagered += e.stake;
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
  note("event", ev.result.drawn ? `🎁 Launch event finished: ${q.length} players reached ${ev.minRounds}+ rounds. Lottery winner: ${ev.result.winner.name} ( ${ev.result.winner.uid}), ${ev.result.winner.rounds} rounds, ${ev.result.winner.wagered} GRAM played.` : `🎁 Launch event finished: only ${q.length} players reached ${ev.minRounds}+ rounds (need ${ev.lotteryMin} for the lottery). No draw was made.`);
}
function housekeeping() {
  try {
    const db = loadDB(), cur = monthKey();
    for (const m of Object.keys(db.lb)) {
      if (m < cur && !db.lbClosed[m]) {
        const top3 = rankTop(db.lb[m], 3);
        db.lbClosed[m] = { month: m, top3, closedAt: now() };
        saveDB(db);
        note("leaderboard", `🏆 Leaderboard ${m} finished. ` + (top3.map((t) => `# ${t.rank} ${t.name} ( ${t.uid}) ${t.pts} pts`).join(" | ") || "no players"));
      }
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
    payout = await createPayout({ mnemonic: process.env.TREASURY_MNEMONIC, treasury: TREASURY, tonapi: TONAPI, apiKey: process.env.TONAPI_KEY });
    console.log("Auto-withdraw ON, wallet", payout.address.toString({ bounceable: false }));
  } catch (e) {
    console.error("Auto-withdraw OFF:", e.message);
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
let payoutRetryAt = 0;
let payoutBackoffMs = 15000;
async function processWithdraws() {
  if (!payout || paying || now() < payoutRetryAt) return;
  paying = true;
  try {
    let db = loadDB();
    const active = db.withdraws.find((x) => x.status === "sending");
    if (active) {
      const started = Number(active.startedAt || active.created || now());
      if (now() - started < 180000) return;
      setWd(active.id, { status: "check", lastError: "stale_sending_requires_manual_chain_check" });
      db = loadDB();
    }
    if (db.withdraws.some((w2) => w2.status === "broadcast" && now() - Number(w2.sentAt || 0) < 180000)) return;
    const w = db.withdraws.slice().reverse().find((x) => x.status === "pending" && x.amount <= WD_AUTO_MAX);
    if (!w) return;
    const amt = +(w.amount - WD_FEE).toFixed(9);
    if (!(amt > 0)) {
      setWd(w.id, { status: "failed", lastError: "amount below fee" });
      return;
    }
    const treasuryBalance = await payout.balance();
    if (treasuryBalance < amt + 0.1) {
      console.warn("treasury balance too low for withdraw", w.id);
      return;
    }
    setWd(w.id, { status: "sending", startedAt: now() });
    try {
      const r = await payout.send(parseAddress(w.toAddress), amt, "Espalls withdraw");
      setWd(w.id, { status: r.confirmed ? "sent" : "broadcast", sentAmount: amt, seqno: r.seqno, sentAt: now() });
      payoutRetryAt = 0;
      payoutBackoffMs = 15000;
      console.log("withdraw broadcast", w.id, amt, "->", w.toAddress);
      tell(w.userId, r.confirmed ? "✅ Withdrawal sent: " + amt + " TON" : "⏳ Withdrawal broadcast: " + amt + " TON; awaiting blockchain confirmation.");
    } catch (e) {
      console.error("withdraw error", w.id, e.message);
      if (e.status === 429 || /\b429\b/.test(e.message)) {
        payoutRetryAt = now() + payoutBackoffMs;
        payoutBackoffMs = Math.min(300000, payoutBackoffMs * 2);
      }
      if (e.definite) {
        const tries = (w.tries || 0) + 1;
        setWd(w.id, { status: tries >= 5 ? "failed" : "pending", tries, lastError: e.message });
      } else {
        setWd(w.id, { status: "check", lastError: e.message });
      }
    }
  } catch (e) {
    console.error("processWithdraws", e.message);
    if (e.status === 429 || /\b429\b/.test(e.message)) {
      payoutRetryAt = now() + payoutBackoffMs;
      payoutBackoffMs = Math.min(300000, payoutBackoffMs * 2);
    }
  } finally {
    paying = false;
  }
}
function codeFor(db, uid) {
  db.users[uid] ||= { name: uid, created: now() };
  if (db.users[uid].depositCode) return db.users[uid].depositCode;
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c;
  do {
    c = "";
    for (let i = 0; i < 6; i++) c += chars[crypto.randomInt(chars.length)];
  } while (db.depositCodes[c]);
  db.depositCodes[c] = { userId: uid, created: now() };
  db.users[uid].depositCode = c;
  return c;
}
let scanning = false;
let depositRetryAt = 0;
let depositBackoffMs = 60000;
async function scanDeposits() {
  if (scanning) return false;
  if (now() < depositRetryAt) return false;
  scanning = true;
  try {
    const headers = {};
    if (process.env.TONAPI_KEY) headers.Authorization = `Bearer ${process.env.TONAPI_KEY}`;
    const primary = await fetch(`${TONAPI}/blockchain/accounts/${encodeURIComponent(TREASURY)}/transactions?limit=100`, { headers });
    let txs = [];
    if (primary.ok) {
      txs = ((await primary.json()).transactions || []).slice().reverse();
    } else if (primary.status === 429 || primary.status >= 500) {
      // TonAPI's unauthenticated quota can be exhausted. Fall back to TON Center
      // so confirmed incoming TON deposits continue to be reconciled.
      const fallbackHeaders = {};
      if (process.env.TONCENTER_API_KEY) fallbackHeaders["X-API-Key"] = process.env.TONCENTER_API_KEY;
      const centerBase = process.env.TONCENTER_URL || "https://toncenter.com/api/v2";
      const fallback = await fetch(`${centerBase}/getTransactions?address=${encodeURIComponent(TREASURY)}&limit=100`, { headers: fallbackHeaders });
      if (!fallback.ok) {
        const error = new Error("tonapi " + primary.status + "; toncenter " + fallback.status);
        error.status = fallback.status;
        const retryAfter = Number(fallback.headers.get("retry-after") || primary.headers.get("retry-after") || 0);
        error.retryAfterMs = retryAfter > 0 ? retryAfter * 1000 : 0;
        throw error;
      }
      const centerData = await fallback.json();
      if (centerData.ok !== true || !Array.isArray(centerData.result)) throw new Error("toncenter returned an invalid transaction response");
      txs = centerData.result.slice().reverse();
      console.warn("Deposit scanner using TON Center fallback after TonAPI", primary.status);
    } else {
      const error = new Error("tonapi " + primary.status);
      error.status = primary.status;
      const retryAfter = Number(primary.headers.get("retry-after") || 0);
      error.retryAfterMs = retryAfter > 0 ? retryAfter * 1000 : 0;
      throw error;
    }
    const db = loadDB();
    const done = [];
    for (const tx of txs) {
      const hash = tx.hash || tx.transaction_id?.hash;
      if (!hash || db.processedTx[hash]) continue;
      const m = tx.in_msg;
      if (!m || !m.source) continue;
      if (m.bounced) continue;
      const nano = BigInt(m.value || 0);
      if (nano <= 0n) continue;
      if (tx.success === false || tx.aborted) continue;
      const ton = Number(nano) / 1e9;
      const decoded = m.decoded_body;
      const memoCandidates = [
        typeof decoded === "string" ? decoded : "",
        decoded?.text,
        decoded?.comment,
        decoded?.value,
        m.message,
        m.comment
      ].filter((v) => typeof v === "string").map((v) => v.trim().toUpperCase());
      // TonAPI may omit decoded_body for a valid TON comment. Decode the
      // standard op=0 text comment from raw_body as a safe fallback.
      if (typeof m.raw_body === "string" && m.raw_body) {
        try {
          const cells = Cell.fromBoc(Buffer.from(m.raw_body, "base64"));
          if (cells.length) {
            const body = cells[0].beginParse();
            if (body.remainingBits >= 32 && body.loadUint(32) === 0) {
              const rawComment = body.loadStringTail().trim().toUpperCase();
              if (rawComment) memoCandidates.push(rawComment);
            }
          }
        } catch {}
      }
      const memo = memoCandidates.find((v) => /^[A-Z0-9]{6}$/.test(v) && db.depositCodes[v]);
      const owner = memo ? db.depositCodes[memo].userId : null;
      const from = typeof m.source === "string" ? m.source : m.source.address;
      if (!owner) {
        if (!db.unmatched.some((x) => x.hash === hash)) {
          db.unmatched.push({ hash, from, ton, comment: memoCandidates.join(" "), reason: "missing_or_invalid_memo", at: now() });
        }
        continue;
      }
      // TonConnect's requested value can arrive a few fractions of a milliton lower after wallet/network fees.
      if (ton + 0.001 < MIN_DEPOSIT) {
        db.processedTx[hash] = { userId: owner, ton, status: "below_minimum", at: now() };
        if (!db.unmatched.some((x) => x.hash === hash)) {
          db.unmatched.push({ hash, from, ton, comment: memo, reason: "below_minimum_deposit", userId: owner, at: now() });
        }
        continue;
      }
      db.balances[owner] = +((db.balances[owner] || 0) + ton).toFixed(9);
      db.processedTx[hash] = { userId: owner, ton, status: "credited", at: now() };
      done.push({ owner, ton });
    }
    if (done.length) saveDB(db);
    else if (txs.length) saveDB(db);
    for (const d of done) {
      console.log("deposit credited", d.owner, d.ton);
      if (BOT_TOKEN && d.owner.startsWith("tg_"))
        fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: d.owner.slice(3), text: `✅ Deposit received: +${d.ton} GRAM` })
        }).catch(() => {
        });
    }
    depositBackoffMs = 15000;
    depositRetryAt = 0;
    return true;
  } catch (e) {
    console.error("scanDeposits", e.message);
    if (e.status === 429 || /\b429\b/.test(e.message)) {
      const waitMs = Math.max(depositBackoffMs, Number(e.retryAfterMs) || 0);
      depositRetryAt = now() + waitMs;
      depositBackoffMs = Math.min(900000, Math.max(60000, depositBackoffMs * 2));
      console.warn("TonAPI rate limited; deposit scanner paused for", Math.ceil(waitMs / 1000), "seconds");
    }
    return false;
  } finally {
    scanning = false;
  }
}
const adminIds = () => String(process.env.ADMIN_TG_ID || "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => "tg_" + x);
function authAdmin(req, res, next) {
  const tg = verifyInitData(req.headers["x-tg-init"]);
  if (tg && adminIds().includes("tg_" + tg.id)) return next();
  const key = req.headers["x-admin-secret"] || req.query.secret;
  if (key !== ADMIN_SECRET) return res.status(401).json({ error: "unauthorized" });
  next();
}
app.get("/api/health", (_, res) => res.json({ ok: true, treasury: TREASURY, phase: S.phase }));
app.get("/api/arena/state", (req, res) => res.json(view()));
app.get("/api/arena/live", (req, res) => res.json(view()));
app.post("/api/arena/join", authUser, (req, res) => {
  try {
    const v = join(req.uid, req.uname, req.body?.amount, req.photo);
    res.json({ ok: true, state: v, balance: balanceOf(req.uid) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.post("/api/arena/leave", authUser, (req, res) => {
  try {
    const v = leave(req.uid);
    res.json({ ok: true, state: v, balance: balanceOf(req.uid) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.get("/api/me", authUser, (req, res) => {
  const db = loadDB();
  db.users[req.uid] ||= { name: req.uname, created: now() };
  db.users[req.uid].name = req.uname;
  if (db.balances[req.uid] == null) db.balances[req.uid] = 0;
  saveDB(db);
  res.json({ ok: true, userId: req.uid, admin: adminIds().includes(req.uid), balance: db.balances[req.uid], withdraw: { open: db.config.withdrawOpen, min: db.config.withdrawMin, max: db.config.withdrawMax, fee: WD_FEE, autoMax: WD_AUTO_MAX, auto: !!payout } });
});
app.get("/api/leaderboard", (req, res) => {
  const db = loadDB(), m = monthKey(), board = db.lb[m] || {};
  const all = rankTop(board, 1e5);
  const u = verifyInitData(req.headers["x-tg-init"]);
  const me = u ? all.find((x) => x.uid === "tg_" + u.id) : ALLOW_INSECURE ? all.find((x) => x.uid === req.headers["x-user-id"]) : null;
  res.json({ month: m, top: all.slice(0, 100).map(({ rank, name, pts }) => ({ rank, name, pts })), me: me ? { rank: me.rank, pts: me.pts } : null });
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
  const ok = await scanDeposits();
  const retryAfterMs = Math.max(0, depositRetryAt - now());
  res.json({
    ok,
    balance: balanceOf(req.uid),
    retryAfterMs: retryAfterMs || undefined,
    error: ok ? undefined : retryAfterMs ? "chain lookup rate limited; retry shortly" : "chain lookup failed"
  });
});
app.post("/api/wallet/connect", authUser, (req, res) => {
  const { address, network } = req.body || {};
  if (!address) {
    const db = loadDB();
    db.users[req.uid] ||= { name: req.uname, created: now() };
    delete db.users[req.uid].walletAddress;
    delete db.users[req.uid].walletNetwork;
    saveDB(db);
    return res.json({ ok: true, connected: false });
  }
  if (String(network) !== "-239") return res.status(400).json({ error: "Please connect a TON mainnet wallet" });
  let addr;
  try { addr = parseAddress(address); } catch { addr = null; }
  if (!addr) return res.status(400).json({ error: "Invalid connected wallet address" });
  const db = loadDB();
  db.users[req.uid] ||= { name: req.uname, created: now() };
  db.users[req.uid].walletAddress = addr.toString({ bounceable: false });
  db.users[req.uid].walletNetwork = "-239";
  db.users[req.uid].walletConnectedAt = now();
  saveDB(db);
  res.json({ ok: true, connected: true, address: db.users[req.uid].walletAddress });
});
app.get("/api/wallet", authUser, (req, res) => {
  const u = loadDB().users[req.uid] || {};
  res.json({ connected: !!u.walletAddress, address: u.walletAddress || null, network: u.walletNetwork || null });
});
app.post("/api/withdraw", authUser, (req, res) => {
  const { amount, walletAddress, network } = req.body || {};
  const amt = Math.round(Number(amount) * 1e9) / 1e9;
  if (!(amt > 0)) return res.status(400).json({ error: "Invalid amount" });
  if (String(network) !== "-239") return res.status(400).json({ error: "Connect your TON mainnet wallet before requesting a withdrawal" });
  const addr = parseAddress(walletAddress);
  if (!addr || addr.workChain !== 0) return res.status(400).json({ error: "The currently connected TON wallet address is invalid" });

  // Bind the live TonConnect account and snapshot its address in the same DB write.
  // This prevents a delayed wallet-change callback from making a withdrawal use a stale address.
  const db = loadDB();
  db.users[req.uid] ||= { name: req.uname, created: now() };
  const user = db.users[req.uid];
  user.walletAddress = addr.toString({ bounceable: false });
  user.walletNetwork = "-239";
  user.walletConnectedAt = now();

  const wc = db.config;
  if (!wc.withdrawOpen) return res.status(400).json({ error: "Withdrawals are temporarily closed" });
  if (amt < wc.withdrawMin) return res.status(400).json({ error: `Minimum withdraw is ${wc.withdrawMin}` });
  if (amt > wc.withdrawMax) return res.status(400).json({ error: `Maximum withdraw is ${wc.withdrawMax}` });
  if (db.withdraws.some((w) => w.userId === req.uid && ["pending", "sending", "check"].includes(w.status)))
    return res.status(400).json({ error: "You already have a withdrawal in progress" });
  const currentBalance = Number(db.balances[req.uid] || 0);
  if (currentBalance + 1e-12 < amt) return res.status(400).json({ error: "Insufficient balance" });

  db.balances[req.uid] = Math.max(0, +(currentBalance - amt).toFixed(9));
  const item = {
    id: "wd_" + now() + "_" + crypto.randomBytes(3).toString("hex"),
    userId: req.uid,
    amount: amt,
    toAddress: user.walletAddress,
    walletNetwork: "-239",
    status: "pending",
    created: now()
  };
  db.withdraws.unshift(item);
  saveDB(db);
  setTimeout(processWithdraws, 100);
  res.json({ ok: true, request: item, balance: db.balances[req.uid], auto: !!payout && amt <= WD_AUTO_MAX });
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
  if (d.alwaysOpen != null) S.alwaysOpen = !!d.alwaysOpen;
  const db = loadDB();
  if (d.botEnabled != null) S.botOn = db.config.botEnabled = !!d.botEnabled;
  if (d.botAmount != null) {
    const amount = Number(d.botAmount);
    if (!Number.isFinite(amount) || amount < 0.01 || amount > 1e5)
      return res.status(400).json({ error: "Invalid bot amount" });
    S.botAmount = db.config.botAmount = amount;
  }
  if (d.botUnlimited != null) S.botUnlimited = db.config.botUnlimited = !!d.botUnlimited;
  if (d.commissionArena != null) db.config.commissionArena = Number(d.commissionArena);
  if (d.arenaMinBet != null) db.config.arenaMinBet = Math.max(0.01, Number(d.arenaMinBet));
  if (d.arenaMaxBet != null) db.config.arenaMaxBet = Number(d.arenaMaxBet);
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
app.post("/api/admin/bonus/players", authAdmin, (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount > 0)) return res.status(400).json({ error: "amount must be > 0" });
  const db = loadDB();
  const playedUsers = new Set();
  for (const board of Object.values(db.lb || {})) {
    for (const [uid, stats] of Object.entries(board || {})) {
      if (String(uid).startsWith("tg_") && Number(stats?.played || 0) > 0) playedUsers.add(uid);
    }
  }
  let n = 0;
  for (const uid of playedUsers) {
    db.balances[uid] = +((db.balances[uid] || 0) + amount).toFixed(9);
    n++;
  }
  saveDB(db);
  note("bonus", "بونوس بازیکنان " + amount + " به " + n + " بازیکن دارای سابقه بازی");
  res.json({ ok: true, users: n, amount, type: "players" });
});
function saveAdminBalanceSnapshot(label) {
  const snapshot = DB_FILE + "." + label + "." + now();
  if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, snapshot);
  return path.basename(snapshot);
}
app.post("/api/admin/balances/zero-all", authAdmin, (req, res) => {
  const db = loadDB();
  const snapshot = saveAdminBalanceSnapshot("pre-zero");
  const ids = new Set([...Object.keys(db.balances || {}), ...Object.keys(db.users || {})]);
  let users = 0;
  let previousTotal = 0;
  for (const uid of ids) {
    if (!String(uid).startsWith("tg_")) continue;
    const old = Number(db.balances[uid] || 0);
    if (!Number.isFinite(old)) continue;
    previousTotal += old;
    db.balances[uid] = 0;
    users++;
  }
  saveDB(db);
  note("admin_balance", "صفرسازی همگانی موجودی TON برای " + users + " کاربر");
  res.json({ ok: true, users, previousTotal: +previousTotal.toFixed(9), snapshot });
});
app.post("/api/admin/balances/deduct-all", authAdmin, (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount > 0) || !Number.isFinite(amount)) return res.status(400).json({ error: "amount must be > 0" });
  const db = loadDB();
  const ids = new Set([...Object.keys(db.balances || {}), ...Object.keys(db.users || {})]);
  let users = 0;
  let deducted = 0;
  for (const uid of ids) {
    if (!String(uid).startsWith("tg_")) continue;
    const old = Math.max(0, Number(db.balances[uid] || 0));
    if (!Number.isFinite(old)) continue;
    const next = Math.max(0, old - amount);
    deducted += old - next;
    db.balances[uid] = +next.toFixed(9);
    users++;
  }
  saveDB(db);
  note("admin_balance", "کسر همگانی " + amount + " TON از " + users + " کاربر؛ کسر واقعی " + deducted.toFixed(9));
  res.json({ ok: true, users, amount, deducted: +deducted.toFixed(9) });
});
app.get("/api/admin/users", authAdmin, (req, res) => {
  const db = loadDB();
  const items = Object.keys(db.users || {}).map((uid) => ({
    userId: uid,
    name: db.users[uid]?.name || uid,
    balance: db.balances[uid] || 0,
    depositCode: db.users[uid]?.depositCode || null
  })).sort((a, b) => b.balance - a.balance).slice(0, 200);
  res.json({ items, unmatched: (db.unmatched || []).slice(-30).reverse() });
});
app.get("/api/admin/dashboard", authAdmin, (req, res) => {
  const db = loadDB(), ev = db.event, m = req.query.month && db.lb[req.query.month] ? req.query.month : monthKey();
  const q = ev ? qualifiedOf(ev) : [];
  res.json({
    now: now(),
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
      autoWithdraw: !!payout
    },
    notes: db.notes.slice(0, 40),
    withdraws: db.withdraws.slice(0, 100),
    leaderboard: { month: m, months: Object.keys(db.lb).sort().reverse(), top: rankTop(db.lb[m], 100) },
    leaderboardResults: Object.values(db.lbClosed).sort((a, b) => a.month < b.month ? 1 : -1),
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
  const ok = set("commissionArena", d.commissionArena, 0, 50) && set("arenaMinBet", d.arenaMinBet, 0.01, 1e5) && set("arenaMaxBet", d.arenaMaxBet, 0.01, 1e5) && set("withdrawMin", d.withdrawMin, 0.01, 1e9) && set("withdrawMax", d.withdrawMax, 0.01, 1e9);
  if (!ok) return res.status(400).json({ error: "Invalid value" });
  if (d.withdrawOpen != null) c.withdrawOpen = !!d.withdrawOpen;
  if (c.withdrawMax < c.withdrawMin) return res.status(400).json({ error: "Max withdraw is below min" });
  if (c.arenaMaxBet < c.arenaMinBet) return res.status(400).json({ error: "Max bet is below min bet" });
  if (d.countdownSec != null) {
    const sec = Math.round(Number(d.countdownSec));
    if (sec >= 5 && sec <= 3600) S.countdownSec = sec;
  }
  saveDB(db);
  res.json({ ok: true });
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
app.post("/api/admin/withdraws/:id", authAdmin, (req, res) => {
  const db = loadDB();
  const w = db.withdraws.find((x) => x.id === req.params.id);
  if (!w) return res.status(404).json({ error: "not found" });
  const a = req.body?.action;
  if (a === "retry" && ["pending", "failed", "check"].includes(w.status)) w.status = "pending";
  else if (a === "paid" && w.status !== "sent" && w.status !== "refunded") {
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
          [{ text: "🎮 شروع بازی", web_app: { url: (() => { const u = new URL(MINIAPP_URL); u.searchParams.set("v", "20261220-3"); return u.toString(); })() } }],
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
  let hook = process.env.WEBHOOK_URL || "";
  if (!hook && process.env.RAILWAY_PUBLIC_DOMAIN) {
    hook = `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/telegram/webhook`;
  }
  if (!hook) {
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
    const menuUrl = new URL(MINIAPP_URL);
    menuUrl.searchParams.set("v", "20261220-3");
    const menu = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setChatMenuButton`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        menu_button: {
          type: "web_app",
          text: "🎮 شروع بازی",
          web_app: { url: menuUrl.toString() }
        }
      })
    });
    const menuResult = await menu.json();
    console.log("Telegram Mini App menu", menuResult.ok ? "OK" : JSON.stringify(menuResult));
  } catch (e) {
    console.error("setWebhook", e.message);
  }
}

app.listen(PORT, () => {
  zeroAllUserBalancesOnce();
  if (!BOT_TOKEN && !ALLOW_INSECURE) console.warn("WARNING: BOT_TOKEN is empty - every user request will be rejected (401)");
  setInterval(scanDeposits, 6e4);
  scanDeposits();
  initPayout().then(() => setInterval(processWithdraws, 3e4));
  setupTelegram();
  ensureEvent();
  housekeeping();
  setInterval(housekeeping, 3e4);
  if (ADMIN_SECRET === "change-me") console.warn("WARNING: ADMIN_SECRET is still the default - set a long random value in .env");
  console.log("Espalls Arena backend :" + PORT);
  console.log("Treasury", TREASURY);
  maybeBot();
});
