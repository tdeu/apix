// src/adapters/hedera/__tests__/costs.test.ts
//
// The launch cost engine (APIX-60), against the responses recorded by
// scripts/measure-fees.ts. No network: the fake mirror decodes each POSTed
// transaction to find its fixture, so a transaction the engine builds wrongly
// (or a size nobody recorded) fails here instead of being priced.

import * as fs from 'fs';
import * as path from 'path';
import { proto } from '@hiero-ledger/proto';
import { estimateCosts, costComponents, BinaryFetchLike, BinaryFetchResponse, FILE_APPEND_CHUNK_BYTES } from '../fees';
import { CostItem, CostLine, COST_OPERATIONS } from '../../../chain/costs';

const FIX = path.join(__dirname, '..', '__fixtures__');
const fixturePath = (network: string, name: string) => path.join(FIX, `fee-${network}-${name}.json`);
const fixture = (network: string, name: string) => JSON.parse(fs.readFileSync(fixturePath(network, name), 'utf8'));
const tinycents = (network: string, key: string): number => fixture(network, key).total;

function respond(status: number, body: unknown): BinaryFetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function decodeBody(bytes: Uint8Array): proto.TransactionBody {
  const transaction = proto.Transaction.decode(bytes);
  const signed = proto.SignedTransaction.decode(transaction.signedTransactionBytes);
  return proto.TransactionBody.decode(signed.bodyBytes);
}

/** The fixture key of a POSTed transaction, read from its decoded body */
function keyOf(bytes: Uint8Array): string {
  const body = decodeBody(bytes);
  switch (body.data) {
    case 'tokenCreation': return body.tokenCreation?.tokenType === proto.TokenType.NON_FUNGIBLE_UNIQUE ? 'nft-create' : 'token-create';
    case 'tokenMint': {
      const metadata = body.tokenMint?.metadata ?? [];
      return metadata.length > 0 ? `nft-mint-${metadata.length}x${metadata[0].length}b` : 'token-mint';
    }
    case 'tokenAssociate': return 'token-associate';
    case 'cryptoTransfer': return (body.cryptoTransfer?.tokenTransfers ?? []).length > 0 ? 'token-transfer' : 'hbar-transfer';
    case 'cryptoCreateAccount': return 'account-create';
    case 'consensusCreateTopic': return 'topic-create';
    case 'consensusSubmitMessage': return `topic-message-submit-${body.consensusSubmitMessage?.message?.length}b`;
    case 'scheduleCreate': return 'schedule-create';
    case 'fileCreate': return `file-create-${body.fileCreate?.contents?.length}b`;
    case 'fileAppend': return `file-append-${body.fileAppend?.contents?.length}b`;
    case 'contractCreateInstance': return 'contract-create';
    case 'contractCall': return 'contract-execute';
    default: return `unknown-${body.data}`;
  }
}

interface Call { method: string; url: string; key?: string }

/** A recorded mirror node; `overrides` replace a response by fixture key or path */
function recordedMirror(network: 'testnet' | 'mainnet', overrides: Record<string, () => BinaryFetchResponse> = {}) {
  const calls: Call[] = [];
  const fetchImpl: BinaryFetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.includes('/network/fees')) {
      const key = keyOf(init?.body as Uint8Array);
      calls.push({ method, url, key });
      if (overrides[key]) return overrides[key]();
      return fs.existsSync(fixturePath(network, key)) ? respond(200, fixture(network, key)) : respond(404, { _status: { messages: [{ message: `no fixture for ${key}` }] } });
    }
    calls.push({ method, url });
    if (url.endsWith('/network/exchangerate')) return overrides.exchangerate?.() ?? respond(200, fixture(network, 'exchangerate'));
    if (url.endsWith('/network/fees')) return overrides.gasprices?.() ?? respond(200, fixture(network, 'gasprices'));
    return respond(404, {});
  };
  return { fetchImpl, calls };
}

const NOW = () => new Date('2026-12-28T12:00:00Z');
const centsPerHbar = (network: string) => {
  const rate = fixture(network, 'exchangerate').current_rate;
  return rate.cent_equivalent / rate.hbar_equivalent;
};
const gasPrice = (network: string, type: string) =>
  (fixture(network, 'gasprices').fees as { gas: number; transaction_type: string }[]).find(f => f.transaction_type === type)!.gas;

/** One item per recorded transaction, with the fixture keys each line is made of */
const CASES: { item: CostItem; keys: string[] }[] = [
  { item: { operation: 'token-create', count: 1 }, keys: ['token-create'] },
  { item: { operation: 'nft-create', count: 1 }, keys: ['nft-create'] },
  { item: { operation: 'token-mint', count: 1 }, keys: ['token-mint'] },
  { item: { operation: 'nft-mint', count: 1 }, keys: ['nft-mint-1x100b'] },
  { item: { operation: 'nft-mint', count: 1, params: { nftsPerMint: 10, nftMetadataBytes: 100 } }, keys: ['nft-mint-10x100b'] },
  { item: { operation: 'token-associate', count: 1 }, keys: ['token-associate'] },
  { item: { operation: 'hbar-transfer', count: 1 }, keys: ['hbar-transfer'] },
  { item: { operation: 'token-transfer', count: 1 }, keys: ['token-transfer'] },
  { item: { operation: 'account-create', count: 1 }, keys: ['account-create'] },
  { item: { operation: 'topic-create', count: 1 }, keys: ['topic-create'] },
  { item: { operation: 'topic-message-submit', count: 1 }, keys: ['topic-message-submit-100b'] },
  { item: { operation: 'topic-message-submit', count: 1, params: { messageBytes: 1000 } }, keys: ['topic-message-submit-1000b'] },
  { item: { operation: 'schedule-create', count: 1 }, keys: ['schedule-create'] },
  { item: { operation: 'contract-create', count: 1, params: { bytecodeBytes: 4000, gas: 100000 } }, keys: ['file-create-2048b', 'file-append-4096b', 'file-append-1856b', 'contract-create'] },
  { item: { operation: 'contract-execute', count: 1, params: { gas: 100000 } }, keys: ['contract-execute'] },
];

describe('estimateCosts: every operation priced from its recording', () => {
  it('covers every operation the engine knows', () => {
    expect(new Set(CASES.map(c => c.item.operation))).toEqual(new Set(COST_OPERATIONS));
  });

  it.each(['testnet', 'mainnet'] as const)('prices each operation on %s from the network (USD = tinycents / 1e10)', async network => {
    const { fetchImpl, calls } = recordedMirror(network);
    const plan = await estimateCosts(CASES.map(c => c.item), { network, fetchImpl, now: NOW });
    expect(plan.unavailable).toEqual([]);
    expect(plan.complete).toBe(true);
    expect(plan.network).toBe(network);
    expect(calls.every(c => c.url.startsWith(`https://${network}.mirrornode.hedera.com/api/v1/`))).toBe(true);

    CASES.forEach(({ item, keys }, i) => {
      const line = plan.lines[i];
      expect(line.operation).toBe(item.operation);
      const fixedUsd = keys.reduce((sum, key) => sum + tinycents(network, key), 0) / 1e10;
      const gasUsd = item.params?.gas
        ? (item.params.gas * gasPrice(network, item.operation === 'contract-create' ? 'ContractCreate' : 'ContractCall') / 1e8) * centsPerHbar(network) / 100
        : 0;
      expect(line.unitUsd).toBeCloseTo(fixedUsd + gasUsd, 12);
      expect(line.pricedBy).toBe(item.params?.gas ? 'gas estimate' : 'network');
    });
  });

  it('reads the recorded headline prices', async () => {
    const { fetchImpl } = recordedMirror('testnet');
    const plan = await estimateCosts([
      { operation: 'token-create', count: 1 },
      { operation: 'hbar-transfer', count: 1 },
      { operation: 'topic-message-submit', count: 1 },
    ], { fetchImpl });
    [1, 0.0001, 0.00017].forEach((usd, i) => expect(plan.lines[i].unitUsd).toBeCloseTo(usd, 12));
  });
});

describe('estimateCosts: arithmetic', () => {
  it('converts tinycents to HBAR with the exchange rate, and multiplies by count', async () => {
    const { fetchImpl } = recordedMirror('testnet');
    const plan = await estimateCosts([{ operation: 'token-create', count: 3 }, { operation: 'topic-message-submit', count: 10_000 }], { fetchImpl, now: NOW });
    const rate = centsPerHbar('testnet');
    const [create, messages] = plan.lines;
    expect(create.unitHbar).toBeCloseTo(tinycents('testnet', 'token-create') / 1e8 / rate, 12);
    expect(create.totalUsd).toBeCloseTo(create.unitUsd * 3, 12);
    expect(create.totalHbar).toBeCloseTo(create.unitHbar * 3, 12);
    expect(messages.totalUsd).toBeCloseTo(messages.unitUsd * 10_000, 9);
    expect(plan.totals.usd).toBeCloseTo(create.totalUsd + messages.totalUsd, 9);
    expect(plan.totals.hbar).toBeCloseTo(create.totalHbar + messages.totalHbar, 9);
  });

  it('records the exchange rate used and when', async () => {
    const { fetchImpl } = recordedMirror('testnet');
    const plan = await estimateCosts([{ operation: 'hbar-transfer', count: 1 }], { fetchImpl, now: NOW });
    const recorded = fixture('testnet', 'exchangerate');
    expect(plan.exchangeRate).toEqual({
      centEquivalent: recorded.current_rate.cent_equivalent,
      hbarEquivalent: recorded.current_rate.hbar_equivalent,
      centsPerHbar: centsPerHbar('testnet'),
      asOf: new Date(Number(recorded.timestamp.split('.')[0]) * 1000).toISOString(),
      expiresAt: new Date(recorded.current_rate.expiration_time * 1000).toISOString(),
      fetchedAt: '2026-12-28T12:00:00.000Z',
    });
  });

  it('prices contract-create as FileCreate + FileAppend chunks + the fixed part + gas, each part shown', async () => {
    const { fetchImpl } = recordedMirror('testnet');
    const plan = await estimateCosts([{ operation: 'contract-create', count: 2, params: { bytecodeBytes: 4000, gas: 100000 } }], { fetchImpl });
    const line = plan.lines[0];
    expect(line.parts.map(p => [p.label, p.count, p.pricedBy])).toEqual([
      ['FileCreate (2048 B of hex bytecode)', 1, 'network'],
      ['FileAppend (4096 B)', 1, 'network'],
      ['FileAppend (1856 B)', 1, 'network'],
      ['ContractCreate (fixed part)', 1, 'network'],
      ['Gas (100000)', 1, 'gas estimate'],
    ]);
    const gasHbar = (100000 * gasPrice('testnet', 'ContractCreate')) / 1e8;
    expect(line.parts[4].unitHbar).toBeCloseTo(gasHbar, 12);
    expect(line.parts[4].unitUsd).toBeCloseTo(gasHbar * centsPerHbar('testnet') / 100, 12);
    expect(line.unitUsd).toBeCloseTo(line.parts.reduce((s, p) => s + p.unitUsd * p.count, 0), 12);
    expect(line.totalUsd).toBeCloseTo(line.unitUsd * 2, 12);
    expect(line.pricedBy).toBe('gas estimate');
  });

  it('splits large bytecode like ContractCreateFlow (2048 B in FileCreate, then 4096 B appends)', () => {
    // 24,576 B of bytecode = 49,152 B of hex = 2,048 + 11 × 4,096 + 2,048
    const plan = costComponents({ operation: 'contract-create', count: 1, params: { bytecodeBytes: 24576, gas: 1 } });
    if ('reason' in plan) throw new Error(plan.reason);
    expect(plan.components.map(c => [c.label, c.count])).toEqual([
      ['FileCreate (2048 B of hex bytecode)', 1],
      [`FileAppend (${FILE_APPEND_CHUNK_BYTES} B)`, 11],
      ['FileAppend (2048 B)', 1],
      ['ContractCreate (fixed part)', 1],
      ['Gas (1)', 1],
    ]);
    // Small bytecode fits in FileCreate alone
    const small = costComponents({ operation: 'contract-create', count: 1, params: { bytecodeBytes: 500, gas: 1 } });
    if ('reason' in small) throw new Error(small.reason);
    expect(small.components.map(c => c.label)).toEqual(['FileCreate (1000 B of hex bytecode)', 'ContractCreate (fixed part)', 'Gas (1)']);
  });
});

describe('estimateCosts: requests', () => {
  it('sends one price request per distinct operation and params, not per count, and one exchange-rate request', async () => {
    const { fetchImpl, calls } = recordedMirror('testnet');
    const plan = await estimateCosts([
      { operation: 'hbar-transfer', count: 1 },
      { operation: 'hbar-transfer', count: 5000 },
      { operation: 'topic-message-submit', count: 10, params: { messageBytes: 100 } },
      { operation: 'topic-message-submit', count: 20 },
      { operation: 'topic-message-submit', count: 30, params: { messageBytes: 1000 } },
    ], { fetchImpl });
    expect(plan.complete).toBe(true);
    const posts = calls.filter(c => c.method === 'POST').map(c => c.key).sort();
    expect(posts).toEqual(['hbar-transfer', 'topic-message-submit-1000b', 'topic-message-submit-100b']);
    expect(calls.filter(c => c.url.endsWith('/network/exchangerate'))).toHaveLength(1);
    // No contract line: the gas price is not asked for
    expect(calls.filter(c => c.method === 'GET' && c.url.endsWith('/network/fees'))).toHaveLength(0);
    expect(calls.every(c => c.method !== 'POST' || c.url.endsWith('/network/fees?mode=INTRINSIC'))).toBe(true);
  });

  it('asks for the gas price once for several contract lines', async () => {
    const { fetchImpl, calls } = recordedMirror('testnet');
    await estimateCosts([
      { operation: 'contract-execute', count: 10, params: { gas: 30000 } },
      { operation: 'contract-execute', count: 10, params: { gas: 60000 } },
      { operation: 'contract-create', count: 1, params: { bytecodeBytes: 4000, gas: 100000 } },
    ], { fetchImpl });
    expect(calls.filter(c => c.method === 'GET' && c.url.endsWith('/network/fees'))).toHaveLength(1);
    expect(calls.filter(c => c.key === 'contract-execute')).toHaveLength(1);
  });
});

describe('estimateCosts: failures are reported, never priced from a fallback', () => {
  it('a fee endpoint 500 for one operation makes that line unavailable; the others are priced', async () => {
    const { fetchImpl } = recordedMirror('testnet', { 'token-mint': () => respond(500, { _status: { messages: [{ message: 'Internal Server Error' }] } }) });
    const items: CostItem[] = [{ operation: 'token-create', count: 1 }, { operation: 'token-mint', count: 1000 }, { operation: 'hbar-transfer', count: 5000 }];
    const plan = await estimateCosts(items, { fetchImpl });
    expect(plan.complete).toBe(false);
    expect(plan.lines.map(l => l.operation)).toEqual(['token-create', 'hbar-transfer']);
    expect(plan.unavailable).toEqual([{ item: items[1], reason: 'TokenMint (fungible): mirror /network/fees: HTTP 500 (Internal Server Error)' }]);
    expect(plan.totals.usd).toBeCloseTo(1 + 5000 * 0.0001, 9);
  });

  it('a network error or a response without a total is unavailable too', async () => {
    const { fetchImpl } = recordedMirror('testnet', {
      'token-mint': () => { throw new Error('socket hang up'); },
      'topic-create': () => respond(200, { unexpected: true }),
    });
    const plan = await estimateCosts([{ operation: 'token-mint', count: 1 }, { operation: 'topic-create', count: 1 }], { fetchImpl });
    expect(plan.lines).toEqual([]);
    expect(plan.unavailable.map(u => u.reason)).toEqual([
      'TokenMint (fungible): mirror /network/fees: socket hang up',
      'TopicCreate: mirror /network/fees returned no total',
    ]);
  });

  it('a contract-create part that fails makes the whole line unavailable', async () => {
    const { fetchImpl } = recordedMirror('testnet', { 'file-append-1856b': () => respond(500, {}) });
    const plan = await estimateCosts([{ operation: 'contract-create', count: 1, params: { bytecodeBytes: 4000, gas: 100000 } }], { fetchImpl });
    expect(plan.lines).toEqual([]);
    expect(plan.unavailable[0].reason).toBe('FileAppend (1856 B): mirror /network/fees: HTTP 500');
  });

  it('an exchange-rate failure makes the whole plan unavailable with a clear reason, and nothing is priced', async () => {
    const { fetchImpl, calls } = recordedMirror('testnet', { exchangerate: () => respond(503, {}) });
    const items: CostItem[] = [{ operation: 'token-create', count: 1 }, { operation: 'hbar-transfer', count: 10 }];
    const plan = await estimateCosts(items, { fetchImpl });
    expect(plan).toEqual({
      network: 'testnet',
      lines: [],
      totals: { usd: 0, hbar: 0 },
      unavailable: items.map(item => ({ item, reason: 'exchange rate unavailable: mirror /network/exchangerate: HTTP 503' })),
      complete: false,
    });
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(0);
  });

  it('an exchange-rate response without a usable rate is unavailable', async () => {
    const { fetchImpl } = recordedMirror('testnet', { exchangerate: () => respond(200, { current_rate: { cent_equivalent: 0, hbar_equivalent: 30000 } }) });
    const plan = await estimateCosts([{ operation: 'token-create', count: 1 }], { fetchImpl });
    expect(plan.complete).toBe(false);
    expect(plan.unavailable[0].reason).toMatch(/^exchange rate unavailable: .*no usable current_rate/);
  });

  it('a gas price failure makes the contract lines unavailable; the others are priced', async () => {
    const { fetchImpl } = recordedMirror('testnet', { gasprices: () => respond(500, {}) });
    const plan = await estimateCosts([{ operation: 'contract-execute', count: 1, params: { gas: 30000 } }, { operation: 'topic-create', count: 1 }], { fetchImpl });
    expect(plan.lines.map(l => l.operation)).toEqual(['topic-create']);
    expect(plan.unavailable[0].reason).toBe('gas price: mirror GET /network/fees: HTTP 500');
  });

  it('a missing gas figure is unavailable (gas is never guessed)', async () => {
    const { fetchImpl, calls } = recordedMirror('testnet');
    const plan = await estimateCosts([
      { operation: 'contract-execute', count: 1 },
      { operation: 'contract-create', count: 1, params: { bytecodeBytes: 4000 } },
      { operation: 'contract-create', count: 1, params: { gas: 100000 } },
    ], { fetchImpl });
    expect(plan.lines).toEqual([]);
    expect(plan.unavailable.map(u => u.reason)).toEqual([
      expect.stringMatching(/^contract-execute needs params\.gas/),
      expect.stringMatching(/^contract-create needs params\.gas/),
      expect.stringMatching(/^contract-create needs params\.bytecodeBytes/),
    ]);
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(0);
  });

  it.each<[CostItem, RegExp]>([
    [{ operation: 'hbar-transfer', count: 0 }, /count must be a positive integer/],
    [{ operation: 'hbar-transfer', count: 1.5 }, /count must be a positive integer/],
    [{ operation: 'topic-message-submit', count: 1, params: { messageBytes: 2000 } }, /messageBytes must be an integer from 1 to 1024/],
    [{ operation: 'nft-mint', count: 1, params: { nftsPerMint: 11 } }, /nftsPerMint must be an integer from 1 to 10/],
    [{ operation: 'nft-mint', count: 1, params: { nftMetadataBytes: 101 } }, /nftMetadataBytes must be an integer from 1 to 100/],
    [{ operation: 'token-burn' as CostItem['operation'], count: 1 }, /unknown operation "token-burn"/],
  ])('an invalid item is unavailable: %j', async (item, reason) => {
    const { fetchImpl } = recordedMirror('testnet');
    const plan = await estimateCosts([item, { operation: 'topic-create', count: 1 }], { fetchImpl });
    expect(plan.unavailable).toEqual([{ item, reason: expect.stringMatching(reason) }]);
    expect(plan.lines.map((l: CostLine) => l.operation)).toEqual(['topic-create']);
    expect(plan.complete).toBe(false);
  });
});

describe('the priced transactions are never signed', () => {
  const items: CostItem[] = [...CASES.map(c => c.item), { operation: 'contract-create', count: 1, params: { bytecodeBytes: 24576, gas: 1 } }];
  it.each(items.map(item => [item.operation, item] as const))('%s: empty signature map, placeholder payer', (_name, item) => {
    const plan = costComponents(item);
    if ('reason' in plan) throw new Error(plan.reason);
    for (const component of plan.components) {
      if (component.kind !== 'transaction') continue;
      const bytes = component.build();
      const transaction = proto.Transaction.decode(bytes);
      expect(transaction.sigMap?.sigPair ?? []).toHaveLength(0);
      const signed = proto.SignedTransaction.decode(transaction.signedTransactionBytes);
      expect(signed.sigMap?.sigPair ?? []).toHaveLength(0);
      const body = decodeBody(bytes);
      expect(String(body.transactionID?.accountID?.accountNum)).toBe('1001');
      expect(bytes.length).toBeLessThan(6144); // a transaction's size limit
    }
  });
});
