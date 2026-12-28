# Launch cost engine

The cost engine answers "what will these Hedera operations cost?" in USD and
HBAR, priced by the network itself. It is a library for the planned ready command
(APIX-40). No command exposes it yet.

- Types: `src/chain/costs.ts` (`CostItem`, `CostLine`, `CostPlan`).
- Hedera implementation: `estimateCosts` in `src/adapters/hedera/fees.ts`.
- Sample plan: `npm run costs:estimate -- [--network testnet|mainnet] [--json]`.
- Re-record the test fixtures when prices change: `npm run fees:measure`.
  The script is read-only and never signs.

## How a price is obtained

For each distinct operation and its params, the engine builds an unsigned,
frozen transaction with placeholder ids. It POSTs that transaction to the
mirror node's `/network/fees?mode=INTRINSIC`. The total is in USD tinycents
(1e10 per dollar). The engine then converts it to HBAR with
`/network/exchangerate`, which it reads once per plan.

Gas is not in that total. ContractExecute is priced at $0 and ContractCreate
at a flat $1.00, whatever the gas limit. So contract lines need
`params.gas`, the gas used per transaction. Hedera refunds unused gas, so
this should be the gas used, not the limit. One way to get it is
`POST /contracts/call` with `estimate: true`. The engine prices that gas with
the gas price from `GET /network/fees` (tinybars per gas) and marks the line
"gas estimate". Without a gas figure, the line is unavailable.

`contract-create` follows `ContractCreateFlow`. The bytecode is uploaded as
hex (two bytes per bytecode byte): the first 2,048 bytes go in a FileCreate
and the rest in FileAppend chunks of 4,096 bytes. Then comes the
ContractCreate fixed part, then gas. Each part is listed in the line.

A request that fails makes its line unavailable, and the plan's `complete`
becomes false. If the exchange rate cannot be read, the whole plan is
unavailable. Nothing falls back to a hard-coded price.

## Limits

- **Unsigned transactions.** The fee schedule's Signatures extra is not
  counted. A transaction with more signatures than its base price includes
  costs more.
- **`mode=INTRINSIC`.** The price comes from the transaction alone, not from
  network state. Custom token fees, account auto-creation and
  auto-association are not reflected.
- **Prices change.** The USD fee schedule changes rarely. The HBAR amount
  follows the exchange rate, which the network updates hourly. A plan is a
  snapshot: `exchangeRate.asOf` and `fetchedAt` record when it was taken.

## Measured prices (2026-12-28, testnet = mainnet)

| Operation | USD |
|---|---|
| token-create, nft-create | 1.00 |
| token-mint (fungible) | 0.001 |
| nft-mint, 1 NFT / 10 NFTs (100 B each) | 0.02 / 0.20 |
| token-associate, account-create | 0.05 |
| hbar-transfer / token-transfer | 0.0001 / 0.0002 |
| topic-create, schedule-create | 0.01 |
| topic-message-submit, 100 B / 1,000 B | 0.00017 / 0.000782 |
| FileCreate 2,048 B / FileAppend 4,096 B | 0.1628 / 0.3876 |
| ContractCreate (fixed part) / ContractExecute (fixed part) | 1.00 / 0 |
| Gas | 190 tinybars per gas (about $0.0000000852) |
