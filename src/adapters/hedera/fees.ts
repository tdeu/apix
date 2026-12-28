// src/adapters/hedera/fees.ts
//
// Launch cost engine (APIX-60), grown from the fee estimate spike. Builds
// unsigned, frozen transactions with placeholder ids, asks the mirror node what
// they would cost (POST /api/v1/network/fees), and converts to HBAR with the
// exchange rate. estimateCosts prices a list of operations into a CostPlan
// (src/chain/costs.ts); estimateTokenCreate is the original single-call spike.
// The Limits of the engine are listed above estimateCosts.
//
// Finding: under HIP-1261 Simple Fees the /network/fees total is already
// USD-denominated, in tinycents (1e10 tinycents = $1). So the dollar figure is
// the total / 1e10 directly — the exchange rate is what converts it to the HBAR
// actually paid, not the other way round. The TokenCreate base fee comes back as
// exactly $1.00. The endpoint wants a single `Transaction` protobuf sent as
// application/x-protobuf (a TransactionList or SignedTransaction is rejected).

import {
  TokenCreateTransaction, AccountId, TransactionId, TokenId, TopicId, FileId, ContractId, Hbar, PublicKey,
  TokenType, TokenSupplyType, TokenMintTransaction, TokenAssociateTransaction, TransferTransaction,
  AccountCreateTransaction, TopicCreateTransaction, TopicMessageSubmitTransaction, ScheduleCreateTransaction,
  FileCreateTransaction, FileAppendTransaction, ContractCreateTransaction, ContractExecuteTransaction, Transaction,
} from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { NetworkName } from '../../chain/adapter';
import {
  COST_OPERATIONS, CostItem, CostLine, CostParams, CostPart, CostPlan, CostExchangeRate, PricedBy, UnavailableCost,
} from '../../chain/costs';
import { mirrorBaseUrl } from './mirror';

const TINYCENTS_PER_DOLLAR = 1e10;
const TINYCENTS_PER_CENT = 1e8;

/** Minimal fetch shape, so the estimate can be unit-tested with a recorded response */
export interface BinaryFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type BinaryFetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: Uint8Array; signal?: AbortSignal }) => Promise<BinaryFetchResponse>;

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

// ---------------------------------------------------------------------------
// Launch cost engine (APIX-60)
//
// Limits (also in docs/costs.md):
// - The transactions are unsigned, so the fee schedule's Signatures extra is not
//   counted. A transaction with more signatures than the base includes costs more.
// - Prices are asked for in mode=INTRINSIC: from the transaction alone, not from
//   network state. Custom token fees, account auto-creation and auto-association
//   are not reflected.
// - The USD price comes from the fee schedule; the HBAR you pay moves with the
//   exchange rate, which the network updates hourly. A plan is a snapshot.
// - Gas is never guessed: contract lines need a gas figure (params.gas), priced
//   with the gas price from GET /network/fees. Hedera refunds unused gas, so the
//   figure to pass is the gas used (e.g. POST /contracts/call estimate: true).
// ---------------------------------------------------------------------------

/** Placeholder ids: these transactions are frozen but never signed or submitted */
const PAYER = AccountId.fromString('0.0.1001');
const RECEIVER = AccountId.fromString('0.0.1002');
const NODE = AccountId.fromString('0.0.3');
const TOKEN = TokenId.fromString('0.0.5005');
const TOPIC = TopicId.fromString('0.0.6006');
const FILE = FileId.fromString('0.0.7007');
const CONTRACT = ContractId.fromString('0.0.8008');
/** A placeholder public key (32 bytes of 0x01) for fields that need a key. No private key exists for it. */
const PLACEHOLDER_KEY = PublicKey.fromBytesED25519(new Uint8Array(32).fill(1));

/** ContractCreateFlow puts the first 2048 bytes in FileCreate, the rest in FileAppend chunks of 4096 */
export const FILE_CREATE_CHUNK_BYTES = 2048;
export const FILE_APPEND_CHUNK_BYTES = 4096;
const MAX_MESSAGE_BYTES = 1024;
const MAX_NFT_METADATA_BYTES = 100;
const MAX_NFTS_PER_MINT = 10;

/** Freeze with placeholder ids and re-encode as the single `Transaction` the estimator accepts */
function frozenBytes(tx: Transaction): Uint8Array {
  tx.setNodeAccountIds([NODE]).setTransactionId(TransactionId.generate(PAYER)).freeze();
  const list = proto.TransactionList.decode(tx.toBytes());
  return proto.Transaction.encode(list.transactionList[0]).finish();
}

const filler = (length: number) => new Uint8Array(length).fill(0x61);
const hbarTransfer = () => new TransferTransaction()
  .addHbarTransfer(PAYER, Hbar.fromTinybars(-1))
  .addHbarTransfer(RECEIVER, Hbar.fromTinybars(1));

/** A transaction to price: `key` names it (one price request per key, and its fixture name) */
export interface PricedTransaction {
  kind: 'transaction';
  key: string;
  label: string;
  count: number;
  build: () => Uint8Array;
}
/** Gas to price with the network's gas price */
export interface PricedGas {
  kind: 'gas';
  label: string;
  count: number;
  gas: number;
  gasType: 'ContractCall' | 'ContractCreate';
}
export type CostComponent = PricedTransaction | PricedGas;

const tx = (key: string, label: string, build: () => Transaction, count = 1): PricedTransaction =>
  ({ kind: 'transaction', key, label, count, build: () => frozenBytes(build()) });

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * What one operation is made of, with its defaults filled in, or why it cannot
 * be priced. Exported for the measurement script and the tests.
 */
export function costComponents(item: CostItem): { params: CostParams; components: CostComponent[] } | { reason: string } {
  if (!(COST_OPERATIONS as readonly string[]).includes(item.operation)) return { reason: `unknown operation "${item.operation}"` };
  if (!positiveInt(item.count)) return { reason: `count must be a positive integer (got ${item.count})` };
  const p = item.params ?? {};
  const needGas = (): { reason: string } | undefined =>
    positiveInt(p.gas) ? undefined : { reason: `${item.operation} needs params.gas (gas used per transaction, e.g. from POST /contracts/call with estimate: true); gas is never guessed` };

  switch (item.operation) {
    case 'token-create':
      return { params: {}, components: [tx('token-create', 'TokenCreate (fungible)', () => new TokenCreateTransaction()
        .setTokenName('APIX Fee Estimate').setTokenSymbol('APIXFEE').setTreasuryAccountId(PAYER).setInitialSupply(0).setDecimals(2))] };
    case 'nft-create':
      return { params: {}, components: [tx('nft-create', 'TokenCreate (NFT)', () => new TokenCreateTransaction()
        .setTokenName('APIX Fee Estimate').setTokenSymbol('APIXNFT').setTokenType(TokenType.NonFungibleUnique)
        .setSupplyType(TokenSupplyType.Infinite).setTreasuryAccountId(PAYER).setInitialSupply(0).setDecimals(0)
        .setSupplyKey(PLACEHOLDER_KEY))] };
    case 'token-mint':
      return { params: {}, components: [tx('token-mint', 'TokenMint (fungible)', () => new TokenMintTransaction().setTokenId(TOKEN).setAmount(1000))] };
    case 'nft-mint': {
      const nftsPerMint = p.nftsPerMint ?? 1;
      const nftMetadataBytes = p.nftMetadataBytes ?? MAX_NFT_METADATA_BYTES;
      if (!positiveInt(nftsPerMint) || nftsPerMint > MAX_NFTS_PER_MINT) return { reason: `nftsPerMint must be an integer from 1 to ${MAX_NFTS_PER_MINT} (got ${nftsPerMint})` };
      if (!positiveInt(nftMetadataBytes) || nftMetadataBytes > MAX_NFT_METADATA_BYTES) return { reason: `nftMetadataBytes must be an integer from 1 to ${MAX_NFT_METADATA_BYTES} (got ${nftMetadataBytes})` };
      return { params: { nftsPerMint, nftMetadataBytes }, components: [tx(`nft-mint-${nftsPerMint}x${nftMetadataBytes}b`, `TokenMint (${nftsPerMint} NFT × ${nftMetadataBytes} B)`,
        () => new TokenMintTransaction().setTokenId(TOKEN).setMetadata(Array.from({ length: nftsPerMint }, () => filler(nftMetadataBytes))))] };
    }
    case 'token-associate':
      return { params: {}, components: [tx('token-associate', 'TokenAssociate (1 token)', () => new TokenAssociateTransaction().setAccountId(PAYER).setTokenIds([TOKEN]))] };
    case 'hbar-transfer':
      return { params: {}, components: [tx('hbar-transfer', 'CryptoTransfer (HBAR)', hbarTransfer)] };
    case 'token-transfer':
      return { params: {}, components: [tx('token-transfer', 'CryptoTransfer (1 token)', () => new TransferTransaction()
        .addTokenTransfer(TOKEN, PAYER, -1).addTokenTransfer(TOKEN, RECEIVER, 1))] };
    case 'account-create':
      return { params: {}, components: [tx('account-create', 'AccountCreate', () => new AccountCreateTransaction().setKeyWithoutAlias(PLACEHOLDER_KEY).setInitialBalance(Hbar.fromTinybars(0)))] };
    case 'topic-create':
      return { params: {}, components: [tx('topic-create', 'TopicCreate', () => new TopicCreateTransaction().setTopicMemo('apix'))] };
    case 'topic-message-submit': {
      const messageBytes = p.messageBytes ?? 100;
      if (!positiveInt(messageBytes) || messageBytes > MAX_MESSAGE_BYTES) return { reason: `messageBytes must be an integer from 1 to ${MAX_MESSAGE_BYTES} (a longer message is several chunked submits; got ${messageBytes})` };
      return { params: { messageBytes }, components: [tx(`topic-message-submit-${messageBytes}b`, `TopicMessageSubmit (${messageBytes} B)`,
        () => new TopicMessageSubmitTransaction().setTopicId(TOPIC).setMessage(filler(messageBytes)))] };
    }
    case 'schedule-create':
      return { params: {}, components: [tx('schedule-create', 'ScheduleCreate (HBAR transfer)', () => new ScheduleCreateTransaction().setScheduledTransaction(hbarTransfer()))] };
    case 'contract-create': {
      if (!positiveInt(p.bytecodeBytes)) return { reason: `contract-create needs params.bytecodeBytes (compiled bytecode size in bytes; got ${p.bytecodeBytes})` };
      const missingGas = needGas();
      if (missingGas) return missingGas;
      // The bytecode file holds hex text: two bytes per bytecode byte
      const fileBytes = p.bytecodeBytes * 2;
      const createBytes = Math.min(fileBytes, FILE_CREATE_CHUNK_BYTES);
      const rest = fileBytes - createBytes;
      const fullAppends = Math.floor(rest / FILE_APPEND_CHUNK_BYTES);
      const lastAppend = rest % FILE_APPEND_CHUNK_BYTES;
      const append = (bytes: number, count: number) => tx(`file-append-${bytes}b`, `FileAppend (${bytes} B)`,
        () => new FileAppendTransaction().setFileId(FILE).setContents(filler(bytes)).setChunkSize(bytes).setMaxChunks(1), count);
      const components: CostComponent[] = [
        tx(`file-create-${createBytes}b`, `FileCreate (${createBytes} B of hex bytecode)`, () => new FileCreateTransaction().setKeys([PLACEHOLDER_KEY]).setContents(filler(createBytes))),
      ];
      if (fullAppends > 0) components.push(append(FILE_APPEND_CHUNK_BYTES, fullAppends));
      if (lastAppend > 0) components.push(append(lastAppend, 1));
      components.push(tx('contract-create', 'ContractCreate (fixed part)', () => new ContractCreateTransaction().setBytecodeFileId(FILE).setGas(p.gas as number)));
      components.push({ kind: 'gas', label: `Gas (${p.gas})`, count: 1, gas: p.gas as number, gasType: 'ContractCreate' });
      return { params: { bytecodeBytes: p.bytecodeBytes, gas: p.gas }, components };
    }
    case 'contract-execute': {
      const missingGas = needGas();
      if (missingGas) return missingGas;
      return { params: { gas: p.gas }, components: [
        tx('contract-execute', 'ContractExecute (fixed part)', () => new ContractExecuteTransaction().setContractId(CONTRACT).setGas(p.gas as number).setFunction('ping')),
        { kind: 'gas', label: `Gas (${p.gas})`, count: 1, gas: p.gas as number, gasType: 'ContractCall' },
      ] };
    }
  }
}

export interface CostEstimateOptions {
  network?: NetworkName;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: BinaryFetchLike;
  /** Per request (default 15000 ms) */
  timeoutMs?: number;
  /** Clock for fetchedAt (tests) */
  now?: () => Date;
}

type Priced = { ok: true; value: number } | { ok: false; reason: string };

/** "1798452060.450294104" or 1798455600 (seconds) -> ISO 8601 */
function isoFromSeconds(value: unknown): string {
  const seconds = typeof value === 'string' ? Number(value.split('.')[0]) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : 'unknown';
}

async function mirrorErrorDetail(response: BinaryFetchResponse): Promise<string> {
  try {
    const body = (await response.json()) as { _status?: { messages?: { message?: string }[] } };
    const message = body?._status?.messages?.[0]?.message;
    return message ? ` (${message})` : '';
  } catch {
    return '';
  }
}

/**
 * Price a list of operations on a Hedera network. One fee request per distinct
 * transaction (not per count), one exchange-rate request per plan, and one gas
 * price request when a contract line needs it. A failed request makes the lines
 * that depend on it unavailable; nothing falls back to a hard-coded price.
 */
export async function estimateCosts(items: CostItem[], options: CostEstimateOptions = {}): Promise<CostPlan> {
  const network = options.network ?? 'testnet';
  const base = (options.baseUrl ?? mirrorBaseUrl(network, options.env ?? process.env)).replace(/\/+$/, '');
  const rawFetch: BinaryFetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<BinaryFetchResponse>);
  const timeoutMs = options.timeoutMs ?? 15000;
  const now = options.now ?? (() => new Date());

  const request = async (url: string, init?: Parameters<BinaryFetchLike>[1]): Promise<BinaryFetchResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await rawFetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };
  const describe = (error: unknown) => (error instanceof Error ? (error.name === 'AbortError' ? `timed out after ${timeoutMs} ms` : error.message) : String(error));

  const planWithoutPrices = (reason: string): CostPlan => ({
    network, lines: [], totals: { usd: 0, hbar: 0 },
    unavailable: items.map(item => ({ item, reason })), complete: false,
  });

  // 1. The exchange rate, once per plan. Without it nothing is priced.
  let exchangeRate: CostExchangeRate;
  try {
    const response = await request(`${base}/network/exchangerate`);
    if (!response.ok) return planWithoutPrices(`exchange rate unavailable: mirror /network/exchangerate: HTTP ${response.status}${await mirrorErrorDetail(response)}`);
    const body = (await response.json()) as { current_rate?: { cent_equivalent?: number; hbar_equivalent?: number; expiration_time?: number }; timestamp?: string };
    const rate = body.current_rate;
    if (!rate || !(Number(rate.cent_equivalent) > 0) || !(Number(rate.hbar_equivalent) > 0)) return planWithoutPrices('exchange rate unavailable: mirror /network/exchangerate returned no usable current_rate');
    exchangeRate = {
      centEquivalent: rate.cent_equivalent as number,
      hbarEquivalent: rate.hbar_equivalent as number,
      centsPerHbar: (rate.cent_equivalent as number) / (rate.hbar_equivalent as number),
      asOf: isoFromSeconds(body.timestamp),
      expiresAt: isoFromSeconds(rate.expiration_time),
      fetchedAt: now().toISOString(),
    };
  } catch (error) {
    return planWithoutPrices(`exchange rate unavailable: mirror /network/exchangerate: ${describe(error)}`);
  }

  // 2. Fee requests, deduplicated by transaction key
  const feeRequests = new Map<string, Promise<Priced>>();
  const priceTransaction = (component: PricedTransaction): Promise<Priced> => {
    let pending = feeRequests.get(component.key);
    if (!pending) {
      pending = (async (): Promise<Priced> => {
        try {
          const response = await request(`${base}/network/fees?mode=INTRINSIC`, { method: 'POST', headers: { 'content-type': 'application/x-protobuf' }, body: component.build() });
          if (!response.ok) return { ok: false, reason: `${component.label}: mirror /network/fees: HTTP ${response.status}${await mirrorErrorDetail(response)}` };
          const total = ((await response.json()) as { total?: unknown }).total;
          if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return { ok: false, reason: `${component.label}: mirror /network/fees returned no total` };
          return { ok: true, value: total };
        } catch (error) {
          return { ok: false, reason: `${component.label}: mirror /network/fees: ${describe(error)}` };
        }
      })();
      feeRequests.set(component.key, pending);
    }
    return pending;
  };

  // 3. The gas price (tinybars per gas), once, only if a line needs it
  let gasPrices: Promise<{ ok: true; value: Record<string, number> } | { ok: false; reason: string }> | undefined;
  const gasPrice = async (gasType: PricedGas['gasType']): Promise<Priced> => {
    gasPrices ??= (async () => {
      try {
        const response = await request(`${base}/network/fees`);
        if (!response.ok) return { ok: false as const, reason: `gas price: mirror GET /network/fees: HTTP ${response.status}${await mirrorErrorDetail(response)}` };
        const body = (await response.json()) as { fees?: { gas?: unknown; transaction_type?: unknown }[] };
        const value: Record<string, number> = {};
        for (const fee of body.fees ?? []) if (typeof fee.transaction_type === 'string' && typeof fee.gas === 'number') value[fee.transaction_type] = fee.gas;
        return { ok: true as const, value };
      } catch (error) {
        return { ok: false as const, reason: `gas price: mirror GET /network/fees: ${describe(error)}` };
      }
    })();
    const prices = await gasPrices;
    if (!prices.ok) return prices;
    const price = prices.value[gasType];
    return typeof price === 'number' && price > 0 ? { ok: true, value: price } : { ok: false, reason: `gas price: mirror GET /network/fees has no ${gasType} gas price` };
  };

  // 4. Price every item
  const results = await Promise.all(items.map(async (item): Promise<CostLine | UnavailableCost> => {
    const plan = costComponents(item);
    if ('reason' in plan) return { item, reason: plan.reason };
    const parts: CostPart[] = [];
    for (const component of plan.components) {
      if (component.kind === 'transaction') {
        const priced = await priceTransaction(component);
        if (!priced.ok) return { item, reason: priced.reason };
        // Fees are USD-denominated in tinycents (1e10 per dollar); HBAR via the exchange rate
        parts.push({ label: component.label, count: component.count, unitUsd: priced.value / TINYCENTS_PER_DOLLAR,
          unitHbar: priced.value / TINYCENTS_PER_CENT / exchangeRate.centsPerHbar, pricedBy: 'network' });
      } else {
        const priced = await gasPrice(component.gasType);
        if (!priced.ok) return { item, reason: priced.reason };
        // The gas price is in tinybars (1e8 per HBAR); USD via the exchange rate
        const hbar = (component.gas * priced.value) / 1e8;
        parts.push({ label: component.label, count: component.count, unitUsd: (hbar * exchangeRate.centsPerHbar) / 100, unitHbar: hbar, pricedBy: 'gas estimate' });
      }
    }
    const unitUsd = parts.reduce((sum, part) => sum + part.unitUsd * part.count, 0);
    const unitHbar = parts.reduce((sum, part) => sum + part.unitHbar * part.count, 0);
    const pricedBy: PricedBy = parts.some(part => part.pricedBy === 'gas estimate') ? 'gas estimate' : 'network';
    return { operation: item.operation, count: item.count, params: plan.params, unitUsd, unitHbar,
      totalUsd: unitUsd * item.count, totalHbar: unitHbar * item.count, pricedBy, parts };
  }));

  const lines = results.filter((r): r is CostLine => 'operation' in r);
  const unavailable = results.filter((r): r is UnavailableCost => 'reason' in r);
  return {
    network,
    exchangeRate,
    lines,
    totals: { usd: lines.reduce((s, l) => s + l.totalUsd, 0), hbar: lines.reduce((s, l) => s + l.totalHbar, 0) },
    unavailable,
    complete: unavailable.length === 0,
  };
}
