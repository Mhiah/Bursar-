/**
 * Payment receipts on Walrus, published through Morse.
 *
 * When a customer pays an invoice in USDC on Arc, Bursar writes a receipt (invoice, amount,
 * payer, Arc transaction and the agent's reason for matching it) to Walrus. Walrus holds the
 * bytes, Sui records the entry, and anyone can read the receipt back by its blob id and check it
 * against the Arc transaction. Runs on Sui/Walrus mainnet (real SUI and WAL) or testnet.
 */
import { createHash } from "node:crypto";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { TESTNET_WALRUS_PACKAGE_CONFIG, WalrusClient } from "@mysten/walrus";
import {
  addEntryFromBytes,
  createCollection,
  createPublication,
  DefaultWalrusWriteAdapter,
  KeypairAdapter,
  morseConfig,
} from "@arcadiasystems/morse-sdk";

export const COLLECTION = "receipts";
export type SuiNet = "mainnet" | "testnet";
export const AGGREGATOR: Record<SuiNet, string> = {
  mainnet: "https://aggregator.walrus-mainnet.walrus.space",
  testnet: "https://aggregator.walrus-testnet.walrus.space",
};
/** How long a receipt is kept. Mainnet epochs are 2 weeks (26 is about a year), testnet epochs 1 day. */
export const EPOCHS: Record<SuiNet, number> = { mainnet: 26, testnet: 30 };
export const blobUrl = (blobId: string, net: SuiNet) => `${AGGREGATOR[net]}/v1/blobs/${blobId}`;
export const suiTxUrl = (digest: string, net: SuiNet) => `https://suiscan.xyz/${net}/tx/${digest}`;

export type Receipt = {
  app: "Bursar";
  kind: "payment-receipt";
  version: 1;
  invoice: string;
  amount: string; // USDC, as written on the invoice
  currency: "USDC";
  network: { name: "Arc Mainnet" | "Arc Testnet"; chainId: number };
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
  net: SuiNet;
};

export function connectMorse(suiPrivateKey: string, net: SuiNet): Morse {
  const config = morseConfig({ network: net });
  const client = new SuiGrpcClient({ network: net, baseUrl: process.env.SUI_RPC_URL || config.rpcUrl });
  const keypair = Ed25519Keypair.fromSecretKey(suiPrivateKey);
  return { client, keypair, config, net, address: keypair.toSuiAddress() };
}

const walrusClient = (m: Morse) => new WalrusClient({ network: m.net, suiClient: m.client as any });

/** What storing one receipt of this many bytes costs, read from Walrus on chain, in WAL. Gas (SUI) is extra. */
export async function storageCostWal(m: Morse, bytes: number) {
  const { totalCost } = await walrusClient(m).storageCost(bytes, EPOCHS[m.net]);
  return Number(totalCost) / 1e9;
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
  if (m.net !== "testnet") throw new Error("On mainnet WAL has to be bought (for example on an exchange or a Sui swap) and sent to the receipt wallet.");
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
  const walrus = new DefaultWalrusWriteAdapter({ client: walrusClient(m), signer: m.keypair });
  const bytes = encodeReceipt(r);
  const entry = await addEntryFromBytes(adapter, m.config, {
    walrus,
    publicationId: book.publicationId as any,
    publisherCapId: book.publisherCapId as any,
    collectionName: COLLECTION,
    name: `${r.invoice}-${r.txHash.slice(2, 10)}`.toLowerCase(),
    bytes,
    contentType: "application/json",
    upload: { epochs: EPOCHS[m.net], deletable: true },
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
export async function readReceipt(blobId: string, net: SuiNet) {
  const res = await fetch(blobUrl(blobId, net));
  if (!res.ok) throw new Error(`Walrus aggregator answered ${res.status} for ${blobId}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { receipt: JSON.parse(new TextDecoder().decode(bytes)) as Receipt, sha256: sha256(bytes) };
}
