/**
 * Bursar x Walrus: a customer pays an invoice in USDC on Arc, and Bursar stores the receipt on
 * Walrus through Morse, so anyone can check it later.
 *
 * Mainnet (the default: real SUI and WAL on Sui, real payments on Arc mainnet):
 *   npm run walrus -- setup [business name]        make the receipt wallet (key stays in app/.walrus/mainnet.json)
 *   npm run walrus -- status                       SUI and WAL in the receipt wallet
 *   npm run walrus -- cost                         what one receipt costs to store, read from Walrus
 *   npm run walrus -- receipt <invoice> <arcTx>    store the receipt for a payment already made on Arc mainnet
 *   npm run walrus -- verify <blobId>              read a receipt from Walrus and check it against Arc
 *
 * Testnet (add --testnet to any command; free faucet money, the old challenge demo):
 *   setup | status | wal [sui] | pay <invoice> <amount> | receipt | verify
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
  encodeReceipt,
  EPOCHS,
  getTestnetWal,
  readReceipt,
  storageCostWal,
  storeReceipt,
  suiBalances,
  suiTxUrl,
  type Receipt,
  type SuiNet,
} from "../src/lib/walrus.mts";

const argv = process.argv.slice(2);
const NET: SuiNet = argv.includes("--testnet") ? "testnet" : "mainnet";
const MAIN = NET === "mainnet";

// Same as src/lib/arc.ts (kept here because this script runs as an ES module).
const arcTestnet = defineChain({
  id: 5042002,
  name: "Arc Testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.arc.io"] } },
  blockExplorers: { default: { name: "Arcscan", url: "https://explorer.testnet.arc.io" } },
  testnet: true,
});
const arcMainnet = defineChain({
  id: 5042,
  name: "Arc",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.arc.io"] } },
  blockExplorers: { default: { name: "Arcscan", url: "https://explorer.arc.io" } },
});
const arcChain = MAIN ? arcMainnet : arcTestnet;
const ARC_RPC = (MAIN ? process.env.ARC_RPC_URL : process.env.ARC_TESTNET_RPC_URL) || undefined;
// Public Arc RPCs don't all keep old transactions, so lookups try each one in turn (same list as Bursar Admin).
const ARC_RPCS = [
  ...(ARC_RPC ? [ARC_RPC] : []),
  ...(MAIN
    ? ["https://rpc.mainnet.arc.io", "https://rpc.drpc.mainnet.arc.io", "https://rpc.blockdaemon.mainnet.arc.io", "https://rpc.quicknode.mainnet.arc.io", "https://arc.drpc.org"]
    : ["https://rpc.testnet.arc.io"]),
];
/** USDC's ERC-20 interface on Arc (6 decimals). */
const USDC = "0x3600000000000000000000000000000000000000" as const;
const DIR = path.join(process.cwd(), ".walrus");
// Mainnet and testnet keep separate wallets, so the two never mix.
const STATE = path.join(DIR, MAIN ? "mainnet.json" : "state.json");

type State = {
  business: string;
  customerKey?: Hex; // testnet only: pays the invoice on Arc testnet
  businessKey?: Hex; // testnet only: receives it
  suiKey: string; // publishes receipts to Walrus
  book?: { publicationId: string; publisherCapId: string; slug: string };
  receipts: { invoice: string; txHash: string; entryId: number; blobId: string; at: string }[];
};

const load = (): State => {
  if (!existsSync(STATE)) throw new Error(`Run \`npm run walrus -- setup${MAIN ? "" : " --testnet"}\` first.`);
  return JSON.parse(readFileSync(STATE, "utf8"));
};
const save = (s: State) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
};

const arc = createPublicClient({ chain: arcChain, transport: http(ARC_RPC) });
const arcTx = (h: string) => `${arcChain.blockExplorers.default.url}/tx/${h}`;
const netName = MAIN ? "mainnet" : "testnet";
/** Find a transaction on Arc, trying every RPC until one has it. Returns the receipt and its block. */
async function findArcTx(hash: Hex) {
  const misses: string[] = [];
  for (const url of ARC_RPCS) {
    const c = createPublicClient({ chain: arcChain, transport: http(url, { timeout: 20_000, retryCount: 1 }) });
    try {
      const rc = await c.getTransactionReceipt({ hash });
      const block = await c.getBlock({ blockNumber: rc.blockNumber });
      return { rc, block };
    } catch (e: any) {
      misses.push(`${new URL(url).host}: ${(e?.shortMessage ?? e?.message ?? String(e)).split("\n")[0]}`);
    }
  }
  throw new Error(`No Arc ${netName} RPC could find ${hash}. Check it is an Arc ${netName} transaction hash (from the explorer, not a wallet address).\n  ${misses.join("\n  ")}`);
}
const usdc = (a: Hex) => arc.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });

function addresses(s: State) {
  if (!s.customerKey || !s.businessKey) throw new Error("pay is for testnet only. On mainnet use: npm run walrus -- receipt <invoice> <arcTx>");
  return {
    customer: privateKeyToAccount(s.customerKey).address,
    business: privateKeyToAccount(s.businessKey).address,
    sui: Ed25519Keypair.fromSecretKey(s.suiKey).toSuiAddress(),
  };
}

async function setup(name = "My business") {
  if (MAIN) {
    if (!existsSync(STATE)) {
      save({ business: name, suiKey: Ed25519Keypair.generate().getSecretKey(), receipts: [] });
      console.log("Made the receipt wallet (Sui mainnet). Its key is saved in app/.walrus/mainnet.json, on this computer only. Back that file up.");
    } else console.log("Already set up.");
    const s = load();
    console.log(`
  Receipt wallet (Sui mainnet), stores receipts:   ${Ed25519Keypair.fromSecretKey(s.suiKey).toSuiAddress()}
  Business name on the receipt book:               ${s.business}

Next:
  1. npm run walrus -- cost       (shows what one receipt costs in WAL, before you send anything)
  2. Send a little SUI (gas) and WAL (storage) to the receipt wallet above.
  3. npm run walrus -- receipt INV-2 0x<Arc transaction hash>`);
    return;
  }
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
  if (MAIN) {
    const m = connectMorse(s.suiKey, NET);
    const sb = await suiBalances(m);
    console.log(`Receipts  ${m.address}  ${sb.sui} SUI, ${sb.wal} WAL (Sui mainnet)
Receipt book: ${s.book ? s.book.slug : "not made yet (made on the first receipt)"}
Receipts stored: ${s.receipts.length}`);
    return;
  }
  const a = addresses(s);
  const m = connectMorse(s.suiKey, NET);
  const [c, b, sb] = await Promise.all([usdc(a.customer), usdc(a.business), suiBalances(m)]);
  console.log(`Customer  ${a.customer}  ${formatUnits(c, 6)} USDC (Arc testnet)
Business  ${a.business}  ${formatUnits(b, 6)} USDC (Arc testnet)
Receipts  ${a.sui}  ${sb.sui} SUI, ${sb.wal} WAL (Sui testnet)
Receipt book: ${s.book ? s.book.slug : "not made yet (made on the first pay)"}
Receipts stored: ${s.receipts.length}`);
}

async function wal(amount = "0.5") {
  const s = load();
  const m = connectMorse(s.suiKey, NET);
  const digest = await getTestnetWal(m, Number(amount));
  const sb = await suiBalances(m);
  console.log(`Swapped ${amount} SUI for WAL: ${suiTxUrl(digest, NET)}\nNow ${sb.sui} SUI, ${sb.wal} WAL.`);
}

/** A receipt-sized sample, to price storage before anything is sent. */
const sampleReceipt = (): Receipt => ({
  app: "Bursar", kind: "payment-receipt", version: 1, invoice: "INV-0000", amount: "1000000.00", currency: "USDC",
  network: { name: MAIN ? "Arc Mainnet" : "Arc Testnet", chainId: arcChain.id },
  from: "0x" + "0".repeat(40), to: "0x" + "0".repeat(40), txHash: "0x" + "0".repeat(64), blockNumber: "100000000",
  paidAt: new Date().toISOString(), explorer: arcTx("0x" + "0".repeat(64)),
  agent: { action: "match", reason: "The exact amount due on INV-0000 (1000000.00 USDC) arrived in the business wallet in one USDC transfer on Arc." },
  storedAt: new Date().toISOString(),
});

async function cost() {
  const s = load();
  const m = connectMorse(s.suiKey, NET);
  const wal = await storageCostWal(m, encodeReceipt(sampleReceipt()).length);
  const sb = await suiBalances(m);
  console.log(`Storing one receipt on Walrus ${netName} for ${EPOCHS[NET]} epochs${MAIN ? " (about a year)" : ""} costs ${wal} WAL, plus a little SUI for gas.
The first receipt also makes the receipt book on Morse, which needs SUI gas only.
Receipt wallet ${m.address} has ${sb.sui} SUI, ${sb.wal} WAL.`);
}

/** Check the Sui side before anything is stored. */
async function checkSui(m: ReturnType<typeof connectMorse>) {
  const sb = await suiBalances(m);
  const need = await storageCostWal(m, encodeReceipt(sampleReceipt()).length);
  if (sb.sui < 0.05) throw new Error(`The receipt wallet has ${sb.sui} SUI. Send some SUI (gas) to ${m.address}${MAIN ? "" : " from https://faucet.sui.io (testnet)"}.`);
  if (sb.wal < need) throw new Error(`The receipt wallet has ${sb.wal} WAL and one receipt needs ${need} WAL. ${MAIN ? `Send WAL to ${m.address}.` : "Run: npm run walrus -- wal --testnet"}`);
}

/** Store the receipt (with retries), save it, read it back and print the result. */
async function storeAndReport(s: State, m: ReturnType<typeof connectMorse>, receipt: Receipt) {
  if (!s.book) {
    console.log("     First receipt: making this business's receipt book on Morse...");
    s.book = await createReceiptBook(m, s.business);
    save(s);
  }
  console.log(`     Storing the receipt on Walrus ${netName} through Morse (can take a minute)...`);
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
  s.receipts.push({ invoice: receipt.invoice, txHash: receipt.txHash, entryId: stored.entryId, blobId: stored.blobId, at: receipt.storedAt });
  save(s);

  console.log("     Reading it back from Walrus...");
  const back = await readReceipt(stored.blobId, NET).catch(() => null);
  const same = back?.sha256 === stored.sha256;
  console.log(`
Done.
  Invoice:          ${receipt.invoice}, ${receipt.amount} USDC
  Arc transaction:  ${receipt.explorer}
  Walrus blob ID:   ${stored.blobId}
  Morse entry ID:   ${stored.entryId} (publication ${s.book.publicationId}, collection "receipts")
  Sui transaction:  ${suiTxUrl(stored.suiDigest, NET)}
  Open receipt:     ${blobUrl(stored.blobId, NET)}
  Read back:        ${back ? (same ? "matches what was stored" : "DIFFERENT from what was stored") : "not available yet, try verify in a minute"}`);
}

/** Store the receipt for a payment that already happened on Arc (no money is sent). */
async function receiptFor(invoice: string, txHash: string) {
  if (!invoice || !/^0x[0-9a-fA-F]{64}$/.test(txHash ?? "")) throw new Error("Usage: npm run walrus -- receipt INV-2 0x<Arc transaction hash>");
  const s = load();
  const m = connectMorse(s.suiKey, NET);
  if (s.receipts.some((r) => r.txHash.toLowerCase() === txHash.toLowerCase())) throw new Error("A receipt for this transaction is already stored. See: npm run walrus -- status");
  await checkSui(m);

  console.log(`1/2  Checking ${txHash} on Arc ${netName}...`);
  const { rc, block } = await findArcTx(txHash as Hex);
  if (rc.status !== "success") throw new Error(`That Arc transaction failed: ${arcTx(txHash)}`);
  const transfers = parseEventLogs({ abi: erc20Abi, logs: rc.logs, eventName: "Transfer" }).filter((l) => getAddress(l.address) === getAddress(USDC) && l.args.value > 0n);
  if (transfers.length === 0) throw new Error("That Arc transaction has no USDC payment in it.");
  const t = transfers[0];
  if (transfers.length > 1) console.log(`     It has ${transfers.length} USDC transfers; using the first one.`);
  const amount = formatUnits(t.args.value, 6);
  console.log(`     ${amount} USDC from ${getAddress(t.args.from)} to ${getAddress(t.args.to)} in block ${rc.blockNumber}.`);

  const receipt: Receipt = {
    app: "Bursar",
    kind: "payment-receipt",
    version: 1,
    invoice,
    amount,
    currency: "USDC",
    network: { name: MAIN ? "Arc Mainnet" : "Arc Testnet", chainId: arcChain.id },
    from: getAddress(t.args.from),
    to: getAddress(t.args.to),
    txHash,
    blockNumber: rc.blockNumber.toString(),
    paidAt: new Date(Number(block.timestamp) * 1000).toISOString(),
    explorer: arcTx(txHash),
    agent: { action: "match", reason: `${amount} USDC for ${invoice} arrived in the business wallet in one USDC transfer on Arc.` },
    storedAt: new Date().toISOString(),
  };
  console.log("2/2  Writing the receipt to Walrus.");
  await storeAndReport(s, m, receipt);
}

async function pay(invoice: string, amount: string) {
  if (MAIN) throw new Error("pay sends test money, so it is testnet only. On mainnet, store the receipt for a real payment: npm run walrus -- receipt <invoice> <arcTx>");
  if (!invoice || !amount) throw new Error("Usage: npm run walrus -- pay INV-1 1 --testnet");
  const s = load();
  const a = addresses(s);
  const m = connectMorse(s.suiKey, NET);
  const value = parseUnits(amount, 6);

  // Check everything first, so nothing is half done.
  const c = await usdc(a.customer);
  if (c < value + parseUnits("0.05", 6)) throw new Error(`The customer wallet has ${formatUnits(c, 6)} USDC. It needs ${amount} plus a little for gas. Use https://faucet.circle.com (Arc Testnet).`);
  await checkSui(m);

  // 1. The customer pays the invoice in USDC on Arc testnet.
  console.log(`1/4  Paying ${invoice}: ${amount} USDC from ${a.customer} to ${a.business} on Arc testnet...`);
  const wallet = createWalletClient({ account: privateKeyToAccount(s.customerKey!), chain: arcTestnet, transport: http(ARC_RPC) });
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

  // 3-4. Store the receipt on Walrus through Morse, then read it back like anyone else would.
  console.log("3/4  Writing the receipt to Walrus.");
  await storeAndReport(s, m, receipt);
}

async function verify(blobId: string) {
  if (!blobId) throw new Error("Usage: npm run walrus -- verify <blobId>");
  const { receipt: r, sha256 } = await readReceipt(blobId, NET);
  if ((r.network.name === "Arc Mainnet") !== MAIN) throw new Error(`This receipt is for ${r.network.name}. ${MAIN ? "Add --testnet." : "Leave out --testnet."}`);
  console.log(`Receipt from Walrus (sha256 ${sha256}):\n  ${r.invoice}, ${r.amount} ${r.currency}, from ${r.from} to ${r.to}`);
  const { rc } = await findArcTx(r.txHash as Hex);
  const t = parseEventLogs({ abi: erc20Abi, logs: rc.logs, eventName: "Transfer" }).find(
    (l) => getAddress(l.address) === getAddress(USDC) && getAddress(l.args.to) === getAddress(r.to),
  );
  const ok = rc.status === "success" && !!t && getAddress(t.args.from) === getAddress(r.from) && t.args.value === parseUnits(r.amount, 6);
  console.log(ok ? `Checked against Arc: the transaction is real and matches the receipt. ${r.explorer}` : `Does NOT match the Arc transaction ${r.explorer}`);
  if (!ok) process.exitCode = 1;
}

const [cmd, ...args] = argv.filter((a) => a !== "--testnet");
const run: Record<string, (...a: string[]) => Promise<void>> = { setup: (...n) => setup(n.join(" ") || undefined), status, cost, receipt: receiptFor, wal, pay, verify };
if (!run[cmd]) {
  console.log("Mainnet: setup [business name] | status | cost | receipt <invoice> <arcTx> | verify <blobId>\nTestnet: add --testnet (also wal [sui] | pay <invoice> <amount>)");
} else {
  run[cmd](...args).catch((e) => {
    console.error(`\n${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
