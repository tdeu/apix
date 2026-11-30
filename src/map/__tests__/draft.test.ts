// src/map/__tests__/draft.test.ts
//
// `apix map draft`: repository discovery, the key table, failed reads, and the
// acceptance case on APIX's own testnet proof (recorded mirror responses).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse } from 'yaml';
import {
  AccountInfo, ChainAdapter, ChainDiscovery, ContractInfo, NONE_KEY, NormalisedKey, TOKEN_KEY_ROLES, TokenInfo, TokenKeyRole,
} from '../../chain/adapter';
import { HederaAdapter } from '../../adapters/hedera';
import { HederaDiscovery } from '../../adapters/hedera/discover';
import { FetchLike, FetchResponse } from '../../adapters/hedera/mirror';
import { collectProject } from '../../scan/files';
import { parseMap } from '../parse';
import { validateMap } from '..';
import { runCheck } from '../../check';
import { draftMap, discoverInRepo, DraftError, DraftReadError } from '../draft';
import { buildDraft } from '../draft/build';
import { nameFromVariable } from '../draft/build';

const FIX = path.join(__dirname, '..', '..', 'adapters', 'hedera', '__fixtures__');
const recorded = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const respond = (status: number, body: unknown): FetchResponse => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-draft-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

// --- recorded testnet proof (token 0.0.10783823, contract 0.0.10783827, operator 0.0.10780747) ---

function proofFetch(overrides: Array<[string, FetchResponse]> = []): FetchLike {
  const routes: Array<[string, FetchResponse]> = [
    ...overrides,
    ['/contracts/0.0.10783827/state', respond(200, recorded('state-empty.json'))],
    ['/contracts/0.0.10783827', respond(200, recorded('contract-by-evm.json'))],
    ['/contracts/0x0000000000000000000000000000000000a48c53', respond(200, recorded('contract-by-evm.json'))],
    ['/tokens/0.0.10783823', respond(200, recorded('token-apixp.json'))],
    ['/accounts?account.publickey=', respond(200, recorded('accounts-by-publickey.json'))],
    ['/accounts/0.0.10780747', respond(200, recorded('account-ecdsa.json'))],
  ];
  return async url => routes.find(([needle]) => url.includes(needle))?.[1] ?? respond(404, {});
}

const proofReaders = (fetchImpl: FetchLike = proofFetch()) => () => {
  const adapter = new HederaAdapter({ network: 'testnet', fetchImpl, sleep: async () => {} });
  return { adapter, discovery: new HederaDiscovery(adapter.client) };
};

const PROOF_ENV = 'HEDERA_NETWORK=testnet\nTOKEN_ID=0.0.10783823\nCONTRACT_ID=0.0.10783827\nOPERATOR_ID=0.0.10780747\n';

// --- repository discovery ---

describe('map draft: finding entities in the repository', () => {
  it('reads env files, source literals and Scaffold-HBAR deployments, and never a key-looking variable', () => {
    const root = project({
      '.env': [
        'HEDERA_NETWORK=testnet',
        'CREDIT_TOKEN_ID=0.0.100',
        'MARKET_CONTRACT_ID=0.0.200',
        'OPERATOR_ID=0.0.300',
        'MAINNET_TREASURY_ACCOUNT=0.0.400',
        'NEWS_TOPIC_ID=0.0.500',
        'SOMETHING_ELSE=0.0.600',
        'OPERATOR_KEY=0.0.999',
        'HEDERA_PRIVATE_KEY=302e020100300506032b657004220420aa',
      ].join('\n'),
      'src/config.ts': 'export const rewardTokenId = "0.0.700";\n// const oldTokenId = "0.0.701";\nconst label = "0.0.702";\n',
      'src/config.test.ts': 'const tokenId = "0.0.703";\n',
      'packages/nextjs/contracts/deployedContracts.ts': `const deployedContracts = {
  296: {
    CarbonCredits: {
      address: "0xAbCdEf0000000000000000000000000000001234",
      abi: [{ type: "function", inputs: [{ name: "to" }] }],
    },
  },
  31337: { Local: { address: "0x0000000000000000000000000000000000000001", abi: [] } },
} as const;
`,
    });
    const found = discoverInRepo(collectProject(root).files);
    const summary = found.map(e => `${e.kind} ${e.id ?? e.evmAddress} ${e.network}${e.networkAssumed ? ' (assumed)' : ''}${e.serviceLike ? ' service' : ''}`).sort();
    expect(summary).toEqual([
      'account 0.0.300 testnet service',
      'account 0.0.400 mainnet',
      'contract 0.0.200 testnet',
      'contract 0xabcdef0000000000000000000000000000001234 testnet',
      'token 0.0.100 testnet',
      'token 0.0.700 testnet (assumed)',
      'topic 0.0.500 testnet',
      'unclassified 0.0.600 testnet',
    ]);
    // OPERATOR_KEY and HEDERA_PRIVATE_KEY are never read, the comment and the test file are ignored
    expect(JSON.stringify(found)).not.toContain('0.0.999');
    expect(JSON.stringify(found)).not.toContain('302e02');
    expect(JSON.stringify(found)).not.toContain('0.0.701');
    expect(JSON.stringify(found)).not.toContain('0.0.703');
    const scaffold = found.find(e => e.evmAddress)!;
    expect(scaffold.contractName).toBe('CarbonCredits');
    expect(scaffold.foundAt[0]).toMatchObject({ file: 'packages/nextjs/contracts/deployedContracts.ts', line: 3 });
  });

  it.each([
    ['CREDIT_TOKEN_ID', 'CREDIT'],
    ['NEXT_PUBLIC_REWARD_TOKEN_ID', 'REWARD'],
    ['TESTNET_CREDIT_TOKEN_ID', 'CREDIT'],
    ['TOKEN_ID', ''],
    ['tokenId', ''],
    ['MARKET_CONTRACT_ID', 'MARKET'],
  ])('names %s as "%s"', (variable, name) => {
    expect(nameFromVariable(variable)).toBe(name);
  });
});

// --- the key table, with in-memory readers ---

const PK = { a: 'aa'.repeat(32), b: 'bb'.repeat(32), c: 'cc'.repeat(32), orphan: 'dd'.repeat(32), shared: 'ee'.repeat(32) };
const ACCOUNTS: Record<string, string[]> = { [PK.a]: ['0.0.11'], [PK.b]: ['0.0.12'], [PK.c]: ['0.0.13'], [PK.orphan]: [], [PK.shared]: ['0.0.14', '0.0.15'] };
const single = (pk: string): NormalisedKey => ({ kind: 'single', publicKeys: [pk], contractIds: [] });
const threshold = (m: number, pks: string[], contractIds: string[] = []): NormalisedKey => ({ kind: 'threshold', threshold: m, publicKeys: pks, contractIds });

function keysWith(partial: Partial<Record<TokenKeyRole, NormalisedKey>>): Record<TokenKeyRole, NormalisedKey> {
  const keys = {} as Record<TokenKeyRole, NormalisedKey>;
  for (const role of TOKEN_KEY_ROLES) keys[role] = partial[role] ?? { ...NONE_KEY };
  return keys;
}

function memoryReaders(chain: { tokens?: Record<string, TokenInfo>; contracts?: Record<string, ContractInfo>; evmAccounts?: Record<string, string> }) {
  const adapter: ChainAdapter = {
    network: 'testnet',
    getAccount: async (id): Promise<AccountInfo> => ({ accountId: id, read: { state: 'ok' }, key: { ...NONE_KEY } }),
    getToken: async id => chain.tokens?.[id] ?? { tokenId: id, read: { state: 'not-found' }, keys: keysWith({}) },
    getContract: async id => chain.contracts?.[id] ?? { contractId: id, read: { state: 'not-found' }, adminKey: { ...NONE_KEY }, proxy: { kind: 'none', read: { state: 'not-found' } } },
  };
  const discovery: ChainDiscovery = {
    network: 'testnet',
    resolveContract: async id => ({ read: { state: 'ok' }, id }),
    accountsForPublicKey: async pk => ({ read: { state: 'ok' }, accountIds: ACCOUNTS[pk] ?? [], more: false }),
    accountForEvmAddress: async addr => (chain.evmAccounts?.[addr] ? { read: { state: 'ok' }, id: chain.evmAccounts[addr] } : { read: { state: 'not-found' } }),
  };
  return { testnet: { adapter, discovery } };
}

const token = (id: string, keys: Partial<Record<TokenKeyRole, NormalisedKey>>): TokenInfo =>
  ({ tokenId: id, read: { state: 'ok' }, keys: keysWith(keys), properties: { symbol: 'TKN', type: 'fungible', decimals: 6, supplyType: 'infinite', maxSupply: '0', treasuryAccountId: '0.0.11' } });
const contract = (id: string, adminKey: NormalisedKey, proxy: ContractInfo['proxy'] = { kind: 'none', read: { state: 'ok' } }): ContractInfo =>
  ({ contractId: id, read: { state: 'ok' }, adminKey, proxy });

const entity = (kind: 'token' | 'contract', id: string, name: string) =>
  ({ kind, id, network: 'testnet' as const, networkAssumed: false, serviceLike: false, foundAt: [{ file: '.env', line: 1, name }] });

describe('map draft: on-chain key → map entry', () => {
  it('maps none, single (one account), single (none / several), threshold (matched / unmatched) and contract keys', async () => {
    const draft = await buildDraft([entity('token', '0.0.100', 'TKN_TOKEN_ID')], memoryReaders({
      tokens: {
        '0.0.100': token('0.0.100', {
          admin: threshold(2, [PK.a, PK.b, PK.c]),
          supply: single(PK.a),
          kyc: single(PK.orphan),
          freeze: single(PK.shared),
          wipe: threshold(2, [PK.a, PK.orphan]),
          pause: { kind: 'contract', publicKeys: [], contractIds: ['0.0.777'] },
        }),
      },
    }));
    const keys = draft.tokens[0].keys;
    expect(keys.admin!.value).toBe('multisig-2-of-3');
    expect(draft.holders.find(h => h.name === 'multisig-2-of-3')).toMatchObject({ kind: 'multisig', threshold: 2, members: ['account-0-0-11', 'account-0-0-12', 'account-0-0-13'] });
    expect(keys.supply!.value).toBe('account-0-0-11');
    expect(keys.kyc!.value).toBeUndefined();
    expect(keys.kyc!.notes).toEqual(['review: key dddddd… not matched to one account (no account has it)']);
    expect(keys.freeze!.notes).toEqual(['review: key eeeeee… not matched to one account (2 accounts have it)']);
    expect(keys.wipe!.value).toBeUndefined();
    expect(keys.wipe!.notes).toEqual(['review: 2-of-2 key, unmatched leaves: dddddd…']);
    expect(keys.pause!.notes).toEqual(['review: held by contract 0.0.777']);
    expect(keys.fee_schedule!.value).toBe('none');
    expect(draft.omitted.map(o => o.field).sort()).toEqual(['keys.freeze', 'keys.kyc', 'keys.pause', 'keys.wipe']);
  });

  it('maps a self-governed contract to admin_key none, and a proxy whose admin is an account to upgrade.by', async () => {
    const draft = await buildDraft([entity('contract', '0.0.200', 'VAULT_CONTRACT_ID'), entity('contract', '0.0.201', 'MARKET_CONTRACT_ID')], memoryReaders({
      contracts: {
        '0.0.200': contract('0.0.200', { kind: 'self', publicKeys: [], contractIds: ['0.0.200'] }),
        '0.0.201': contract('0.0.201', single(PK.b), { kind: 'eip1967', implementation: '0x' + '1'.repeat(40), admin: '0x' + 'a'.repeat(40), read: { state: 'ok' } }),
      },
      evmAccounts: { ['0x' + 'a'.repeat(40)]: '0.0.11' },
    }));
    const vault = draft.contracts.find(c => c.name === 'VAULT')!;
    expect(vault.admin_key).toEqual({ value: 'none', notes: ['controlled by the contract itself'] });
    expect(vault.upgrade.value).toBe('none');
    const market = draft.contracts.find(c => c.name === 'MARKET')!;
    expect(market.admin_key.value).toBe('account-0-0-12');
    expect(market.upgrade).toEqual({ value: { by: 'account-0-0-11' }, notes: ['review: add timelock if the upgrade has one'] });
  });

  it('keeps a contract out of the draft when its admin or proxy admin cannot be established (a missing field would read as "none")', async () => {
    const draft = await buildDraft([entity('contract', '0.0.300', 'A_CONTRACT_ID'), entity('contract', '0.0.301', 'B_CONTRACT_ID')], memoryReaders({
      contracts: {
        '0.0.300': contract('0.0.300', { kind: 'contract', publicKeys: [], contractIds: ['0.0.9'] }),
        '0.0.301': contract('0.0.301', { ...NONE_KEY }, { kind: 'eip1967', implementation: '0x' + '1'.repeat(40), admin: '0x' + 'b'.repeat(40), read: { state: 'ok' } }),
      },
    }));
    expect(draft.contracts).toEqual([]);
    expect(draft.excluded.map(x => x.reason)).toEqual([
      'admin key: held by contract 0.0.9. Add it to the map by hand once you know who holds it.',
      `upgrade: proxy admin 0x${'b'.repeat(40)} is not an account (a contract, such as a ProxyAdmin?). Add it to the map by hand once you know who holds it.`,
    ]);
    expect(draft.holders).toEqual([]);
  });

  it('names a service account from an OPERATOR or ACCOUNT_ID variable, a person otherwise', async () => {
    const operator = { kind: 'account' as const, id: '0.0.11', network: 'testnet' as const, networkAssumed: false, serviceLike: true, foundAt: [{ file: '.env', line: 2, name: 'OPERATOR_ID' }] };
    const draft = await buildDraft([entity('token', '0.0.100', 'TKN_TOKEN_ID'), operator], memoryReaders({
      tokens: { '0.0.100': token('0.0.100', { admin: single(PK.a), supply: single(PK.b) }) },
    }));
    expect(draft.holders.map(h => [h.name, h.kind])).toEqual([['account-0-0-11', 'service'], ['account-0-0-12', 'person']]);
  });
});

// --- failed reads ---

describe('map draft: a failed read stops the draft', () => {
  it.each([
    ['the token', '/tokens/0.0.10783823', /Could not read token 0\.0\.10783823 \(testnet\)/],
    ['the contract', '/contracts/0.0.10783827', /Could not read contract CONTRACT_ID 0\.0\.10783827 \(testnet\)/],
    ['the key lookup', '/accounts?account.publickey=', /Could not read the accounts holding token APIXP's \w+ key \(testnet\)/],
  ])('names the entity when %s cannot be read, and writes nothing', async (_what, route, message) => {
    const root = project({ '.env': PROOF_ENV });
    const fetchImpl = proofFetch([[route, respond(503, {})]]);
    const run = draftMap(root, { readersFor: proofReaders(fetchImpl) });
    await expect(run).rejects.toBeInstanceOf(DraftReadError);
    await expect(draftMap(root, { readersFor: proofReaders(fetchImpl) })).rejects.toThrow(message);
    expect(fs.existsSync(path.join(root, 'apix.draft.yaml'))).toBe(false);
  });

  it('reports ids that are not on the chain, without stopping', async () => {
    const root = project({ '.env': `${PROOF_ENV}OLD_TOKEN_ID=0.0.42\n` });
    const { report } = await draftMap(root, { readersFor: proofReaders() });
    expect(report.notFound).toEqual([{ entity: 'token 0.0.42 (OLD_TOKEN_ID)', network: 'testnet' }]);
  });
});

// --- writing ---

describe('map draft: writing the file', () => {
  it('never replaces apix.yaml, and refuses to overwrite a draft without --force', async () => {
    const root = project({ '.env': PROOF_ENV, 'apix.draft.yaml': 'old' });
    await expect(draftMap(root, { readersFor: proofReaders(), out: 'apix.yaml' })).rejects.toThrow(/cannot be apix\.yaml/);
    await expect(draftMap(root, { readersFor: proofReaders() })).rejects.toThrow(/already exists/);
    await draftMap(root, { readersFor: proofReaders(), force: true });
    expect(fs.readFileSync(path.join(root, 'apix.draft.yaml'), 'utf8')).toContain('apix: 1');
  });

  it('stops with a clear message when the repository names no token or contract', async () => {
    const root = project({ '.env': 'OPERATOR_ID=0.0.5\n' });
    await expect(draftMap(root, { readersFor: proofReaders() })).rejects.toBeInstanceOf(DraftError);
  });
});

// --- acceptance: APIX's own testnet proof ---

describe('map draft: acceptance on the testnet proof', () => {
  it('drafts docs/examples/proof-app.apix.yaml (except names, comments and the recipient), and check finds nothing', async () => {
    const root = project({ '.env': PROOF_ENV, 'package.json': '{"name":"apix-testnet-proof"}' });
    const { report, yaml } = await draftMap(root, { readersFor: proofReaders() });

    // The draft parses and validates
    expect(parseMap(yaml).errors).toEqual([]);
    expect(report.written).toBe(path.join(root, 'apix.draft.yaml'));

    // Same content as the hand-written proof map, holder renamed, recipient and alerts aside
    const draft = parse(yaml);
    const example = parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'docs', 'examples', 'proof-app.apix.yaml'), 'utf8'));
    const rename = (v: unknown): unknown => JSON.parse(JSON.stringify(v).replace(/"operator"/g, '"account-0-0-10780747"'));
    expect(draft.project).toBe(example.project);
    expect(draft.networks).toEqual(example.networks);
    expect(draft.holders).toEqual({ 'account-0-0-10780747': rename(example.holders.operator) });
    expect(draft.tokens).toEqual(rename(example.tokens));
    expect(draft.contracts).toEqual({ CONTRACT_ID: example.contracts.StringStore });

    // Review comments are there
    expect(yaml).toContain('# review: rename');
    expect(yaml).toContain('# controlled by the contract itself');
    expect(yaml).toContain('# found in .env:2 (TOKEN_ID)');

    // Renamed to apix.yaml, it validates and check reports no blocker or warning
    fs.renameSync(path.join(root, 'apix.draft.yaml'), path.join(root, 'apix.yaml'));
    expect(validateMap(root).valid).toBe(true);
    const outcome = await runCheck(root, 'testnet', proofReaders()().adapter);
    expect(outcome.kind).toBe('checked');
    if (outcome.kind !== 'checked') return;
    expect(outcome.result.summary.blocker).toBe(0);
    expect(outcome.result.summary.warning).toBe(0);
  });

  it('resolves a Scaffold-HBAR contract by its EVM address', async () => {
    const root = project({
      'packages/nextjs/contracts/deployedContracts.ts': 'export default { 296: { StringStore: { address: "0x0000000000000000000000000000000000a48c53", abi: [] } } } as const;\n',
    });
    const { report, yaml } = await draftMap(root, { readersFor: proofReaders(), dryRun: true });
    expect(report.contracts).toEqual([{ name: 'StringStore', id: { testnet: '0.0.10783827' } }]);
    expect(report.written).toBeNull();
    expect(parse(yaml).contracts.StringStore).toEqual({ id: { testnet: '0.0.10783827' }, admin_key: 'none', upgrade: 'none' });
  });
});
