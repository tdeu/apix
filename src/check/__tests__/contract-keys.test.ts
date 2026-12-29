// src/check/__tests__/contract-keys.test.ts
//
// APIX-55: a contract that manages a token (per the map) must be in the
// matching token key on-chain, and contracts not verified on HashScan are
// reported as info. Pure cases use hand-built snapshots; the runCheck cases use
// a fixture-backed adapter and verifier. No network.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseMap } from '../../map/parse';
import {
  NormalisedKey, TokenInfo, ContractInfo, ContractVerification, ContractVerifier, TOKEN_KEY_ROLES, NONE_KEY, ReadStatus,
} from '../../chain/adapter';
import { HederaAdapter, SourcifyVerifier } from '../../adapters/hedera';
import { FetchLike, FetchResponse } from '../../adapters/hedera/mirror';
import { compareEntities, ChainSnapshot, runCheck } from '../index';

const OK: ReadStatus = { state: 'ok' };
const none = (): NormalisedKey => ({ ...NONE_KEY });
const single = (pk: string): NormalisedKey => ({ kind: 'single', publicKeys: [pk], contractIds: [] });
const contractKey = (id: string): NormalisedKey => ({ kind: 'contract', publicKeys: [], contractIds: [id] });
const threshold = (t: number, publicKeys: string[], contractIds: string[]): NormalisedKey => ({ kind: 'threshold', publicKeys, contractIds, threshold: t });

function tokenInfo(id: string, keys: Partial<Record<(typeof TOKEN_KEY_ROLES)[number], NormalisedKey>>): TokenInfo {
  const all = {} as Record<(typeof TOKEN_KEY_ROLES)[number], NormalisedKey>;
  for (const role of TOKEN_KEY_ROLES) all[role] = keys[role] ?? none();
  return { tokenId: id, read: OK, keys: all };
}
const contractInfo = (id: string, over: Partial<ContractInfo> = {}): ContractInfo => ({
  contractId: id, read: OK, adminKey: none(), proxy: { kind: 'none', read: OK }, evmAddress: '0x' + '0'.repeat(32) + '00a48785', ...over,
});

const MAP = `
apix: 1
project: t
networks: [testnet, mainnet]
holders:
  ops: { kind: service, account: { testnet: 0.0.5 } }
tokens:
  TKN:
    id: { testnet: 0.0.100 }
    keys: { supply: Minter, freeze: Minter, wipe: Minter, pause: Minter }
contracts:
  Minter:
    id: { testnet: 0.0.200 }
`;
const map = parseMap(MAP).map!;
const lineOf = () => 1;
const OPS_KEY = 'aa'.repeat(32);

const snap = (supply: NormalisedKey, over: Partial<ChainSnapshot> = {}): ChainSnapshot => ({
  network: 'testnet',
  tokens: { TKN: tokenInfo('0.0.100', { supply, freeze: contractKey('0.0.200'), wipe: contractKey('0.0.200'), pause: contractKey('0.0.200') }) },
  contracts: { Minter: contractInfo('0.0.200') },
  holderAccounts: {},
  ...over,
});
const supplyFindings = (s: ChainSnapshot) => compareEntities(map, s, lineOf).filter(f => f.subject === 'tokens.TKN.keys.supply');

describe('a token key held by a contract', () => {
  it('matches a contract-id key for that contract (supply, freeze, wipe, pause)', () => {
    expect(compareEntities(map, snap(contractKey('0.0.200')), lineOf)).toEqual([]);
  });

  it('matches a 1-of-n key that includes the contract', () => {
    expect(supplyFindings(snap(threshold(1, [OPS_KEY], ['0.0.200'])))).toEqual([]);
  });

  it('blocks when the key is a single account key, not the contract', () => {
    const f = supplyFindings(snap(single(OPS_KEY)));
    expect(f.map(x => [x.rule, x.severity])).toEqual([['check/contract-not-in-token-key', 'blocker']]);
    expect(f[0].message).toMatch(/contract "Minter" \(0\.0\.200\) manages token "TKN" supply key/);
    expect(f[0].message).toMatch(/does not include the contract/);
  });

  it('blocks when the key is a different contract', () => {
    const f = supplyFindings(snap(contractKey('0.0.999')));
    expect(f.map(x => x.rule)).toEqual(['check/contract-not-in-token-key']);
  });

  it('blocks when a threshold key leaves the contract out', () => {
    const f = supplyFindings(snap(threshold(1, [OPS_KEY, 'bb'.repeat(32)], [])));
    expect(f.map(x => x.rule)).toEqual(['check/contract-not-in-token-key']);
  });

  it('warns when the contract is in an m-of-n key with m > 1 (it cannot act alone)', () => {
    const f = supplyFindings(snap(threshold(2, [OPS_KEY], ['0.0.200'])));
    expect(f.map(x => [x.rule, x.severity])).toEqual([['check/contract-key-needs-cosigner', 'warning']]);
    expect(f[0].message).toMatch(/1 other signature\b/);
  });

  it('warns (key-missing) when the key is not set on-chain', () => {
    const f = supplyFindings(snap(none()));
    expect(f.map(x => [x.rule, x.severity])).toEqual([['check/key-missing', 'warning']]);
    expect(f[0].message).toMatch(/contract "Minter"/);
  });

  it('warns when the contract has no id on this network', () => {
    const f = supplyFindings(snap(contractKey('0.0.200'), { contracts: {} }));
    expect(f.map(x => [x.rule, x.severity])).toEqual([['check/holder-unresolved', 'warning']]);
    expect(f[0].message).toMatch(/"Minter" has no id on testnet/);
  });

  it('blocks when the contract could not be read', () => {
    const unread = contractInfo('0.0.200', { read: { state: 'error', reason: 'HTTP 500' } });
    const f = supplyFindings(snap(contractKey('0.0.200'), { contracts: { Minter: unread } }));
    expect(f.map(x => [x.rule, x.severity])).toEqual([['check/holder-unreadable', 'blocker']]);
  });

  it('pins the acceptance fingerprint to the contract and the chain key', () => {
    const [f] = supplyFindings(snap(single(OPS_KEY)));
    expect(f.reviewed).toEqual({ declared: 'Minter', contract: 'Minter', contractId: '0.0.200', contractState: 'ok', chainKey: single(OPS_KEY) });
  });
});

describe('contract source verification findings', () => {
  const withVerification = (v: ContractVerification) => snap(contractKey('0.0.200'), { verification: { Minter: v }, verificationService: 'HashScan (Sourcify)' });
  const verificationFindings = (s: ChainSnapshot) => compareEntities(map, s, lineOf).filter(f => f.subject === 'contracts.Minter.verification');

  it('says nothing for a verified contract', () => {
    expect(verificationFindings(withVerification({ state: 'verified', match: 'exact_match' }))).toEqual([]);
  });

  it('reports an unverified contract as info, with its HashScan page', () => {
    const f = verificationFindings(withVerification({ state: 'unverified' }));
    expect(f.map(x => [x.rule, x.severity])).toEqual([['check/contract-unverified', 'info']]);
    expect(f[0].fix).toContain('https://hashscan.io/testnet/contract/0.0.200');
  });

  it('reports an answer it could not get as info, never as verified', () => {
    const f = verificationFindings(withVerification({ state: 'error', reason: 'no answer within 15 s' }));
    expect(f.map(x => [x.rule, x.severity])).toEqual([['check/contract-verification-unreadable', 'info']]);
    expect(f[0].message).toMatch(/no answer within 15 s\. This is not a pass\./);
  });

  it('says nothing when verification was not looked up', () => {
    expect(verificationFindings(snap(contractKey('0.0.200')))).toEqual([]);
  });
});

// --- runCheck with fixture-backed reads ---

function respond(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

const FIXTURES = path.join(__dirname, '..', '..', 'adapters', 'hedera', '__fixtures__');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const EVM = '0x' + '0'.repeat(32) + '00a48785';

describe('runCheck (contract keys and verification)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-check-contract-'));
  fs.writeFileSync(path.join(dir, 'apix.yaml'), MAP.replace('networks: [testnet, mainnet]', 'networks: [testnet]'));
  const mirrorCalls: string[] = [];
  const mirror: FetchLike = async (url: string) => {
    mirrorCalls.push(url);
    if (url.includes('/tokens/0.0.100')) {
      const contractIdKey = { _type: 'ProtobufEncoded', key: '0a0318c801' }; // ContractID 0.0.200 (protobuf Key)
      return respond(200, { token_id: '0.0.100', supply_key: contractIdKey, freeze_key: contractIdKey, wipe_key: contractIdKey, pause_key: contractIdKey });
    }
    if (url.includes('/contracts/0.0.200/state')) return respond(200, { state: [] });
    if (url.includes('/contracts/0.0.200')) return respond(200, { contract_id: '0.0.200', admin_key: null, evm_address: EVM });
    return respond(404, {});
  };
  const adapter = () => new HederaAdapter({ network: 'testnet', sleep: async () => {}, fetchImpl: mirror });

  it('matches a contract-id key read from the mirror node', async () => {
    const outcome = await runCheck(dir, 'testnet', adapter());
    expect(outcome.kind).toBe('checked');
    if (outcome.kind === 'checked') expect(outcome.result.findings).toEqual([]);
  });

  it('does not ask a verification service when the adapter is injected and no verifier is given', async () => {
    mirrorCalls.length = 0;
    await runCheck(dir, 'testnet', adapter());
    expect(mirrorCalls.every(u => !u.includes('sourcify'))).toBe(true);
  });

  it('reports an unverified contract (recorded Sourcify 404) as info and keeps exit-relevant counts at zero', async () => {
    const seen: string[] = [];
    const verifier = new SourcifyVerifier({
      network: 'testnet',
      fetchImpl: async (url: string) => { seen.push(url); return respond(404, fixture('sourcify-unverified.json')); },
    });
    const outcome = await runCheck(dir, 'testnet', adapter(), { verification: verifier });
    expect(seen).toEqual([`https://sourcify.dev/server/v2/contract/296/${EVM}`]);
    if (outcome.kind !== 'checked') throw new Error('expected a checked outcome');
    expect(outcome.result.findings.map(f => [f.rule, f.severity])).toEqual([['check/contract-unverified', 'info']]);
    expect(outcome.result.summary).toEqual({ blocker: 0, warning: 0, info: 1 });
    expect(outcome.result.reads.failed).toBe(0); // a verification answer is not a chain read
  });

  it('says nothing for a verified contract (recorded Sourcify 200)', async () => {
    const verifier = new SourcifyVerifier({ network: 'testnet', fetchImpl: async () => respond(200, fixture('sourcify-verified.json')) });
    const outcome = await runCheck(dir, 'testnet', adapter(), { verification: verifier });
    if (outcome.kind !== 'checked') throw new Error('expected a checked outcome');
    expect(outcome.result.findings).toEqual([]);
  });

  it('skips verification with verification: false, even with a verifier around', async () => {
    const verifier: ContractVerifier = { network: 'testnet', serviceName: 'x', verification: jest.fn() };
    await runCheck(dir, 'testnet', adapter(), { verification: false });
    expect(verifier.verification).not.toHaveBeenCalled();
  });
});
