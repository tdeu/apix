# Integrations

What `apix add <integration>` writes into a Next.js (App Router,
TypeScript) project. Paths below assume a `src/` layout: APIX follows the
project's layout, so without `src/` the same files go under the project
root. Every generated file imports its neighbours with relative paths.

`add` never overwrites a file that differs from what it would generate
unless you pass `--force`. If generation or `npm install` fails, the
project is restored exactly as it was.

## Signing model

Two kinds of action, two signers (raised in Hedera's review: keep the
operator on the backend, let users sign in the frontend):

- **Admin actions — create a token, mint, distribute from the treasury,
  create an HCS topic, submit an HCS message —**
  are signed on the server by the operator account (`HEDERA_ACCOUNT_ID` /
  `HEDERA_PRIVATE_KEY`). The operator is the treasury and holds the supply
  key. These routes require `Authorization: Bearer $ADMIN_API_TOKEN`
  (`ADMIN_API_TOKEN` is a server-only env var); with it unset the route
  refuses with a clear error, and there is **no default token, ever**. The
  token is compared in constant time. The routes are also rate-limited (see
  [Admin rate limit](#admin-rate-limit)).
- **User actions — a user sending their own tokens, associating a token —**
  are built and signed by the **user's own wallet** in the browser, through
  Hedera WalletConnect (`DAppConnector`). The operator never signs for a
  user. Transactions are built with `@hiero-ledger/sdk`, frozen with the
  user as payer and explicit node account ids, and handed to the wallet to
  sign and submit, so the wallet signs exactly what will be sent.
- The server modules (`src/lib/hedera/*`) that use the operator key start
  with `import 'server-only'`, so a client component that imports them fails
  the build. The operator key never reaches the browser. The wallet service
  (`src/lib/hedera/wallet-service.ts`) is browser code and holds no key.
- The Hedera client is created on first use, not at import time, so
  `next build` works without credentials.

## Admin rate limit

`src/lib/hedera/admin-guard.ts` runs first in every admin route
(`hts`: `create`, `mint`, `transfer`; `consensus`: `topics`, `messages`). It counts calls per client IP in a fixed
one-minute window: 10 by default, or `ADMIN_RATE_LIMIT_PER_MINUTE`. Over the
limit the route answers HTTP 429 with a `Retry-After` header (seconds until
the window ends). The limit is checked before the admin token, so failed
token guesses count too. Then the guard checks
`Authorization: Bearer $ADMIN_API_TOKEN`: 503 when the variable is unset,
401 when the header is wrong.

Two limits to know before production:

- **The counts live in the server process's memory.** On serverless hosts
  (Vercel, Netlify, AWS Lambda) each instance keeps its own counts and
  instances start and stop, so the effective limit is higher than the one
  configured. For one shared limit, keep the counts in a shared store such
  as Upstash Redis (`@upstash/ratelimit`) and call it from `guardAdmin`.
- **The client IP comes from `x-forwarded-for`** (its first entry), else
  `x-real-ip`. A client can send these headers itself. They are only
  trustworthy when your host or reverse proxy overwrites them, as Vercel and
  most managed hosts do. Requests without either header share one counter.

## Environment variables

Set these on the server (e.g. `.env.local`). Never prefix them with
`NEXT_PUBLIC_`.

| Variable | Required | Notes |
|---|---|---|
| `HEDERA_ACCOUNT_ID` | yes | Operator account, `0.0.x`. |
| `HEDERA_PRIVATE_KEY` | yes | DER-encoded (starts with `302`), or a raw hex ECDSA key. |
| `HEDERA_NETWORK` | no | `testnet` (default) or `mainnet`. |
| `HEDERA_MIRROR_NODE_URL` | no | Overrides the mirror node used by the client. |
| `ADMIN_API_TOKEN` | for admin routes | Server-only shared secret. The admin API routes (`hts`: `create`, `mint`, `transfer`; `consensus`: `topics`, `messages`) require `Authorization: Bearer $ADMIN_API_TOKEN`; unset, they refuse. Never prefix with `NEXT_PUBLIC_`. No default. |
| `ADMIN_RATE_LIMIT_PER_MINUTE` | no | Admin calls allowed per client IP per minute (default `10`). A whole number of at least 1; any other value makes the admin routes answer 500 with a clear error. See [Admin rate limit](#admin-rate-limit). |
| `NEXT_PUBLIC_HEDERA_NETWORK` | no | Public. `testnet` (default) or `mainnet`; used for HashScan links and by the wallet to pick the network. Holds no secret. |
| `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | for `wallet` | Public by design (ships to the browser). A free WalletConnect/Reown project id from https://cloud.reown.com. The wallet service throws a clear error if it is missing. |

Without the two required variables, the first route call fails with:

```
HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY must be set on the server (e.g. in .env.local). Get a free testnet account at https://portal.hedera.com/faucet
```

## hts

Packages: `@hiero-ledger/sdk` (~2.90.0, the version APIX is tested with), `server-only`.

| File | Purpose |
|---|---|
| `src/lib/hedera/client.ts` | Server-side Hedera client from the environment variables. |
| `src/lib/hedera/hts-operations.ts` | `htsManager`: create, mint, transfer, token info (used by the routes), plus burn, associate and balance methods that no route uses and that weren't tested on testnet. |
| `src/app/api/tokens/create/route.ts` | `POST /api/tokens/create` |
| `src/app/api/tokens/info/route.ts` | `GET /api/tokens/info?tokenId=0.0.x` |
| `src/app/api/tokens/mint/route.ts` | `POST /api/tokens/mint` |
| `src/app/api/tokens/transfer/route.ts` | `POST /api/tokens/transfer` |
| `src/hooks/useTokens.ts`, `src/hooks/useWallet.ts` | Client hooks that call the routes. |
| `src/components/TokenManager.tsx` | UI for create, mint, transfer and info. |
| `src/components/TransactionStatus.tsx` | Shows a transaction with its HashScan link. |
| `src/components/hedera/{Button,Card,Input}.tsx` | UI primitives. |
| `src/types/hedera.ts` | Shared types. |
| `src/lib/hedera/admin-guard.ts` | `guardAdmin`: the rate limit and admin token check in front of the admin routes. |

Routes (amounts in the token's smallest unit). `create`, `mint` and
`transfer` are **admin** routes: they sign with the operator key, so they
require `Authorization: Bearer $ADMIN_API_TOKEN`, refuse when
`ADMIN_API_TOKEN` is unset (see [Signing model](#signing-model)), and
answer 429 over the rate limit (see [Admin rate limit](#admin-rate-limit)). A user
sending their own tokens does it from their wallet (`add wallet`), not
through `transfer`. `info` is a public read.

| Route | Body / query | Hedera transaction |
|---|---|---|
| `POST /api/tokens/create` (admin) | `name` (2-50 chars), `symbol` (2-6 uppercase letters), optional `decimals`, `initialSupply`, `maxSupply` | TokenCreateTransaction. The supply is INFINITE unless `maxSupply` is given. |
| `GET /api/tokens/info` | `tokenId` | TokenInfoQuery |
| `POST /api/tokens/mint` (admin) | `tokenId`, `amount` | TokenMintTransaction |
| `POST /api/tokens/transfer` (admin) | `tokenId`, `toAccountId`, `amount` | TransferTransaction from the operator treasury (admin distribution, not a user send). The recipient must be associated with the token or have a free automatic association slot. |

Invalid input returns HTTP 400 with an `error` message; Hedera failures
return HTTP 500 with `error` and `details`.

Token association is not part of 2.1: no route or hook associates an
account with a token, and the operator could only sign for its own account.
Send tokens to accounts with free automatic association slots, or have the
recipient associate the token from their wallet first.

## consensus (alias: hcs)

Packages: `@hiero-ledger/sdk`, `server-only`.

| File | Purpose |
|---|---|
| `src/lib/hedera/client.ts` | Shared with `hts` (not rewritten if identical). |
| `src/lib/hedera/admin-guard.ts` | Shared with `hts` (not rewritten if identical): the rate limit and admin token check in front of both routes. |
| `src/lib/hedera/consensus-operations.ts` | `consensusManager`: create topic, submit message, with input checks. |
| `src/app/api/consensus/topics/route.ts` | (admin) `POST /api/consensus/topics` `{ "memo"?: string, "openSubmit"?: boolean }` → TopicCreateTransaction |
| `src/app/api/consensus/messages/route.ts` | (admin) `POST /api/consensus/messages` `{ "topicId": "0.0.x", "message": string }` → TopicMessageSubmitTransaction |

Both routes are **admin** routes (APIX-100): the operator pays for and signs
every topic and message, and its key is the topic's submit key by default, so
an open route would let anyone spend the operator's HBAR and post as the
operator. Like the `hts` admin routes they require
`Authorization: Bearer $ADMIN_API_TOKEN`, refuse when `ADMIN_API_TOKEN` is
unset, and answer 429 over the rate limit (see
[Admin rate limit](#admin-rate-limit)). Before APIX-100 they had no access
check at all.

Messages are limited to 1024 bytes and memos to 100 bytes (HTTP 400
otherwise).

Every topic gets a submit key by default: the operator's public key, so
only your server (which signs every message with the operator key) can post
to it. To create an open topic, pass `"openSubmit": true`. Anyone can then
post to it, so its messages prove nothing about who sent them. Before
APIX-92 the default was an open topic and `restrictSubmit: true` added the
key; `restrictSubmit` is now ignored.

## smart-contract (alias: contract)

Packages: `@hiero-ledger/sdk`, `server-only`. No routes: you call the module
from your own server code.

| File | Purpose |
|---|---|
| `src/lib/hedera/client.ts` | Shared client. |
| `src/lib/hedera/smart-contract-operations.ts` | `smartContractManager`: `deployContract` (ContractCreateFlow; bytecode as a `0x` hex string, e.g. from solc), `executeContract` (ContractExecuteTransaction; arguments as `ContractFunctionParameters`), `callContract` (ContractCallQuery; returns the SDK's `ContractFunctionResult`). |

A generated app deployed a Solidity contract, called `set` and read `get`
back on testnet ([evidence](TESTNET_PROOF.md#3-generated-apps-nextjs)).
`deployContract` defaults to 100000 gas. The proof used 400000 for an
861-byte contract, so pass `gas` explicitly.

## wallet

Packages: `@hiero-ledger/sdk`, `@hashgraph/hedera-wallet-connect`
(DAppConnector). Browser-only code. Needs
`NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` (a free project id from
https://cloud.reown.com; public, no secret).

| File | Purpose |
|---|---|
| `src/lib/hedera/wallet-service.ts` | Hedera WalletConnect service (`DAppConnector`): `connectWallet` / `disconnectWallet`, and the user actions `associateToken` and `sendTokens`. Transactions are built with `@hiero-ledger/sdk`, frozen with the user as payer, serialized and submitted by the user's own wallet. No operator key, no `window.hashpack`/`window.bladeWallet` injection. |
| `src/hooks/useWallet.ts` | React connection state plus `connect`, `disconnect`, `associate` and `send`. |
| `src/components/ConnectWallet.tsx` | A "Connect Wallet" button (the WalletConnect modal lists every compatible wallet — HashPack, Kabila, Blade, …) and the connected-account display. |

Any WalletConnect-compatible Hedera wallet works; the wallet signs and
submits the user's own transactions. The admin token routes stay on the
server (see [Signing model](#signing-model)). The user-signed wallet flow
needs a real wallet and cannot be automated — see
[TESTNET_PROOF.md](TESTNET_PROOF.md) for the manual steps.

## account

Not available in this version: `apix add account` is refused.
