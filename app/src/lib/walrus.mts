/**
 * Payment receipts on Walrus, published through Morse.
 *
 * When a customer pays an invoice in USDC on Arc, Bursar writes a receipt (invoice, amount,
 * payer, Arc transaction and the agent's reason for matching it) to Walrus. Walrus holds the
 * bytes, Sui records the entry, and anyone can read the receipt back by its blob id and check it
 * against the Arc transaction. Testnet only for now.
 */
import { createHash } from "node:crypto";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { TESTNET_WALRUS_PACKAGE_CONFIG } from "@mysten/walrus";
import {
  addEntryFromBytes,
  createCollection,
  createPublication,
  DefaultWalrusWriteAdapter,
  KeypairAdapter,
  morseConfig,
} from "@arcadiasystems/morse-sdk";

export const COLLECTION = "receipts";
export const AGGREGATOR = "https://aggregator.walrus-testnet.walrus.space";
export const blobUrl = (blobId: string) => `${AGGREGATOR}/v1/blobs/${blobId}`;
export const suiTxUrl = (digest: string) => `https://suiscan.xyz/testnet/tx/${digest}`;

export type Receipt = {
  app: "Bursar";
  kind: "payment-receipt";
  version: 1;
  invoice: string;
  amount: string; // USDC, as written on the invoice
  currency: "USDC";
  network: { name: "Arc Testnet"; chainId: number };
  from: string;
  to: string;
  txHash: string;
  blockNumber: string;
  paidAt: string; // block time, ISO
  explorer: string;
  agent: { action: "match"; reason: string };
  storedAt: string;
};

export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

export function encodeReceipt(r: Receipt) {
  return new TextEncoder().encode(JSON.stringify(r, null, 2));
}

export type Morse = {
  client: SuiGrpcClient;
  keypair: Ed25519Keypair;
  address: string;
  config: ReturnType<typeof morseConfig>;
};

export function connectMorse(suiPrivateKey: string): Morse {
  const config = morseConfig({ network: "testnet" });
  const client = new SuiGrpcClient({ network: "testnet", baseUrl: config.rpcUrl });
  const keypair = Ed25519Keypair.fromSecretKey(suiPrivateKey);
  return { client, keypair, config, address: keypair.toSuiAddress() };
}

/** SUI (for gas) and WAL (for storage) the publishing wallet holds, in whole tokens. */
export async function suiBalances(m: Morse) {
  const { balances } = await m.client.core.listBalances({ owner: m.address });
  const pick = (end: string) => balances.find((b) => b.coinType.endsWith(end));
  const toTokens = (v?: string) => Number(v ?? 0) / 1e9;
  const wal = pick("::wal::WAL");
  return { sui: toTokens(pick("::sui::SUI")?.balance), wal: toTokens(wal?.balance), walType: wal?.coinType };
}

/** Swap some testnet SUI for WAL at Walrus's own testnet exchange (1 SUI = 1 WAL). */
export async function getTestnetWal(m: Morse, sui: number) {
  const mist = BigInt(Math.round(sui * 1e9));
  let last: unknown;
  for (const exchangeId of TESTNET_WALRUS_PACKAGE_CONFIG.exchangeIds ?? []) {
    try {
      const { object } = await m.client.core.getObject({ objectId: exchangeId });
      const pkg = object.type.split("::")[0];
      const tx = new Transaction();
      const [coin] = tx.splitCoins(tx.gas, [mist]);
      const wal = tx.moveCall({ target: `${pkg}::wal_exchange::exchange_all_for_wal`, arguments: [tx.object(exchangeId), coin] });
      tx.transferObjects([wal], m.address);
      const res = await m.client.core.signAndExecuteTransaction({ transaction: tx, signer: m.keypair });
      if (res.$kind === "Transaction") {
        await m.client.core.waitForTransaction({ digest: res.Transaction.digest });
        return res.Transaction.digest;
      }
      last = new Error(`exchange ${exchangeId} failed`);
    } catch (e) {
      last = e; // that exchange may be empty: try the next one
    }
  }
  throw last ?? new Error("No WAL exchange available on testnet");
}

/** One-time: a Morse publication for this business, with a "receipts" collection. */
export async function createReceiptBook(m: Morse, businessName: string) {
  const adapter = KeypairAdapter.fromSecretKey(m.keypair.getSecretKey(), m.client);
  const slug = `bursar-${businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}-${Date.now()}`;
  const pub = await createPublication(adapter, m.config, { name: `${businessName} receipts (Bursar)`, slug });
  await createCollection(adapter, m.config, {
    publicationId: pub.publicationId,
    publisherCapId: pub.publisherCapId,
    name: COLLECTION,
    storageMode: "blob",
  });
  return { publicationId: String(pub.publicationId), publisherCapId: String(pub.publisherCapId), slug };
}

/** Store a receipt on Walrus as a Morse entry. Returns the Morse entry id and the Walrus blob id. */
export async function storeReceipt(m: Morse, book: { publicationId: string; publisherCapId: string }, r: Receipt) {
  const adapter = KeypairAdapter.fromSecretKey(m.keypair.getSecretKey(), m.client);
  const walrus = DefaultWalrusWriteAdapter.fromConfig({ network: "testnet", suiClient: m.client }, m.keypair);
  const bytes = encodeReceipt(r);
  const entry = await addEntryFromBytes(adapter, m.config, {
    walrus,
    publicationId: book.publicationId as any,
    publisherCapId: book.publisherCapId as any,
    collectionName: COLLECTION,
    name: `${r.invoice}-${r.txHash.slice(2, 10)}`.toLowerCase(),
    bytes,
    contentType: "application/json",
    upload: { epochs: 30, deletable: false },
  });
  return {
    entryId: entry.entryId,
    blobId: String(entry.blobId),
    blobObjectId: String(entry.blobObjectId),
    suiDigest: entry.digest,
    sha256: sha256(bytes),
  };
}

/** Anyone can do this: fetch the receipt from a public Walrus aggregator by its blob id. */
export async function readReceipt(blobId: string) {
  const res = await fetch(blobUrl(blobId));
  if (!res.ok) throw new Error(`Walrus aggregator answered ${res.status} for ${blobId}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { receipt: JSON.parse(new TextDecoder().decode(bytes)) as Receipt, sha256: sha256(bytes) };
}
