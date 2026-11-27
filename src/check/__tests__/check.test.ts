// src/check/__tests__/check.test.ts
//
// The map-vs-chain comparison. Pure cases use hand-built chain snapshots (no
// network); one integration case drives runCheck through a fixture-backed
// adapter. A live smoke test runs only with APIX_LIVE=1.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseMap } from '../../map/parse';
import { NormalisedKey, AccountInfo, TokenInfo, TokenProperties, ContractInfo, TOKEN_KEY_ROLES, NONE_KEY, ReadStatus } from '../../chain/adapter';
import { HederaAdapter } from '../../adapters/hedera';
import { FetchLike, FetchResponse } from '../../adapters/hedera/mirror';
import { compareEntities, keysEqual, ChainSnapshot, runCheck, checkExitCode, checkArtifactPath, toArtifact, canonicalJson } from '../index';

const OK: ReadStatus = { state: 'ok' };
const single = (pk: string): NormalisedKey => ({ kind: 'single', publicKeys: [pk.toLowerCase()], contractIds: [] });
const thresholdKey = (pks: string[], t: number): NormalisedKey => ({ kind: 'threshold', publicKeys: pks, contractIds: [], threshold: t });
const none = (): NormalisedKey => ({ ...NONE_KEY });
const account = (id: string, key: NormalisedKey, evmAddress?: string): AccountInfo => ({ accountId: id, read: OK, key, evmAddress });

function tokenInfo(id: string, keys: Partial<Record<(typeof TOKEN_KEY_ROLES)[number], NormalisedKey>>, read: ReadStatus = OK): TokenInfo {
  const all = {} as Record<(typeof TOKEN_KEY_ROLES)[number], NormalisedKey>;
  for (const role of TOKEN_KEY_ROLES) all[role] = keys[role] ?? none();
  return { tokenId: id, read, keys: all };
}
const contractInfo = (id: string, over: Partial<ContractInfo> = {}): ContractInfo => ({
  contractId: id, read: OK, adminKey: none(), proxy: { kind: 'none', read: OK }, ...over,
});

const lineOf = () => 1;
const rules = (fs2: { rule: string }[]) => fs2.map(f => f.rule).sort();

const MAP = `
apix: 1
project: t
networks: [testnet]
holders:
  svc: { kind: service, account: { testnet: 0.0.5 } }
  board: { kind: multisig, threshold: 2, members: [a, b], account: { testnet: 0.0.6 } }
  a: { kind: person, account: { testnet: 0.0.7 } }
  b: { kind: person, account: { testnet: 0.0.8 } }
tokens:
  TKN:
    id: { testnet: 0.0.100 }
    keys: { admin: svc, supply: none }
contracts:
  C:
    id: { testnet: 0.0.200 }
    admin_key: svc
    upgrade: none
`;
const map = parseMap(MAP).map!;
const SVC_KEY = 'aa'.repeat(32);

describe('keysEqual', () => {
  it('single keys compare by hex, case-insensitively', () => {
    expect(keysEqual(single('AABB'), single('aabb'))).toBe(true);
    expect(keysEqual(single('aabb'), single('ccdd'))).toBe(false);
  });
  it('threshold keys compare on members (order-independent) and threshold', () => {
    expect(keysEqual(thresholdKey(['a', 'b'], 2), thresholdKey(['b', 'a'], 2))).toBe(true);
    expect(keysEqual(thresholdKey(['a', 'b'], 2), thresholdKey(['a', 'b'], 1))).toBe(false);
  });
  it('different kinds are never equal', () => {
    expect(keysEqual(single('a'), thresholdKey(['a'], 1))).toBe(false);
  });
});

describe('compareEntities', () => {
  const base = (): ChainSnapshot => ({
    network: 'testnet',
    tokens: { TKN: tokenInfo('0.0.100', { admin: single(SVC_KEY) }) },
    contracts: { C: contractInfo('0.0.200', { adminKey: single(SVC_KEY) }) },
    holderAccounts: { svc: account('0.0.5', single(SVC_KEY)) },
  });

  it('is clean when the chain matches the map', () => {
    expect(compareEntities(map, base(), lineOf)).toEqual([]);
  });

  it('blocks when a key exists that the map says is none', () => {
    const snap = base();
    snap.tokens.TKN.keys.supply = single('bb'.repeat(32)); // map says supply: none
    expect(rules(compareEntities(map, snap, lineOf))).toContain('check/unexpected-key');
  });

  it('warns when a declared key is missing on-chain', () => {
    const snap = base();
    snap.tokens.TKN.keys.admin = none(); // map says admin: svc
    expect(rules(compareEntities(map, snap, lineOf))).toContain('check/key-missing');
  });

  it('blocks when a key is held by someone else', () => {
    const snap = base();
    snap.tokens.TKN.keys.admin = single('cc'.repeat(32));
    expect(rules(compareEntities(map, snap, lineOf))).toContain('check/key-holder-mismatch');
  });

  it('blocks when a declared multisig is a single key on-chain', () => {
    const m = parseMap(MAP.replace('admin: svc, supply: none', 'admin: board, supply: none')).map!;
    const snap = base();
    snap.holderAccounts.board = account('0.0.6', thresholdKey(['a', 'b'], 2));
    snap.tokens.TKN.keys.admin = single('cc'.repeat(32)); // single, not the board multisig
    expect(rules(compareEntities(m, snap, lineOf))).toContain('check/multisig-downgraded');
  });

  it('warns when the holder has no account on this network', () => {
    const snap = base();
    delete snap.holderAccounts.svc;
    expect(rules(compareEntities(map, snap, lineOf))).toContain('check/holder-unresolved');
  });

  it('blocks when a token in the map is not on this network', () => {
    const snap = base();
    snap.tokens.TKN = tokenInfo('0.0.100', {}, { state: 'not-found' });
    expect(rules(compareEntities(map, snap, lineOf))).toContain('check/entity-not-found');
  });

  it('blocks (never matches) when a token could not be read: the gate fails closed', () => {
    const snap = base();
    snap.tokens.TKN = tokenInfo('0.0.100', {}, { state: 'error', reason: 'HTTP 500' });
    const found = compareEntities(map, snap, lineOf);
    expect(rules(found)).toContain('check/entity-unreadable');
    expect(found.find(f => f.rule === 'check/entity-unreadable')?.severity).toBe('blocker');
    expect(found.every(f => f.rule !== 'check/key-holder-mismatch')).toBe(true);
  });

  it('treats a self-referential contract admin key as "none" but reports it as info', () => {
    const m = parseMap(MAP.replace('admin_key: svc', 'admin_key: none')).map!;
    const snap = base();
    snap.contracts.C = contractInfo('0.0.200', { adminKey: { kind: 'self', publicKeys: [], contractIds: ['0.0.200'] } });
    const found = compareEntities(m, snap, lineOf);
    expect(found.filter(f => f.rule === 'check/unexpected-key')).toEqual([]); // not a blocker
    const self = found.find(f => f.rule === 'check/self-admin');
    expect(self?.severity).toBe('info');
    expect(self?.message).toMatch(/controlled by itself/);
  });

  it('still blocks when a none-declared contract admin is another contract', () => {
    const m = parseMap(MAP.replace('admin_key: svc', 'admin_key: none')).map!;
    const snap = base();
    snap.contracts.C = contractInfo('0.0.200', { adminKey: { kind: 'contract', publicKeys: [], contractIds: ['0.0.999'] } });
    expect(rules(compareEntities(m, snap, lineOf))).toContain('check/unexpected-key');
  });

  it('blocks when a map-immutable contract is an upgradeable proxy', () => {
    const snap = base();
    snap.contracts.C = contractInfo('0.0.200', { adminKey: single(SVC_KEY), proxy: { kind: 'eip1967', implementation: '0xabc', admin: '0xdef', read: OK } });
    expect(rules(compareEntities(map, snap, lineOf))).toContain('check/unexpected-upgrade');
  });

  it('matches a proxy admin against the holder EVM address', () => {
    const m = parseMap(MAP.replace('upgrade: none', 'upgrade: { by: svc }')).map!;
    const snap = base();
    snap.holderAccounts.svc = account('0.0.5', single(SVC_KEY), '0x00000000000000000000000000000000000abc01');
    snap.contracts.C = contractInfo('0.0.200', { adminKey: single(SVC_KEY), proxy: { kind: 'eip1967', implementation: '0ximpl', admin: '0x00000000000000000000000000000000000ABC01', read: OK } });
    expect(compareEntities(m, snap, lineOf).filter(f => f.rule.startsWith('check/upgrade'))).toEqual([]);
  });

  it('blocks when the proxy admin is not the declared holder', () => {
    const m = parseMap(MAP.replace('upgrade: none', 'upgrade: { by: svc }')).map!;
    const snap = base();
    snap.holderAccounts.svc = account('0.0.5', single(SVC_KEY), '0x00000000000000000000000000000000000abc01');
    snap.contracts.C = contractInfo('0.0.200', { adminKey: single(SVC_KEY), proxy: { kind: 'eip1967', implementation: '0ximpl', admin: '0x00000000000000000000000000000000000fffff', read: OK } });
    expect(rules(compareEntities(m, snap, lineOf))).toContain('check/upgrade-admin-mismatch');
  });
});

describe('compareEntities — decided token values', () => {
  const tokenWithProps = (id: string, properties?: TokenProperties): TokenInfo => ({ ...tokenInfo(id, {}), properties });
  const mapOf = (tokenBody: string, holders = '  shop: { kind: service, account: { testnet: 0.0.50 } }') =>
    parseMap(`apix: 1\nproject: t\nnetworks: [testnet]\nholders:\n${holders}\ntokens:\n  T:\n    id: { testnet: 0.0.100 }\n${tokenBody}`).map!;
  const snapOf = (properties: TokenProperties | undefined, holderAccounts: Record<string, AccountInfo> = {}) =>
    ({ network: 'testnet' as const, tokens: { T: tokenWithProps('0.0.100', properties) }, contracts: {}, holderAccounts });
  const propFindings = (m: ReturnType<typeof mapOf>, s: ReturnType<typeof snapOf>) =>
    compareEntities(m, s, lineOf).filter(f => f.rule.startsWith('check/token-property') || f.rule === 'check/treasury-mismatch' || f.rule.startsWith('check/holder-'));

  it('the run drift: map REWARD/6 vs chain RWD/0 → exactly two blockers (symbol, decimals)', () => {
    const m = mapOf('    symbol: REWARD\n    decimals: 6\n');
    const found = compareEntities(m, snapOf({ symbol: 'RWD', decimals: 0 }), lineOf);
    expect(found).toHaveLength(2);
    expect(found.every(f => f.rule === 'check/token-property-mismatch' && f.severity === 'blocker')).toBe(true);
    const symbolF = found.find(f => f.title.includes('symbol'))!;
    const decimalsF = found.find(f => f.title.includes('decimals'))!;
    expect(symbolF.message).not.toContain('fixed when a token is created');
    expect(decimalsF.message).toContain('This is fixed when a token is created');
  });

  it('is clean when every declared value matches', () => {
    const m = mapOf('    symbol: R\n    type: fungible\n    decimals: 6\n    supply_type: finite\n    max_supply: "1000000000000"\n    treasury: shop\n');
    const s = snapOf({ symbol: 'R', type: 'fungible', decimals: 6, supplyType: 'finite', maxSupply: '1000000000000', treasuryAccountId: '0.0.50' }, { shop: account('0.0.50', single('aa'.repeat(32))) });
    expect(propFindings(m, s)).toEqual([]);
  });

  it('checks nothing left out of the map, whatever the chain says', () => {
    const m = mapOf('    keys: { admin: none }\n'); // no decided values declared
    const s = snapOf({ symbol: 'ANYTHING', decimals: 9, maxSupply: '42' });
    expect(propFindings(m, s)).toEqual([]);
  });

  it('matches max_supply as a string with leading zeros stripped, blocks a real difference', () => {
    const m = mapOf('    supply_type: finite\n    max_supply: "1000000000000"\n');
    expect(propFindings(m, snapOf({ supplyType: 'finite', maxSupply: '1000000000000' }))).toEqual([]);
    expect(propFindings(m, snapOf({ supplyType: 'finite', maxSupply: '0001000000000000' }))).toEqual([]); // leading zeros
    const diff = propFindings(m, snapOf({ supplyType: 'finite', maxSupply: '999' }));
    expect(diff).toHaveLength(1);
    expect(diff[0].rule).toBe('check/token-property-mismatch');
    expect(diff[0].title).toContain('max_supply');
  });

  it('compares a beyond-safe-integer max_supply exactly, as strings (no Number rounding)', () => {
    const m = mapOf('    supply_type: finite\n    max_supply: "100000000000000000"\n');
    expect(propFindings(m, snapOf({ supplyType: 'finite', maxSupply: '100000000000000000' }))).toEqual([]);
    const off = propFindings(m, snapOf({ supplyType: 'finite', maxSupply: '100000000000000001' }));
    expect(off.map(x => x.rule)).toEqual(['check/token-property-mismatch']);
    expect(off[0].title).toContain('max_supply');
  });

  describe('treasury', () => {
    const m = mapOf('    treasury: shop\n');
    it('matches when the chain treasury is the holder account', () => {
      expect(propFindings(m, snapOf({ treasuryAccountId: '0.0.50' }, { shop: account('0.0.50', single('aa'.repeat(32))) }))).toEqual([]);
    });
    it('blocks when the chain treasury is a different account', () => {
      const f = propFindings(m, snapOf({ treasuryAccountId: '0.0.999' }, { shop: account('0.0.50', single('aa'.repeat(32))) }));
      expect(f.map(x => x.rule)).toEqual(['check/treasury-mismatch']);
      expect(f[0].severity).toBe('blocker');
    });
    it('warns when the treasury holder has no account on this network', () => {
      const f = propFindings(m, snapOf({ treasuryAccountId: '0.0.50' }, {})); // shop not read
      expect(f.map(x => x.rule)).toEqual(['check/holder-unresolved']);
      expect(f[0].severity).toBe('warning');
    });
    it('blocks when the treasury holder account could not be read', () => {
      const unreadable: AccountInfo = { accountId: '0.0.50', read: { state: 'error', reason: 'HTTP 500' }, key: none() };
      const f = propFindings(m, snapOf({ treasuryAccountId: '0.0.50' }, { shop: unreadable }));
      expect(f.map(x => x.rule)).toEqual(['check/holder-unreadable']);
      expect(f[0].severity).toBe('blocker');
    });
  });

  it('blocks (never matches) a declared value the chain did not provide', () => {
    const m = mapOf('    decimals: 6\n');
    const f = propFindings(m, snapOf(undefined)); // read ok but no properties
    expect(f.map(x => x.rule)).toEqual(['check/token-property-unreadable']);
    expect(f[0].severity).toBe('blocker');
  });
});

// --- runCheck through a fixture-backed adapter ---

function respond(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
function fakeFetch(routes: Array<[string, unknown]>): FetchLike {
  return async (url: string) => {
    for (const [needle, body] of routes) if (url.includes(needle)) return respond(200, body);
    return respond(404, {});
  };
}

describe('runCheck (fixture adapter)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-check-'));
  fs.writeFileSync(path.join(dir, 'apix.yaml'), `
apix: 1
project: t
networks: [testnet]
holders:
  svc: { kind: service, account: { testnet: 0.0.5 } }
tokens:
  TKN:
    id: { testnet: 0.0.100 }
    keys: { admin: svc, supply: none }
`);
  const KEY = { _type: 'ECDSA_SECP256K1', key: '02' + 'ab'.repeat(32) };
  const adapter = new HederaAdapter({
    network: 'testnet',
    sleep: async () => {},
    fetchImpl: fakeFetch([
      ['/accounts/0.0.5', { account: '0.0.5', evm_address: '0xabc', key: KEY }],
      ['/tokens/0.0.100', { token_id: '0.0.100', admin_key: KEY, supply_key: null }],
    ]),
  });

  it('reports clean when chain matches', async () => {
    const outcome = await runCheck(dir, 'testnet', adapter);
    expect(outcome.kind).toBe('checked');
    if (outcome.kind === 'checked') {
      expect(outcome.result.findings).toEqual([]);
      expect(outcome.result.checked).toEqual({ tokens: 1, contracts: 0, accounts: 1 });
      expect(checkExitCode(outcome)).toBe(0);
    }
  });

  it('returns invalid-map (exit 2) for a broken map', async () => {
    const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-check-bad-'));
    fs.writeFileSync(path.join(bad, 'apix.yaml'), 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  a: { kind: robot }\n');
    const outcome = await runCheck(bad, 'testnet', adapter);
    expect(outcome.kind).toBe('invalid-map');
    expect(checkExitCode(outcome)).toBe(2);
  });
});

describe('the --write artifact is byte-stable', () => {
  const result = {
    schemaVersion: 1 as const, command: 'check' as const, root: '/some/abs/path', map: 'apix.yaml', network: 'testnet' as const,
    checked: { tokens: 1, contracts: 0, accounts: 1 }, notOnNetwork: ['token:Z', 'token:A'], reads: { ok: 2, notFound: 0, failed: 0 },
    findings: [{ id: 'abc', rule: 'check/unexpected-key', area: 'authority' as const, severity: 'blocker' as const, source: 'deterministic' as const, title: 'T', message: 'M', fix: 'F', file: 'apix.yaml', line: 3 }],
    summary: { blocker: 1, warning: 0, info: 0 },
  };
  it('produces identical bytes across runs and drops the absolute root', () => {
    const a = canonicalJson(toArtifact(result));
    const b = canonicalJson(toArtifact(result));
    expect(a).toBe(b);
    expect(a).not.toContain('/some/abs/path');
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}T/); // no ISO timestamp
    expect(a.endsWith('\n')).toBe(true);
    expect(a.indexOf('"command"')).toBeLessThan(a.indexOf('"schemaVersion"')); // keys sorted
    expect(JSON.parse(a).notOnNetwork).toEqual(['token:A', 'token:Z']); // sorted
  });

  it('defaults to apix/check.<network>.json, not the gitignored .apix/', () => {
    expect(checkArtifactPath('.', 'testnet')).toBe(path.join('.', 'apix', 'check.testnet.json'));
    expect(checkArtifactPath('/repo', 'mainnet')).toBe(path.join('/repo', 'apix', 'check.mainnet.json'));
    expect(checkArtifactPath('.', 'testnet')).not.toContain('.apix');
  });
});

const liveOrSkip = process.env.APIX_LIVE === '1' ? describe : describe.skip;
liveOrSkip('live check of the proof example (APIX_LIVE=1)', () => {
  jest.setTimeout(30000);
  it('checks docs/examples/proof-app.apix.yaml against testnet', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-check-live-'));
    fs.copyFileSync(path.join(__dirname, '..', '..', '..', 'docs', 'examples', 'proof-app.apix.yaml'), path.join(dir, 'apix.yaml'));
    const outcome = await runCheck(dir, 'testnet');
    expect(outcome.kind).toBe('checked');
    if (outcome.kind === 'checked') {
      // The operator holds the token admin/supply keys, so those match.
      expect(outcome.result.findings.some(f => f.rule === 'check/key-holder-mismatch' && f.message.includes('APIXP'))).toBe(false);
      expect(outcome.result.reads.failed).toBe(0);
    }
  });
});
