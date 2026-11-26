// src/adapters/hedera/__tests__/fees.test.ts
//
// The fee-estimate spike. Unit test against recorded mirror responses; one live
// test behind APIX_LIVE=1.

import * as fs from 'fs';
import * as path from 'path';
import { estimateTokenCreate, unsignedTokenCreateBytes, BinaryFetchLike, BinaryFetchResponse } from '../fees';

const FIX = path.join(__dirname, '..', '__fixtures__');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));

function respond(status: number, body: unknown): BinaryFetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}
const recorded: BinaryFetchLike = async (url) =>
  url.includes('/network/fees') ? respond(200, fixture('fee-tokencreate.json')) : respond(200, fixture('exchangerate.json'));

describe('estimateTokenCreate (recorded response)', () => {
  it('reports the TokenCreate base fee as $1.00 and the HBAR equivalent', async () => {
    const estimate = await estimateTokenCreate({ fetchImpl: recorded });
    expect(estimate.transactionType).toBe('TokenCreate');
    expect(estimate.totalTinycents).toBe(10_000_000_000);
    expect(estimate.usd).toBeCloseTo(1.0, 6);
    // 1e10 tinycents = 100 cents; at ~5.18 cents/HBAR ≈ 19.3 HBAR
    expect(estimate.hbar).toBeGreaterThan(15);
    expect(estimate.hbar).toBeLessThan(25);
    expect(estimate.breakdown.serviceTinycents).toBeGreaterThan(0);
  });

  it('throws a clear error when the fee endpoint fails', async () => {
    const failing: BinaryFetchLike = async (url) => (url.includes('/network/fees') ? respond(400, {}) : respond(200, {}));
    await expect(estimateTokenCreate({ fetchImpl: failing })).rejects.toThrow(/network\/fees: HTTP 400/);
  });
});

describe('unsignedTokenCreateBytes', () => {
  it('builds a non-empty single Transaction protobuf with no signature', () => {
    const bytes = unsignedTokenCreateBytes();
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes.length).toBeLessThan(300); // a bare, unsigned TokenCreate is small
  });
});

const liveOrSkip = process.env.APIX_LIVE === '1' ? describe : describe.skip;
liveOrSkip('live fee estimate (APIX_LIVE=1)', () => {
  jest.setTimeout(30000);
  it('estimates a real TokenCreate on testnet at roughly $1', async () => {
    const estimate = await estimateTokenCreate({ network: 'testnet' });
    expect(estimate.usd).toBeGreaterThan(0.5);
    expect(estimate.usd).toBeLessThan(5);
    expect(estimate.hbar).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log(`Live TokenCreate estimate: $${estimate.usd.toFixed(4)} (${estimate.hbar.toFixed(4)} HBAR, ${estimate.exchangeRate.centsPerHbar.toFixed(4)} cents/HBAR)`);
  });
});
