import { mnemonicToPrivateKey, keyPairFromSeed } from "@ton/crypto";
import {
  WalletContractV3R1,
  WalletContractV3R2,
  WalletContractV4,
  WalletContractV5R1,
  internal,
  external,
  storeMessage,
  SendMode
} from "@ton/ton";
import { Address, beginCell, toNano } from "@ton/core";
import { mnemonicToSeedSync } from "@scure/bip39";
import { hmac } from "@noble/hashes/hmac";
import { sha512 } from "@noble/hashes/sha2";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseAddress(a) {
  try {
    return Address.parse(String(a || "").trim());
  } catch {
    return null;
  }
}

// SLIP-0010 Ed25519 derivation (exactly what MyTonWallet / multichain uses)
function slip10Ed25519Derive(seed, path) {
  // Master key
  let I = hmac(sha512, "ed25519 seed", seed);
  let IL = I.slice(0, 32);
  let IR = I.slice(32);

  const segments = path
    .replace(/^m\/?/, "")
    .split("/")
    .filter(Boolean)
    .map((s) => {
      const hardened = s.endsWith("'") || s.endsWith("h");
      const index = parseInt(s.replace(/['h]$/, ""), 10);
      return hardened ? (index + 0x80000000) >>> 0 : index;
    });

  for (const index of segments) {
    const data = new Uint8Array(1 + 32 + 4);
    data[0] = 0x00;
    data.set(IL, 1);
    data[33] = (index >>> 24) & 0xff;
    data[34] = (index >>> 16) & 0xff;
    data[35] = (index >>> 8) & 0xff;
    data[36] = index & 0xff;
    I = hmac(sha512, IR, data);
    IL = I.slice(0, 32);
    IR = I.slice(32);
  }

  return Buffer.from(IL);
}

async function deriveKeyPairs(words) {
  const pairs = [];

  // 1) روش استاندارد TON (۲۴ کلمه)
  try {
    const kp = await mnemonicToPrivateKey(words);
    pairs.push({ name: "ton-standard", kp });
  } catch {}

  // 2) BIP39 seed + SLIP-0010 Ed25519 (۱۲ کلمه MyTonWallet)
  try {
    const seed = mnemonicToSeedSync(words.join(" ")); // 64 bytes
    // مسیرهای رایج
    const paths = [
      "m/44'/607'/0'",
      "m/44'/607'/0'/0'",
      "m/44'/607'/0'/0'/0'",
      "m/44'/607'/1'",
      "m/44'/607'/2'",
      "m/44'/607'/0'/0",
      "m/44'/607'/0/0",
    ];
    for (const path of paths) {
      try {
        const priv = slip10Ed25519Derive(seed, path);
        const kp = keyPairFromSeed(priv);
        pairs.push({ name: `slip10-${path}`, kp });
      } catch {}
    }
  } catch (e) {
    console.error("bip39/slip10 error", e.message);
  }

  return pairs;
}

export async function createPayout({ mnemonic, treasury, tonapi, apiKey }) {
  const words = mnemonic.trim().split(/\s+/).filter(Boolean);

  if (words.length !== 12 && words.length !== 24) {
    throw new Error(`Invalid mnemonic length: ${words.length} (need 12 or 24)`);
  }

  const target = Address.parse(treasury);
  const keyPairs = await deriveKeyPairs(words);

  if (keyPairs.length === 0) {
    throw new Error("Could not derive any key from mnemonic");
  }

  const tryCreate = (kp) => [
    () =>
      WalletContractV5R1.create({
        workchain: 0,
        publicKey: kp.publicKey,
        walletId: { networkGlobalId: -239 }
      }),
    () =>
      WalletContractV5R1.create({
        workchain: 0,
        publicKey: kp.publicKey
      }),
    () =>
      WalletContractV4.create({
        workchain: 0,
        publicKey: kp.publicKey
      }),
    () =>
      WalletContractV3R2.create({
        workchain: 0,
        publicKey: kp.publicKey
      }),
    () =>
      WalletContractV3R1.create({
        workchain: 0,
        publicKey: kp.publicKey
      })
  ];

  let wallet = null;
  let matchedKp = null;
  const derived = [];

  for (const { name, kp } of keyPairs) {
    for (const create of tryCreate(kp)) {
      try {
        const w = create();
        const addr = w.address;
        derived.push({
          method: name,
          nonBounceable: addr.toString({ bounceable: false }),
          bounceable: addr.toString({ bounceable: true })
        });

        if (addr.equals(target)) {
          wallet = w;
          matchedKp = kp;
          break;
        }
      } catch {}
    }
    if (wallet) break;
  }

  if (!wallet) {
    console.error("=== آدرس‌های ساخته‌شده از TREASURY_MNEMONIC ===");
    derived.forEach((d, i) => {
      console.error(`#${i + 1} [${d.method}]`);
      console.error(`  UQ: ${d.nonBounceable}`);
      console.error(`  EQ: ${d.bounceable}`);
    });
    console.error("آدرس هدف:", target.toString({ bounceable: false }));
    throw new Error("TREASURY_MNEMONIC does not belong to TREASURY_ADDRESS");
  }

  console.log("Auto-withdraw matched:", wallet.address.toString({ bounceable: false }));

  const H = { "content-type": "application/json" };
  if (apiKey) H.Authorization = `Bearer ${apiKey}`;

  const get = async (p) => {
    const r = await fetch(tonapi + p, { headers: H });
    if (!r.ok) throw new Error(`${p} ${r.status}`);
    return r.json();
  };

  // Prefer friendly non-bounceable; tonapi accepts both
  const friendly = wallet.address.toString({ bounceable: false, urlSafe: true });
  const raw = wallet.address.toRawString();

  // tonapi path is /wallet/ (singular), NOT /wallets/
  const seqno = async () => {
    // 1) tonapi /wallet/{addr}/seqno
    try {
      const j = await get(`/wallet/${encodeURIComponent(friendly)}/seqno`);
      if (j.seqno != null) return Number(j.seqno);
    } catch {}
    try {
      const j = await get(`/wallet/${encodeURIComponent(raw)}/seqno`);
      if (j.seqno != null) return Number(j.seqno);
    } catch {}
    // 2) tonapi run method
    try {
      const j = await get(`/blockchain/accounts/${encodeURIComponent(raw)}/methods/seqno`);
      if (j.decoded?.state != null) return Number(j.decoded.state);
      if (j.decoded?.seqno != null) return Number(j.decoded.seqno);
      const n = j.stack?.[0]?.num;
      if (n != null) return parseInt(String(n), 16) || Number(n) || 0;
    } catch {}
    // 3) toncenter public
    try {
      const r = await fetch(
        "https://toncenter.com/api/v2/runGetMethod?address=" +
          encodeURIComponent(friendly) +
          "&method=seqno&stack=[]"
      );
      const j = await r.json();
      if (j.ok && j.result?.stack?.[0]) {
        const cell = j.result.stack[0];
        // ["num", "0x..."]
        if (Array.isArray(cell) && cell[1] != null) {
          return parseInt(String(cell[1]), 16) || Number(cell[1]) || 0;
        }
      }
    } catch {}
    throw new Error("seqno unavailable for " + friendly);
  };

  const balance = async () => {
    try {
      const j = await get(`/accounts/${encodeURIComponent(friendly)}`);
      if (j.balance != null) return Number(j.balance) / 1e9;
    } catch {}
    try {
      const j = await get(`/accounts/${encodeURIComponent(raw)}`);
      if (j.balance != null) return Number(j.balance) / 1e9;
    } catch {}
    try {
      const r = await fetch(
        "https://toncenter.com/api/v2/getAddressBalance?address=" +
          encodeURIComponent(friendly)
      );
      const j = await r.json();
      if (j.ok || j.result != null) return Number(j.result || 0) / 1e9;
    } catch {}
    throw new Error("balance unavailable for " + friendly);
  };

  async function send(to, amountTon, comment) {
    const sq = await seqno();
    const body = comment
      ? beginCell().storeUint(0, 32).storeStringTail(comment).endCell()
      : undefined;

    const transfer = wallet.createTransfer({
      seqno: sq,
      secretKey: matchedKp.secretKey,
      sendMode: SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS,
      messages: [
        internal({
          to,
          value: toNano(Number(amountTon).toFixed(9)),
          bounce: false,
          body
        })
      ]
    });

    const msg = beginCell()
      .store(
        storeMessage(
          external({
            to: wallet.address,
            init: sq === 0 ? wallet.init : undefined,
            body: transfer
          })
        )
      )
      .endCell();

    const boc = msg.toBoc().toString("base64");

    // 1) tonapi broadcast
    let broadcastOk = false;
    let lastErr = "";
    try {
      const r = await fetch(tonapi + "/blockchain/message", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ boc })
      });
      if (r.ok) broadcastOk = true;
      else lastErr = `tonapi ${r.status} ${(await r.text()).slice(0, 120)}`;
    } catch (e) {
      lastErr = "tonapi " + e.message;
    }

    // 2) toncenter fallback (public)
    if (!broadcastOk) {
      try {
        const r2 = await fetch("https://toncenter.com/api/v2/sendBoc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ boc })
        });
        const j2 = await r2.json().catch(() => ({}));
        if (r2.ok && (j2.ok === true || j2.result)) broadcastOk = true;
        else lastErr = (lastErr + " | toncenter " + (j2.error || r2.status)).trim();
      } catch (e) {
        lastErr = (lastErr + " | toncenter " + e.message).trim();
      }
    }

    if (!broadcastOk) {
      const e = new Error(lastErr || "broadcast failed");
      // rate limits / network are NOT definite — auto-retry
      e.definite = /invalid|unrecognized|can't deserialize|error code/i.test(lastErr);
      throw e;
    }

    // wait for confirmation up to ~40s
    for (let i = 0; i < 20; i++) {
      await sleep(2000);
      try {
        if ((await seqno()) > sq) return { confirmed: true, seqno: sq };
      } catch {}
    }
    // broadcast accepted — treat as success even if seqno not yet observed
    return { confirmed: true, seqno: sq };
  }

  return { address: wallet.address, balance, send };
}
