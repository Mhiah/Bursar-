# Bursar receipts on Walrus (testnet)

When a customer pays an invoice in USDC on Arc, Bursar checks the payment on chain and writes a receipt to Walrus through [Morse](https://morsecms.xyz). The receipt holds the invoice, amount, payer, business wallet, the Arc transaction and the agent's reason for matching it. Anyone can read it back by its blob ID and check it against the Arc transaction, so the business and its customer share one permanent record that neither has to keep.

Code: `app/src/lib/walrus.mts` (Morse and Walrus) and `app/scripts/walrus.mts` (the flow).

## Run it

From `app/`:

```
npm install --legacy-peer-deps
npm run walrus -- setup "My business"
```

`setup` makes three test wallets and keeps their keys in `app/.walrus/state.json` (ignored by git). Then fund them:

1. https://faucet.circle.com: Arc Testnet, USDC, to the customer wallet.
2. https://faucet.sui.io: testnet SUI, to the receipt wallet.

```
npm run walrus -- wal               # swap 0.5 test SUI for WAL (pays Walrus storage)
npm run walrus -- pay INV-1 1       # pay INV-1 with 1 USDC on Arc, store the receipt on Walrus
npm run walrus -- verify <blobId>   # read it from Walrus and check it against Arc
npm run walrus -- status            # balances
```

`pay` prints the Arc transaction, the Walrus blob ID, the Morse entry ID and a link that opens the receipt from a public Walrus aggregator.
