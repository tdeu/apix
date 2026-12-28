// APIX-55: the HashScan / Sourcify source-verification client. Recorded
// responses only; no network.

import * as fs from 'fs';
import * as path from 'path';
import { ContractInfo, NONE_KEY } from '../../../chain/adapter';
import { SourcifyVerifier, sourcifyBaseUrl } from '../verification';
import { FetchLike, FetchResponse } from '../mirror';

const FIXTURES = path.join(__dirname, '..', '__fixtures__');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));

const VERIFIED_EVM = '0xe5f95949103E28EBce70ff1E84762ac55373825f';
const UNVERIFIED_EVM = '0x0000000000000000000000000000000000a48785';

const contract = (evmAddress?: string): ContractInfo => ({
  contractId: '0.0.10782597', read: { state: 'ok' }, adminKey: { ...NONE_KEY }, proxy: { kind: 'none', read: { state: 'ok' } }, evmAddress,
});

function respond(status: number, body: unknown, badJson = false): FetchResponse {
  return {
    ok: status >= 200 && status < 300, status,
    json: async () => { if (badJson) throw new SyntaxError('Unexpected token <'); return body; },
    text: async () => JSON.stringify(body),
  };
}
const fetchOnce = (status: number, body: unknown, seen?: string[], badJson = false): FetchLike =>
  async (url: string) => { seen?.push(url); return respond(status, body, badJson); };

describe('SourcifyVerifier', () => {
  it('reads a recorded 200 with a match as verified, on the right chain id and lowercase address', async () => {
    const seen: string[] = [];
    const v = new SourcifyVerifier({ network: 'testnet', env: {}, fetchImpl: fetchOnce(200, fixture('sourcify-verified.json'), seen) });
    expect(await v.verification(contract(VERIFIED_EVM))).toEqual({ state: 'verified', match: 'exact_match' });
    expect(seen).toEqual([`https://sourcify.dev/server/v2/contract/296/${VERIFIED_EVM.toLowerCase()}`]);
  });

  it('uses chain id 295 on mainnet', async () => {
    const seen: string[] = [];
    const v = new SourcifyVerifier({ network: 'mainnet', env: {}, fetchImpl: fetchOnce(404, fixture('sourcify-unverified.json'), seen) });
    await v.verification(contract(UNVERIFIED_EVM));
    expect(seen[0]).toContain('/v2/contract/295/');
  });

  it('reads a recorded 404 with "match": null as unverified', async () => {
    const v = new SourcifyVerifier({ network: 'testnet', env: {}, fetchImpl: fetchOnce(404, fixture('sourcify-unverified.json')) });
    expect(await v.verification(contract(UNVERIFIED_EVM))).toEqual({ state: 'unverified' });
  });

  it.each([
    ['a 404 without "match": null (e.g. a wrong path)', 404, { error: 'Not found' }, false, /unexpected answer \(HTTP 404\)/],
    ['a 500', 500, { error: 'boom' }, false, /unexpected answer \(HTTP 500\)/],
    ['a 429', 429, { error: 'slow down' }, false, /unexpected answer \(HTTP 429\)/],
    ['a body that is not JSON', 200, null, true, /HTTP 200 with a body that is not JSON/],
  ])('reports %s as an error, never as verified or unverified', async (_name, status, body, badJson, reason) => {
    const v = new SourcifyVerifier({ network: 'testnet', env: {}, fetchImpl: fetchOnce(status as number, body, undefined, badJson as boolean) });
    const result = await v.verification(contract(UNVERIFIED_EVM));
    expect(result.state).toBe('error');
    expect(result.reason).toMatch(reason as RegExp);
  });

  it('reports a failed request as an error with its message', async () => {
    const v = new SourcifyVerifier({ network: 'testnet', env: {}, fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
    expect(await v.verification(contract(UNVERIFIED_EVM))).toEqual({ state: 'error', reason: 'request failed (getaddrinfo ENOTFOUND)' });
  });

  it('times out with a clear reason', async () => {
    const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const v = new SourcifyVerifier({ network: 'testnet', env: {}, fetchImpl: hang, timeoutMs: 10 });
    expect(await v.verification(contract(UNVERIFIED_EVM))).toEqual({ state: 'error', reason: 'no answer within 0.01 s' });
  });

  it('does not call the service without an EVM address', async () => {
    const fetchImpl = jest.fn();
    const v = new SourcifyVerifier({ network: 'testnet', env: {}, fetchImpl });
    expect(await v.verification(contract(undefined))).toEqual({ state: 'error', reason: 'the mirror node gave no EVM address for 0.0.10782597' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('honours APIX_SOURCIFY_URL', () => {
    expect(sourcifyBaseUrl({})).toBe('https://sourcify.dev/server');
    expect(sourcifyBaseUrl({ APIX_SOURCIFY_URL: 'http://localhost:5555/' })).toBe('http://localhost:5555');
  });
});
