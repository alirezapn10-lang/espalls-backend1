import { mnemonicToPrivateKey } from "@ton/crypto";
import { createHmac, pbkdf2Sync, createPrivateKey, createPublicKey } from "node:crypto";

function deriveMyTonWalletBip39KeyPair(words, accountIndex = 0) {
  // MyTonWallet multichain mnemonic: BIP39 seed + SLIP-0010 Ed25519.
  const phrase = words.join(" ").normalize("NFKD");
  const seed = pbkdf2Sync(phrase, "mnemonic", 2048, 64, "sha512");
  const hmac512 = (key, data) => createHmac("sha512", key).update(data).digest();
  let I = hmac512(Buffer.from("ed25519 seed", "utf8"), seed);
  let key = I.subarray(0, 32);
  let chainCode = I.subarray(32);
  for (const index of [44, 607, accountIndex]) {
    const childIndex = Buffer.alloc(4);
    childIndex.writeUInt32BE(index + 0x80000000);
    I = hmac512(chainCode, Buffer.concat([Buffer.from([0]), key, childIndex]));
    key = I.subarray(0, 32);
    chainCode = I.subarray(32);
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), key]),
    format: "der",
    type: "pkcs8",
  });
  const publicDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKey = Buffer.from(publicDer).subarray(-32);
  return { publicKey, secretKey: Buffer.concat([key, publicKey]) };
}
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
  // MyTonWallet 12-word phrases are BIP39 multichain phrases, not TON-native mnemonics.
  // 24-word TON-native phrases continue to use @ton/crypto's TON derivation.
  const kp = words.length === 12
    ? deriveMyTonWalletBip39KeyPair(words, 0)
    : await mnemonicToPrivateKey(words);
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
