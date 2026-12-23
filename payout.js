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
  if (words.length !== 24 && words.length !== 12) {
    throw new Error(`Invalid mnemonic length: ${words.length} words (need 12 or 24)`);
  }

  const kp = await mnemonicToPrivateKey(words);
  const target = Address.parse(treasury);

  // لیست نسخه‌هایی که امتحان می‌کنیم (به ترتیب احتمال)
  const tryList = [
    // V5 با walletId مخصوص MyTonWallet / Tonkeeper (mainnet)
    () => WalletContractV5R1.create({
      workchain: 0,
      publicKey: kp.publicKey,
      walletId: { networkGlobalId: -239 }   // mainnet
    }),
    // V5 پیش‌فرض کتابخانه
    () => WalletContractV5R1.create({
      workchain: 0,
      publicKey: kp.publicKey
    }),
    // V4R2 (رایج‌ترین)
    () => WalletContractV4.create({
      workchain: 0,
      publicKey: kp.publicKey
    }),
    // V3R2
    () => WalletContractV3R2.create({
      workchain: 0,
      publicKey: kp.publicKey
    }),
    // V3R1
    () => WalletContractV3R1.create({
      workchain: 0,
      publicKey: kp.publicKey
    }),
  ];

  let wallet = null;
  const derived = [];

  for (const create of tryList) {
    try {
      const w = create();
      const addr = w.address;
      derived.push({
        bounceable: addr.toString({ bounceable: true }),
        nonBounceable: addr.toString({ bounceable: false }),
        raw: addr.toRawString()
      });

      if (addr.equals(target)) {
        wallet = w;
        break;
      }
    } catch (e) {
      // رد می‌شیم
    }
  }

  if (!wallet) {
    console.error("=== آدرس‌هایی که از عبارت بازیابی ساخته شدن ===");
    derived.forEach((d, i) => {
      console.error(`#${i + 1}:`);
      console.error(`  UQ (non-bounce): ${d.nonBounceable}`);
      console.error(`  EQ (bounce)    : ${d.bounceable}`);
    });
    console.error("آدرس هدف (TREASURY_ADDRESS):", target.toString({ bounceable: false }));
    throw new Error("TREASURY_MNEMONIC does not belong to TREASURY_ADDRESS");
  }

  console.log("Matched wallet address:", wallet.address.toString({ bounceable: false }));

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
