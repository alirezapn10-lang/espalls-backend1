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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseAddress(a) {
  try {
    return Address.parse(String(a || "").trim());
  } catch {
    return null;
  }
}

export async function createPayout({ mnemonic, treasury, tonapi, apiKey }) {
  const words = mnemonic.trim().split(/\s+/).filter(Boolean);

  if (words.length !== 12 && words.length !== 24) {
    throw new Error(`Invalid mnemonic length: ${words.length} (need 12 or 24)`);
  }

  let kp;
  try {
    kp = await mnemonicToPrivateKey(words);
  } catch (e) {
    throw new Error("Failed to derive key from mnemonic: " + e.message);
  }

  const target = Address.parse(treasury);

  const tryCreate = [
    // V5 با walletId مخصوص MyTonWallet / Tonkeeper (mainnet)
    () =>
      WalletContractV5R1.create({
        workchain: 0,
        publicKey: kp.publicKey,
        walletId: { networkGlobalId: -239 }
      }),
    // V5 پیش‌فرض
    () =>
      WalletContractV5R1.create({
        workchain: 0,
        publicKey: kp.publicKey
      }),
    // V4R2
    () =>
      WalletContractV4.create({
        workchain: 0,
        publicKey: kp.publicKey
      }),
    // V3R2
    () =>
      WalletContractV3R2.create({
        workchain: 0,
        publicKey: kp.publicKey
      }),
    // V3R1
    () =>
      WalletContractV3R1.create({
        workchain: 0,
        publicKey: kp.publicKey
      })
  ];

  let wallet = null;
  const derived = [];

  for (const create of tryCreate) {
    try {
      const w = create();
      const addr = w.address;
      derived.push({
        nonBounceable: addr.toString({ bounceable: false }),
        bounceable: addr.toString({ bounceable: true })
      });

      if (addr.equals(target)) {
        wallet = w;
        break;
      }
    } catch {}
  }

  if (!wallet) {
    console.error("=== آدرس‌های ساخته‌شده از TREASURY_MNEMONIC ===");
    derived.forEach((d, i) => {
      console.error(`#${i + 1}  UQ: ${d.nonBounceable}`);
      console.error(`       EQ: ${d.bounceable}`);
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
      secretKey: kp.secretKey,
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
