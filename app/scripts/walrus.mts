/**
 * Bursar x Walrus (testnet): a customer pays an invoice in USDC on Arc, and Bursar stores the
 * receipt on Walrus through Morse, so anyone can check it later.
 *
 *   npm run walrus -- setup                     make the test wallets (keys stay in app/.walrus/, never printed)
 *   npm run walrus -- status                    balances on Arc testnet and Sui testnet
 *   npm run walrus -- wal [sui]                 swap testnet SUI for WAL (default 0.5)
 *   npm run walrus -- pay <invoice> <amount>    pay the invoice in USDC on Arc, store the receipt on Walrus
 *   npm run walrus -- verify <blobId>           read a receipt from Walrus and check it against Arc
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { createPublicClient, createWalletClient, defineChain, formatUnits, getAddress, http, parseEventLogs, parseUnits, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { erc20Abi } from "viem";
import {
  blobUrl,
  connectMorse,
  createReceiptBook,
  getTestnetWal,
  readReceipt,
  storeReceipt,
  suiBalances,
  suiTxUrl,
  type Receipt,
} from "../src/lib/walrus.mts";

// Same as src/lib/arc.ts (kept here because this script runs as an ES module).
const arcTestnet = defineChain({
  id: 5042002,
  name: "Arc Testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.arc.io"] } },
  blockExplorers: { default: { name: "Arcscan", url: "https://explorer.testnet.arc.io" } },
  testnet: true,
});
/** USDC's ERC-20 interface on Arc (6 decimals). */
const USDC = "0x3600000000000000000000000000000000000000" as const;
const DIR = path.join(process.cwd(), ".walrus");
const STATE = path.join(DIR, "state.json");

type State = {
  business: string;
  customerKey: Hex; // pays the invoice on Arc testnet
  businessKey: Hex; // receives it
  suiKey: string; // publishes receipts to Walrus
  book?: { publicationId: string; publisherCapId: string; slug: string };
  receipts: { invoice: string; txHash: string; entryId: number; blobId: string; at: string }[];
};

const load = (): State => {
  if (!existsSync(STATE)) throw new Error("Run `npm run walrus -- setup` first.");
  return JSON.parse(readFileSync(STATE, "utf8"));
};
const save = (s: State) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
};

const arc = createPublicClient({ chain: arcTestnet, transport: http(process.env.ARC_TESTNET_RPC_URL || undefined) });
const arcTx = (h: string) => `${arcTestnet.blockExplorers.default.url}/tx/${h}`;
const usdc = (a: Hex) => arc.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });

function addresses(s: State) {
  return {
    customer: privateKeyToAccount(s.customerKey).address,
    business: privateKeyToAccount(s.businessKey).address,
    sui: Ed25519Keypair.fromSecretKey(s.suiKey).toSuiAddress(),
  };
}

async function setup(name = "My business") {
  if (existsSync(STATE)) {
    console.log("Already set up. Your test wallets:");
  } else {
    save({
      business: name,
      customerKey: generatePrivateKey(),
      businessKey: generatePrivateKey(),
      suiKey: Ed25519Keypair.generate().getSecretKey(),
      receipts: [],
    });
    console.log("Made three test wallets. Their keys are saved in app/.walrus/state.json, on this computer only.");
  }
  const a = addresses(load());
  console.log(`
  Customer wallet (Arc testnet), pays the invoice:   ${a.customer}
  Business wallet (Arc testnet), receives it:        ${a.business}
  Receipt wallet (Sui testnet), stores receipts:     ${a.sui}

Next:
  1. https://faucet.circle.com  ->  Arc Testnet, USDC, paste the CUSTOMER wallet.
  2. https://faucet.sui.io      ->  Testnet, paste the RECEIPT wallet.
  3. npm run walrus -- wal      (swaps 0.5 test SUI for WAL, which pays Walrus storage)
  4. npm run walrus -- pay INV-1 1`);
}

async function status() {
  const s = load();
  const a = addresses(s);
  const m = connectMorse(s.suiKey);
  const [c, b, sb] = await Promise.all([usdc(a.customer), usdc(a.business), suiBalances(m)]);
  console.log(`Customer  ${a.customer}  ${formatUnits(c, 6)} USDC (Arc testnet)
Business  ${a.business}  ${formatUnits(b, 6)} USDC (Arc testnet)
Receipts  ${a.sui}  ${sb.sui} SUI, ${sb.wal} WAL (Sui testnet)
Receipt book: ${s.book ? s.book.slug : "not made yet (made on the first pay)"}
Receipts stored: ${s.receipts.length}`);
}

async function wal(amount = "0.5") {
  const s = load();
  const m = connectMorse(s.suiKey);
  const digest = await getTestnetWal(m, Number(amount));
  const sb = await suiBalances(m);
  console.log(`Swapped ${amount} SUI for WAL: ${suiTxUrl(digest)}\nNow ${sb.sui} SUI, ${sb.wal} WAL.`);
}

async function pay(invoice: string, amount: string) {
  if (!invoice || !amount) throw new Error("Usage: npm run walrus -- pay INV-1 1");
  const s = load();
  const a = addresses(s);
  const m = connectMorse(s.suiKey);
  const value = parseUnits(amount, 6);

  // Check everything first, so nothing is half done.
  const [c, sb] = await Promise.all([usdc(a.customer), suiBalances(m)]);
  if (c < value + parseUnits("0.05", 6)) throw new Error(`The customer wallet has ${formatUnits(c, 6)} USDC. It needs ${amount} plus a little for gas. Use https://faucet.circle.com (Arc Testnet).`);
  if (sb.sui < 0.05) throw new Error(`The receipt wallet has ${sb.sui} SUI. Use https://faucet.sui.io (testnet) for ${a.sui}.`);
  if (sb.wal < 0.01) throw new Error(`The receipt wallet has no WAL. Run: npm run walrus -- wal`);

  // 1. The customer pays the invoice in USDC on Arc testnet.
  console.log(`1/4  Paying ${invoice}: ${amount} USDC from ${a.customer} to ${a.business} on Arc testnet...`);
  const wallet = createWalletClient({ account: privateKeyToAccount(s.customerKey), chain: arcTestnet, transport: http(process.env.ARC_TESTNET_RPC_URL || undefined) });
  const txHash = await wallet.writeContract({ address: USDC, abi: erc20Abi, functionName: "transfer", args: [a.business, value] });
  const rc = await arc.waitForTransactionReceipt({ hash: txHash });
  if (rc.status !== "success") throw new Error(`The Arc transaction failed: ${arcTx(txHash)}`);
  const block = await arc.getBlock({ blockNumber: rc.blockNumber });
  console.log(`     Paid: ${arcTx(txHash)}`);

  // 2. Bursar's agent checks the payment on chain before it writes a receipt.
  const t = parseEventLogs({ abi: erc20Abi, logs: rc.logs, eventName: "Transfer" }).find((l) => getAddress(l.address) === getAddress(USDC));
  if (!t || getAddress(t.args.to) !== getAddress(a.business) || t.args.value !== value) throw new Error("The Arc transaction doesn't show this payment.");
  const receipt: Receipt = {
    app: "Bursar",
    kind: "payment-receipt",
    version: 1,
    invoice,
    amount,
    currency: "USDC",
    network: { name: "Arc Testnet", chainId: arcTestnet.id },
    from: getAddress(t.args.from),
    to: getAddress(t.args.to),
    txHash,
    blockNumber: rc.blockNumber.toString(),
    paidAt: new Date(Number(block.timestamp) * 1000).toISOString(),
    explorer: arcTx(txHash),
    agent: { action: "match", reason: `The exact amount due on ${invoice} (${amount} USDC) arrived in the business wallet in one USDC transfer on Arc.` },
    storedAt: new Date().toISOString(),
  };
  console.log(`2/4  Checked on Arc: ${amount} USDC arrived in block ${rc.blockNumber}. Matched to ${invoice}.`);

  // 3. Store the receipt on Walrus through Morse.
  if (!s.book) {
    console.log("     First receipt: making this business's receipt book on Morse...");
    s.book = await createReceiptBook(m, s.business);
    save(s);
  }
  console.log("3/4  Storing the receipt on Walrus through Morse (can take a minute)...");
  let stored: Awaited<ReturnType<typeof storeReceipt>> | undefined;
  for (let i = 1; !stored; i++) {
    try {
      stored = await storeReceipt(m, s.book, receipt);
    } catch (e: any) {
      console.log(`     Try ${i} failed: ${e?.message ?? e}${e?.cause ? `\n     Cause: ${e.cause?.message ?? e.cause}` : ""}`);
      if (i >= 4) throw e;
      receipt.storedAt = new Date().toISOString(); // fresh bytes for the retry
      console.log("     Trying again in 10 seconds...");
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  s.receipts.push({ invoice, txHash, entryId: stored.entryId, blobId: stored.blobId, at: receipt.storedAt });
  save(s);

  // 4. Read it back from a public Walrus aggregator, like anyone else would.
  console.log("4/4  Reading it back from Walrus...");
  const back = await readReceipt(stored.blobId).catch(() => null);
  const same = back?.sha256 === stored.sha256;
  console.log(`
Done.
  Invoice:          ${invoice}, ${amount} USDC
  Arc transaction:  ${arcTx(txHash)}
  Walrus blob ID:   ${stored.blobId}
  Morse entry ID:   ${stored.entryId} (publication ${s.book.publicationId}, collection "receipts")
  Sui transaction:  ${suiTxUrl(stored.suiDigest)}
  Open receipt:     ${blobUrl(stored.blobId)}
  Read back:        ${back ? (same ? "matches what was stored" : "DIFFERENT from what was stored") : "not available yet, try verify in a minute"}`);
}

async function verify(blobId: string) {
  if (!blobId) throw new Error("Usage: npm run walrus -- verify <blobId>");
  const { receipt: r, sha256 } = await readReceipt(blobId);
  console.log(`Receipt from Walrus (sha256 ${sha256}):\n  ${r.invoice}, ${r.amount} ${r.currency}, from ${r.from} to ${r.to}`);
  const rc = await arc.getTransactionReceipt({ hash: r.txHash as Hex });
  const t = parseEventLogs({ abi: erc20Abi, logs: rc.logs, eventName: "Transfer" }).find(
    (l) => getAddress(l.address) === getAddress(USDC) && getAddress(l.args.to) === getAddress(r.to),
  );
  const ok = rc.status === "success" && !!t && getAddress(t.args.from) === getAddress(r.from) && t.args.value === parseUnits(r.amount, 6);
  console.log(ok ? `Checked against Arc: the transaction is real and matches the receipt. ${r.explorer}` : `Does NOT match the Arc transaction ${r.explorer}`);
  if (!ok) process.exitCode = 1;
}

const [cmd, ...args] = process.argv.slice(2);
const run: Record<string, (...a: string[]) => Promise<void>> = { setup: (...n) => setup(n.join(" ") || undefined), status, wal, pay, verify };
if (!run[cmd]) {
  console.log("Commands: setup [business name] | status | wal [sui] | pay <invoice> <amount> | verify <blobId>");
} else {
  run[cmd](...args).catch((e) => {
    console.error(`\n${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
