import { mnemonicToPrivateKey } from "@ton/crypto";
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
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseAddress(a) {
  try {
    return Address.parse(String(a || "").trim());
  } catch {
    return null;
  }
}

async function deriveKeyPairs(words) {
  const pairs = [];

  // 1) روش استاندارد TON (معمولاً برای ۲۴ کلمه)
  try {
    const kp = await mnemonicToPrivateKey(words);
    pairs.push({ name: "ton-standard", kp });
  } catch {}

  // 2) روش BIP39 + SLIP-0010 مسیر m/44'/607'/0' (MyTonWallet / multichain ۱۲ کلمه)
  try {
    const seed = mnemonicToSeedSync(words.join(" "));
    const hd = HDKey.fromMasterSeed(seed);
    const child = hd.derive("m/44'/607'/0'");
    if (child.privateKey) {
      // Ed25519 key from the private key bytes
      const { keyPairFromSeed } = await import("@ton/crypto");
      const kp = keyPairFromSeed(Buffer.from(child.privateKey));
      pairs.push({ name: "bip39-m44-607-0", kp });
    }
  } catch (e) {
    console.error("bip39 derive error", e.message);
  }

  // 3) بعضی ولت‌ها از m/44'/607'/0'/0'/0' استفاده می‌کنن
  try {
    const seed = mnemonicToSeedSync(words.join(" "));
    const hd = HDKey.fromMasterSeed(seed);
    const child = hd.derive("m/44'/607'/0'/0'/0'");
    if (child.privateKey) {
      const { keyPairFromSeed } = await import("@ton/crypto");
      const kp = keyPairFromSeed(Buffer.from(child.privateKey));
      pairs.push({ name: "bip39-m44-607-0-0-0", kp });
    }
  } catch {}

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

  const raw = wallet.address.toRawString();
  const seqno = async () => Number((await get(`/wallets/${raw}/seqno`)).seqno || 0);
  const balance = async () => Number((await get(`/accounts/${raw}`)).balance) / 1e9;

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
          value: toNano(amountTon.toFixed(9)),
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

    const r = await fetch(tonapi + "/blockchain/message", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ boc: msg.toBoc().toString("base64") })
    });

    if (!r.ok) {
      const e = new Error(`broadcast ${r.status} ${(await r.text()).slice(0, 150)}`);
      e.definite = true;
      throw e;
    }

    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      try {
        if ((await seqno()) > sq) return { confirmed: true, seqno: sq };
      } catch {}
    }
    return { confirmed: false, seqno: sq };
  }

  return { address: wallet.address, balance, send };
}
