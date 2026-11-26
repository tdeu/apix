// src/adapters/hedera/fees.ts
//
// Fee estimate spike (not wired into any command yet). Builds an unsigned,
// frozen TokenCreateTransaction, asks the mirror node what it would cost
// (POST /api/v1/network/fees), and converts to HBAR with the exchange rate.
//
// Finding: under HIP-1261 Simple Fees the /network/fees total is already
// USD-denominated, in tinycents (1e10 tinycents = $1). So the dollar figure is
// the total / 1e10 directly — the exchange rate is what converts it to the HBAR
// actually paid, not the other way round. The TokenCreate base fee comes back as
// exactly $1.00. The endpoint wants a single `Transaction` protobuf sent as
// application/x-protobuf (a TransactionList or SignedTransaction is rejected).

import { TokenCreateTransaction, AccountId, TransactionId } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { NetworkName } from '../../chain/adapter';
import { mirrorBaseUrl } from './mirror';

const TINYCENTS_PER_DOLLAR = 1e10;
const TINYCENTS_PER_CENT = 1e8;

/** Minimal fetch shape, so the estimate can be unit-tested with a recorded response */
export interface BinaryFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type BinaryFetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: Uint8Array }) => Promise<BinaryFetchResponse>;

export interface FeeEstimateOptions {
  network?: NetworkName;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: BinaryFetchLike;
  /** Override the transaction bytes (otherwise a default TokenCreate is built) */
  transactionBytes?: Uint8Array;
  name?: string;
  symbol?: string;
  decimals?: number;
  initialSupply?: number;
}

export interface FeeEstimate {
  transactionType: 'TokenCreate';
  totalTinycents: number;
  /** HIP-1261 fees are USD-denominated: dollars = total / 1e10 */
  usd: number;
  /** What you would actually pay, converted with the exchange rate */
  hbar: number;
  exchangeRate: { centEquivalent: number; hbarEquivalent: number; centsPerHbar: number };
  breakdown: { nodeTinycents: number; networkTinycents: number; serviceTinycents: number };
}

/** An unsigned, frozen TokenCreate as a single `Transaction` protobuf (no key, no signature) */
export function unsignedTokenCreateBytes(options: FeeEstimateOptions = {}): Uint8Array {
  const operator = AccountId.fromString('0.0.1001'); // placeholder payer; unsigned, never submitted
  const node = AccountId.fromString('0.0.3');        // placeholder node
  const tx = new TokenCreateTransaction()
    .setTokenName(options.name ?? 'APIX Fee Estimate')
    .setTokenSymbol(options.symbol ?? 'APIXFEE')
    .setTreasuryAccountId(operator)
    .setInitialSupply(options.initialSupply ?? 0)
    .setDecimals(options.decimals ?? 2)
    .setNodeAccountIds([node])
    .setTransactionId(TransactionId.generate(operator))
    .freeze();
  // toBytes() is a TransactionList; the estimator wants a single Transaction
  const list = proto.TransactionList.decode(tx.toBytes());
  return proto.Transaction.encode(list.transactionList[0]).finish();
}

interface FeeResponse { total: number; node?: { base?: number }; network?: { subtotal?: number }; service?: { base?: number } }
interface RateResponse { current_rate?: { cent_equivalent: number; hbar_equivalent: number } }

/** Estimate what creating a fungible token would cost, in dollars (and HBAR) */
export async function estimateTokenCreate(options: FeeEstimateOptions = {}): Promise<FeeEstimate> {
  const network = options.network ?? 'testnet';
  const base = (options.baseUrl ?? mirrorBaseUrl(network, options.env ?? process.env)).replace(/\/+$/, '');
  const fetchImpl: BinaryFetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<BinaryFetchResponse>);
  const bytes = options.transactionBytes ?? unsignedTokenCreateBytes(options);

  const feeResponse = await fetchImpl(`${base}/network/fees`, { method: 'POST', headers: { 'content-type': 'application/x-protobuf' }, body: bytes });
  if (!feeResponse.ok) throw new Error(`mirror /network/fees: HTTP ${feeResponse.status}`);
  const fee = (await feeResponse.json()) as FeeResponse;
  if (typeof fee.total !== 'number') throw new Error('mirror /network/fees: no total in the response');

  const rateResponse = await fetchImpl(`${base}/network/exchangerate`);
  if (!rateResponse.ok) throw new Error(`mirror /network/exchangerate: HTTP ${rateResponse.status}`);
  const rate = ((await rateResponse.json()) as RateResponse).current_rate;
  if (!rate) throw new Error('mirror /network/exchangerate: no current_rate in the response');

  const totalTinycents = fee.total;
  const centsPerHbar = rate.cent_equivalent / rate.hbar_equivalent;
  const hbar = totalTinycents / TINYCENTS_PER_CENT / centsPerHbar;

  return {
    transactionType: 'TokenCreate',
    totalTinycents,
    usd: totalTinycents / TINYCENTS_PER_DOLLAR,
    hbar,
    exchangeRate: { centEquivalent: rate.cent_equivalent, hbarEquivalent: rate.hbar_equivalent, centsPerHbar },
    breakdown: {
      nodeTinycents: fee.node?.base ?? 0,
      networkTinycents: fee.network?.subtotal ?? 0,
      serviceTinycents: fee.service?.base ?? 0,
    },
  };
}
