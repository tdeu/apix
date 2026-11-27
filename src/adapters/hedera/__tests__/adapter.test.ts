// src/adapters/hedera/__tests__/adapter.test.ts
//
// The Hedera read adapter, tested against recorded mirror-node responses (no
// network). Threshold and proxy cases are built offline with the SDK. The live
// smoke test at the end runs only when APIX_LIVE=1.

import * as fs from 'fs';
import * as path from 'path';
import { PublicKey, KeyList } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { HederaAdapter, MirrorClient, mirrorBaseUrl, normaliseMirrorKey, addressFromSlot, EIP1967_SLOTS, FetchLike, FetchResponse } from '../index';

const FIX = path.join(__dirname, '..', '__fixtures__');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));

function respond(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

/** Route requests by a url-substring match; first match wins */
function fakeFetch(routes: Array<[string, () => FetchResponse]>): FetchLike {
  return async (url: string) => {
    for (const [needle, make] of routes) if (url.includes(needle)) return make();
    return respond(404, { _status: { messages: [{ message: 'Not found' }] } });
  };
}

const noSleep = async () => {};

function thresholdKeyHex(threshold: number): string {
  const members = [
    PublicKey.fromStringED25519('aa'.repeat(32)),
    PublicKey.fromStringED25519('bb'.repeat(32)),
    PublicKey.fromStringECDSA('02' + 'cc'.repeat(32)),
  ];
  return Buffer.from(proto.Key.encode(new KeyList(members, threshold)._toProtobufKey()).finish()).toString('hex');
}

function storageWord(address: string): string {
  return '0x' + address.replace(/^0x/, '').padStart(64, '0');
}

describe('mirrorBaseUrl', () => {
  it('defaults per network', () => {
    expect(mirrorBaseUrl('testnet', {})).toBe('https://testnet.mirrornode.hedera.com/api/v1');
    expect(mirrorBaseUrl('mainnet', {})).toBe('https://mainnet.mirrornode.hedera.com/api/v1');
  });
  it('is overridable by env, per network and generally', () => {
    expect(mirrorBaseUrl('testnet', { APIX_MIRROR_URL_TESTNET: 'http://localhost:5551/api/v1/' })).toBe('http://localhost:5551/api/v1');
    expect(mirrorBaseUrl('mainnet', { APIX_MIRROR_URL: 'http://mirror.internal/api/v1' })).toBe('http://mirror.internal/api/v1');
  });
});

describe('normaliseMirrorKey', () => {
  it('reads a single ECDSA key as hex', () => {
    const key = normaliseMirrorKey({ _type: 'ECDSA_SECP256K1', key: '02ABCD' });
    expect(key).toEqual({ kind: 'single', publicKeys: ['02abcd'], contractIds: [] });
  });
  it('reads a single ED25519 key', () => {
    expect(normaliseMirrorKey({ _type: 'ED25519', key: 'AA'.repeat(32) }).kind).toBe('single');
  });
  it('treats null/absent as none', () => {
    expect(normaliseMirrorKey(null)).toEqual({ kind: 'none', publicKeys: [], contractIds: [] });
  });
  it('decodes a ProtobufEncoded contract-id key', () => {
    // The real StringStore admin key (a contract-id self key)
    const key = normaliseMirrorKey({ _type: 'ProtobufEncoded', key: '0a0518d3989205' });
    expect(key.kind).toBe('contract');
    expect(key.contractIds).toEqual(['0.0.10783827']);
    expect(key.publicKeys).toEqual([]);
  });
  it('decodes a ProtobufEncoded 2-of-3 threshold key', () => {
    const key = normaliseMirrorKey({ _type: 'ProtobufEncoded', key: thresholdKeyHex(2) });
    expect(key.kind).toBe('threshold');
    expect(key.threshold).toBe(2);
    expect(key.publicKeys).toHaveLength(3);
    expect(key.publicKeys).toContain('aa'.repeat(32));
  });
});

describe('addressFromSlot', () => {
  it('extracts the low 20 bytes', () => {
    expect(addressFromSlot(storageWord('0x00000000000000000000000000000000000abc01'))).toBe('0x00000000000000000000000000000000000abc01');
  });
  it('returns null for a zero or absent slot', () => {
    expect(addressFromSlot(storageWord('0x0000000000000000000000000000000000000000'))).toBeNull();
    expect(addressFromSlot(undefined)).toBeNull();
  });
});

describe('MirrorClient.get', () => {
  it('returns ok with the body', async () => {
    const client = new MirrorClient({ network: 'testnet', fetchImpl: fakeFetch([['/accounts/0.0.1', () => respond(200, { account: '0.0.1' })]]), sleep: noSleep });
    const result = await client.get('/accounts/0.0.1');
    expect(result).toEqual({ state: 'ok', body: { account: '0.0.1' } });
  });
  it('maps 404 to not-found', async () => {
    const client = new MirrorClient({ network: 'testnet', fetchImpl: fakeFetch([]), sleep: noSleep });
    expect((await client.get('/accounts/0.0.9')).state).toBe('not-found');
  });
  it('retries on 5xx then succeeds', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => { calls++; return calls < 3 ? respond(503, {}) : respond(200, { ok: true }); };
    const client = new MirrorClient({ network: 'testnet', fetchImpl, sleep: noSleep, maxRetries: 3 });
    const result = await client.get('/x');
    expect(result.state).toBe('ok');
    expect(calls).toBe(3);
  });
  it('gives up with an error after retries on persistent 5xx', async () => {
    const client = new MirrorClient({ network: 'testnet', fetchImpl: async () => respond(500, {}), sleep: noSleep, maxRetries: 2 });
    const result = await client.get('/x');
    expect(result.state).toBe('error');
    if (result.state === 'error') expect(result.reason).toMatch(/HTTP 500/);
  });
  it('does not retry other 4xx', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => { calls++; return respond(400, {}); };
    const client = new MirrorClient({ network: 'testnet', fetchImpl, sleep: noSleep, maxRetries: 3 });
    expect((await client.get('/x')).state).toBe('error');
    expect(calls).toBe(1);
  });
});

describe('HederaAdapter.getAccount', () => {
  it('reads an account key from a recorded response', async () => {
    const adapter = new HederaAdapter({ network: 'testnet', fetchImpl: fakeFetch([['/accounts/', () => respond(200, fixture('account-ecdsa.json'))]]), sleep: noSleep });
    const info = await adapter.getAccount('0.0.10780747');
    expect(info.read.state).toBe('ok');
    expect(info.key.kind).toBe('single');
    expect(info.key.publicKeys[0]).toBe('020b6a83231765a82e108f2de201eee3d747b380b7189390ae1930f8c3e95b2b22');
  });
  it('reports not-found as status, not an exception, with no key', async () => {
    const adapter = new HederaAdapter({ network: 'testnet', fetchImpl: fakeFetch([]), sleep: noSleep });
    const info = await adapter.getAccount('0.0.999999999');
    expect(info.read.state).toBe('not-found');
    expect(info.key.kind).toBe('none');
  });
});

describe('HederaAdapter.getToken', () => {
  it('reads every key role, with unset roles as none', async () => {
    const adapter = new HederaAdapter({ network: 'testnet', fetchImpl: fakeFetch([['/tokens/', () => respond(200, fixture('token-apixp.json'))]]), sleep: noSleep });
    const info = await adapter.getToken('0.0.10783823');
    expect(info.read.state).toBe('ok');
    expect(info.keys.admin.kind).toBe('single');
    expect(info.keys.supply.kind).toBe('single');
    expect(info.keys.kyc.kind).toBe('none');
    expect(info.keys.freeze.kind).toBe('none');
    expect(Object.keys(info.keys)).toHaveLength(8);
  });
  it('reports an error read with all roles none', async () => {
    const adapter = new HederaAdapter({ network: 'testnet', fetchImpl: async () => respond(500, {}), sleep: noSleep, maxRetries: 0 });
    const info = await adapter.getToken('0.0.1');
    expect(info.read.state).toBe('error');
    expect(info.keys.admin.kind).toBe('none');
    expect(info.properties).toBeUndefined();
  });

  it('reads the decided values, with the right types', async () => {
    const adapter = new HederaAdapter({ network: 'testnet', fetchImpl: fakeFetch([['/tokens/', () => respond(200, fixture('token-apixp.json'))]]), sleep: noSleep });
    const info = await adapter.getToken('0.0.10783823');
    expect(info.properties).toBeDefined();
    expect(info.properties!.symbol).toBe('APIXP');
    expect(info.properties!.type).toBe('fungible'); // FUNGIBLE_COMMON mapped
    expect(info.properties!.decimals).toBe(2); // a number (string "2" in the response)
    expect(typeof info.properties!.decimals).toBe('number');
    expect(info.properties!.supplyType).toBe('infinite');
    expect(info.properties!.maxSupply).toBe('0'); // a string, never a number
    expect(typeof info.properties!.maxSupply).toBe('string');
    expect(info.properties!.treasuryAccountId).toBe('0.0.10780747');
  });

  it('leaves a property undefined when the response omits it, never guessing', async () => {
    const body = { token_id: '0.0.5', symbol: 'NOD', type: 'FUNGIBLE_COMMON', supply_type: 'INFINITE', max_supply: '0', treasury_account_id: '0.0.9' }; // no decimals
    const adapter = new HederaAdapter({ network: 'testnet', fetchImpl: fakeFetch([['/tokens/', () => respond(200, body)]]), sleep: noSleep });
    const info = await adapter.getToken('0.0.5');
    expect(info.properties!.symbol).toBe('NOD');
    expect(info.properties!.decimals).toBeUndefined();
  });
});

describe('HederaAdapter.getContract', () => {
  it('reports the native admin key and no proxy for a plain contract', async () => {
    const adapter = new HederaAdapter({
      network: 'testnet',
      fetchImpl: fakeFetch([
        ['/state?slot=', () => respond(200, fixture('state-empty.json'))],
        ['/contracts/', () => respond(200, fixture('contract-stringstore.json'))],
      ]),
      sleep: noSleep,
    });
    const info = await adapter.getContract('0.0.10783827');
    expect(info.read.state).toBe('ok');
    expect(info.adminKey.kind).toBe('self'); // the real admin key is the contract's own id
    expect(info.adminKey.contractIds).toEqual(['0.0.10783827']);
    expect(info.proxy.kind).toBe('none');
    expect(info.proxy.read.state).toBe('ok');
    expect(info.evmAddress).toBe('0x0000000000000000000000000000000000a48c53');
  });

  it('detects an EIP-1967 proxy and its implementation and admin', async () => {
    const impl = '0x00000000000000000000000000000000000abc01';
    const admin = '0x00000000000000000000000000000000000abc02';
    const adapter = new HederaAdapter({
      network: 'testnet',
      fetchImpl: fakeFetch([
        [`/state?slot=${EIP1967_SLOTS.implementation}`, () => respond(200, { state: [{ slot: EIP1967_SLOTS.implementation, value: storageWord(impl) }] })],
        [`/state?slot=${EIP1967_SLOTS.admin}`, () => respond(200, { state: [{ slot: EIP1967_SLOTS.admin, value: storageWord(admin) }] })],
        ['/contracts/', () => respond(200, { contract_id: '0.0.5', evm_address: '0xabc', admin_key: null })],
      ]),
      sleep: noSleep,
    });
    const info = await adapter.getContract('0.0.5');
    expect(info.adminKey.kind).toBe('none');
    expect(info.proxy.kind).toBe('eip1967');
    expect(info.proxy.implementation).toBe(impl);
    expect(info.proxy.admin).toBe(admin);
  });

  it('marks the proxy read as error when the slot read fails, not as "not a proxy"', async () => {
    const adapter = new HederaAdapter({
      network: 'testnet',
      fetchImpl: fakeFetch([
        ['/state?slot=', () => respond(500, {})],
        ['/contracts/', () => respond(200, { contract_id: '0.0.5', admin_key: null })],
      ]),
      sleep: noSleep,
      maxRetries: 0,
    });
    const info = await adapter.getContract('0.0.5');
    expect(info.proxy.kind).toBe('none');
    expect(info.proxy.read.state).toBe('error');
  });
});

// Live smoke test: only with APIX_LIVE=1 (hits the public testnet mirror node).
const liveOrSkip = process.env.APIX_LIVE === '1' ? describe : describe.skip;
liveOrSkip('live testnet mirror (APIX_LIVE=1)', () => {
  const adapter = new HederaAdapter({ network: 'testnet' });
  jest.setTimeout(30000);
  it('reads the proof account, token and contract', async () => {
    const account = await adapter.getAccount('0.0.10780747');
    expect(account.read.state).toBe('ok');
    expect(account.key.kind).toBe('single');

    const token = await adapter.getToken('0.0.10783823');
    expect(token.read.state).toBe('ok');
    expect(token.keys.admin.kind).not.toBe('none');

    const contract = await adapter.getContract('0.0.10783827');
    expect(contract.read.state).toBe('ok');
    expect(contract.proxy.read.state).toBe('ok');
  });
});
