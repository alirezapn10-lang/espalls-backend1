import { mnemonicToPrivateKey } from "@ton/crypto";
import { WalletContractV3R2, WalletContractV4, WalletContractV5R1, internal, external, storeMessage, SendMode } from "@ton/ton";
import { Address, beginCell, toNano } from "@ton/core";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseAddress(a) {
  try {
    return Address.parse(String(a || "").trim());
  } catch {
    return null;
  }
}

function tryCreateV5(publicKey, walletId) {
  try {
    return WalletContractV5R1.create({ workchain: 0, publicKey, walletId });
  } catch {
    return null;
  }
}

export async function createPayout({ mnemonic, treasury, tonapi, apiKey }) {
  const words = mnemonic.trim().split(/\s+/).filter(Boolean);
  if (words.length !== 12 && words.length !== 24) {
    throw new Error("Mnemonic must be 12 or 24 words, got " + words.length);
  }
  const kp = await mnemonicToPrivateKey(words);
  const target = Address.parse(treasury);
  let wallet = null;

  // V5R1 – try number ids and object ids (Tonkeeper / Gram)
  const numberIds = [698983191, 2147483409, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  for (const id of numberIds) {
    const w = tryCreateV5(kp.publicKey, id);
    if (w && w.address.equals(target)) {
      wallet = w;
      break;
    }
  }

  if (!wallet) {
    const objectIds = [
      // MyTonWallet default W5 uses networkGlobalId without an explicit context.
      { networkGlobalId: -239 },
      { networkGlobalId: -239, context: 0 },
      { networkGlobalId: -239, context: 1 },
      { networkGlobalId: -3, context: 0 },
      { networkGlobalId: -239, context: { walletVersion: "v5r1", workchain: 0, subwalletNumber: 0 } },
    ];
    for (const walletId of objectIds) {
      const w = tryCreateV5(kp.publicKey, walletId);
      if (w && w.address.equals(target)) {
        wallet = w;
        break;
      }
    }
  }

  // V4 / V3
  if (!wallet) {
    for (const W of [WalletContractV4, WalletContractV3R2]) {
      try {
        const w = W.create({ workchain: 0, publicKey: kp.publicKey });
        if (w.address.equals(target)) {
          wallet = w;
          break;
        }
      } catch {}
    }
  }

  if (!wallet) {
    throw new Error(
      "TREASURY_MNEMONIC does not belong to TREASURY_ADDRESS (derived key does not match this wallet)"
    );
  }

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
      : void 0;
    const transfer = wallet.createTransfer({
      seqno: sq,
      secretKey: kp.secretKey,
      sendMode: SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS,
      messages: [
        internal({
          to,
          value: toNano(amountTon.toFixed(9)),
          bounce: false,
          body,
        }),
      ],
    });
    const msg = beginCell()
      .store(
        storeMessage(
          external({
            to: wallet.address,
            init: sq === 0 ? wallet.init : void 0,
            body: transfer,
          })
        )
      )
      .endCell();
    const r = await fetch(tonapi + "/blockchain/message", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ boc: msg.toBoc().toString("base64") }),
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
