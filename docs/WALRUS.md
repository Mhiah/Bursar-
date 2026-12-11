# Bursar receipts on Walrus

When a customer pays an invoice in USDC on Arc, Bursar checks the payment on chain and writes a receipt to Walrus through [Morse](https://morsecms.xyz). The receipt holds the invoice, amount, payer, business wallet, the Arc transaction and the agent's reason for matching it. Anyone can read it back by its blob ID and check it against the Arc transaction, so the business and its customer share one permanent record that neither has to keep.

Code: `app/src/lib/walrus.mts` (Morse and Walrus) and `app/scripts/walrus.mts` (the flow).

## Mainnet (default)

Receipts go to Walrus mainnet and are for real payments on Arc mainnet. Storage is paid in WAL and gas in SUI, both real.

From `app/`:

```
npm install --legacy-peer-deps
npm run walrus -- setup "My business"    # makes the receipt wallet; key in app/.walrus/mainnet.json (ignored by git, back it up)
npm run walrus -- cost                   # what one receipt costs in WAL, read from Walrus, before you fund anything
```

Send a little SUI and WAL to the receipt wallet, then:

```
npm run walrus -- receipt INV-2 0x<Arc tx>   # store the receipt for a payment already made on Arc mainnet (sends no money)
npm run walrus -- verify <blobId>            # read it from Walrus and check it against Arc
npm run walrus -- status                     # balances and receipts stored
```

Receipts are kept for 26 epochs (about a year; a mainnet epoch is 2 weeks).

## Testnet

Add `--testnet` to any command. Testnet keeps its own wallets in `app/.walrus/state.json`.

1. `npm run walrus -- setup "My business" --testnet`
2. https://faucet.circle.com: Arc Testnet, USDC, to the customer wallet. https://faucet.sui.io: testnet SUI, to the receipt wallet.
3. `npm run walrus -- wal --testnet` (swaps 0.5 test SUI for WAL)
4. `npm run walrus -- pay INV-1 1 --testnet` (pays on Arc testnet and stores the receipt)
