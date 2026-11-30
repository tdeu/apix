// src/adapters/hedera/__tests__/discover.test.ts
//
// HederaDiscovery on recorded testnet responses (28 Nov 2026), no network.

import * as fs from 'fs';
import * as path from 'path';
import { HederaDiscovery } from '../discover';
import { FetchLike, FetchResponse } from '../mirror';

const FIX = path.join(__dirname, '..', '__fixtures__');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const respond = (status: number, body: unknown): FetchResponse => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

function discovery(handler: (url: string) => FetchResponse) {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async url => { urls.push(url); return handler(url); };
  return { d: new HederaDiscovery({ network: 'testnet', fetchImpl, sleep: async () => {} }), urls };
}

// The proof account's PUBLIC key, read from the recorded response rather than
// written here (gitleaks' generic rule would read a 66-hex literal as an API key)
const PROOF_KEY: string = fixture('accounts-by-publickey.json').accounts[0].key.key;
const PROOF_ACCOUNT_EVM = '0xa5e52a7b5c0f0bcd4e03ac71ce1da022a89e98b5';
const PROOF_CONTRACT_EVM = '0x0000000000000000000000000000000000a48c53';

describe('HederaDiscovery', () => {
  it('resolves a contract EVM address to its id (GET /contracts/{0x…})', async () => {
    const { d, urls } = discovery(() => respond(200, fixture('contract-by-evm.json')));
    expect(await d.resolveContract(PROOF_CONTRACT_EVM)).toEqual({ read: { state: 'ok' }, id: '0.0.10783827' });
    expect(urls[0]).toMatch(/\/contracts\/0x0000000000000000000000000000000000a48c53$/);
  });

  it('finds the one account holding a public key (GET /accounts?account.publickey=…)', async () => {
    const { d, urls } = discovery(() => respond(200, fixture('accounts-by-publickey.json')));
    expect(await d.accountsForPublicKey(PROOF_KEY)).toEqual({ read: { state: 'ok' }, accountIds: ['0.0.10780747'], more: false });
    expect(urls[0]).toContain(`/accounts?account.publickey=${PROOF_KEY}`);
  });

  it('reports "more" when the mirror has another page, and leaves deleted accounts out', async () => {
    const { d } = discovery(() => respond(200, {
      accounts: [{ account: '0.0.1' }, { account: '0.0.2', deleted: true }],
      links: { next: '/api/v1/accounts?account.publickey=x&limit=25&account.id=gt:0.0.2' },
    }));
    expect(await d.accountsForPublicKey(PROOF_KEY)).toEqual({ read: { state: 'ok' }, accountIds: ['0.0.1'], more: true });
  });

  it('treats an empty account list as "no account", not an error', async () => {
    const { d } = discovery(() => respond(200, { accounts: [], links: { next: null } }));
    expect(await d.accountsForPublicKey(PROOF_KEY)).toEqual({ read: { state: 'ok' }, accountIds: [], more: false });
  });

  it('resolves an account EVM address to its id (GET /accounts/{0x…})', async () => {
    const { d } = discovery(() => respond(200, fixture('account-by-evm.json')));
    expect(await d.accountForEvmAddress(PROOF_ACCOUNT_EVM)).toEqual({ read: { state: 'ok' }, id: '0.0.10780747' });
  });

  it('reports not found and failed reads with their status', async () => {
    expect((await discovery(() => respond(404, {})).d.accountForEvmAddress(PROOF_ACCOUNT_EVM)).read.state).toBe('not-found');
    const failed = await discovery(() => respond(503, {})).d.resolveContract(PROOF_CONTRACT_EVM);
    expect(failed.read.state).toBe('error');
    expect(failed.id).toBeUndefined();
  });

  it('refuses inputs that are not ids, addresses or public keys, without a request', async () => {
    const { d, urls } = discovery(() => respond(200, {}));
    expect((await d.resolveContract('../accounts')).read.state).toBe('error');
    expect((await d.accountForEvmAddress('0.0.5')).read.state).toBe('error');
    expect((await d.accountsForPublicKey('not-hex')).read.state).toBe('error');
    expect(urls).toEqual([]);
  });
});
