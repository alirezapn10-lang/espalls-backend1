import crypto from "node:crypto";
import {
  Address, Cell, contractAddress, loadStateInit,
  domainSignVerify,
  WalletContractV1R1, WalletContractV1R2, WalletContractV1R3,
  WalletContractV2R1, WalletContractV2R2,
  WalletContractV3R1, WalletContractV3R2,
  WalletContractV4, WalletContractV5R1
} from "@ton/ton";

function keyReader(version, slice) {
  if (version <= 2) {
    slice.loadUint(32);
    return slice.loadBuffer(32);
  }
  if (version === 3) {
    slice.loadUint(32);
    slice.loadUint(32);
    return slice.loadBuffer(32);
  }
  if (version === 4) {
    slice.loadUint(32);
    slice.loadUint(32);
    return slice.loadBuffer(32);
  }
  if (version === 5) {
    slice.loadBoolean();
    slice.loadUint(32);
    slice.loadUint(32);
    return slice.loadBuffer(32);
  }
  return null;
}

const supported = [
  [WalletContractV1R1, 1], [WalletContractV1R2, 1], [WalletContractV1R3, 1],
  [WalletContractV2R1, 2], [WalletContractV2R2, 2],
  [WalletContractV3R1, 3], [WalletContractV3R2, 3],
  [WalletContractV4, 4], [WalletContractV5R1, 5]
].map(([Contract, version]) => ({
  version,
  code: Contract.create({ workchain: 0, publicKey: Buffer.alloc(32) }).init.code
}));

function extractPublicKey(stateInit) {
  if (!stateInit.code || !stateInit.data) throw new Error("Unsupported wallet state");
  for (const item of supported) {
    if (!item.code.equals(stateInit.code)) continue;
    const key = keyReader(item.version, stateInit.data.beginParse());
    if (key && key.length === 32) return key;
  }
  throw new Error("This wallet contract version is not supported for proof verification");
}

export function verifyTonProof(input, expectedDomain) {
  try {
    if (!input || input.network !== "-239") throw new Error("Only TON mainnet is supported");
    const { address, public_key, proof } = input;
    if (!address || !proof || typeof proof.payload !== "string" || !proof.state_init) throw new Error("Missing proof fields");
    if (typeof public_key !== "string" || !/^[0-9a-f]{64}$/i.test(public_key)) throw new Error("Missing or invalid wallet public key");
    if (!/^[0-9a-f]{64}$/i.test(proof.payload)) throw new Error("Invalid challenge");
    if (typeof proof.signature !== "string") throw new Error("Missing signature");
    const signature = Buffer.from(proof.signature, "base64");
    if (signature.length !== 64) throw new Error("Invalid signature size");

    const wantedAddress = Address.parse(address);
    if (wantedAddress.workChain !== 0) throw new Error("Unsupported workchain");
    const stateInitCell = Cell.fromBase64(proof.state_init);
    const stateInit = loadStateInit(stateInitCell.beginParse());
    const derivedAddress = contractAddress(wantedAddress.workChain, stateInit);
    if (!derivedAddress.equals(wantedAddress)) throw new Error("Wallet state does not match address");

    const publicKey = extractPublicKey(stateInit);
    const claimed = Buffer.from(public_key, "hex");
    if (!crypto.timingSafeEqual(publicKey, claimed)) throw new Error("Public key mismatch");

    const domain = proof.domain?.value;
    if (domain !== expectedDomain) throw new Error("Proof domain mismatch");
    const domainBytes = Buffer.from(domain, "utf8");
    if (proof.domain.lengthBytes !== domainBytes.length) throw new Error("Invalid domain length");
    const timestamp = Number(proof.timestamp);
    if (!Number.isSafeInteger(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 600)
      throw new Error("Proof expired");

    const workchain = Buffer.alloc(4);
    workchain.writeInt32BE(wantedAddress.workChain);
    const domainLength = Buffer.alloc(4);
    domainLength.writeUInt32LE(domainBytes.length);
    const ts = Buffer.alloc(8);
    ts.writeBigUInt64LE(BigInt(timestamp));
    const message = Buffer.concat([
      Buffer.from("ton-proof-item-v2/", "utf8"),
      workchain,
      wantedAddress.hash,
      domainLength,
      domainBytes,
      ts,
      Buffer.from(proof.payload, "utf8")
    ]);
    const messageHash = crypto.createHash("sha256").update(message).digest();
    const digest = crypto.createHash("sha256")
      .update(Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.from("ton-connect"), messageHash]))
      .digest();

    const valid = domainSignVerify({
      data: digest,
      signature,
      publicKey,
      domain: { type: "empty" }
    });
    if (!valid) throw new Error("Wallet signature is invalid");
    return { address: wantedAddress.toRawString(), publicKey: publicKey.toString("hex") };
  } catch (error) {
    return { error: error?.message || "Invalid wallet proof" };
  }
}
