// src/mcp/__tests__/server.test.ts
//
// The MCP server, driven by a real MCP client over the SDK's in-memory
// transport. The demo app (scripts/scan-demo.ts) supplies planted problems;
// apix_check reads recorded mirror responses, never the network.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApixMcpServer, resolveInRoot, OutsideRootError } from '../server';
import { HederaAdapter } from '../../adapters/hedera';
import { FetchLike, FetchResponse } from '../../adapters/hedera/mirror';
import { runCheck, checkJson } from '../../check';
import { runVerify, verifyJson } from '../../verify';
import { buildBrief } from '../../agent-rules/brief';
import { jsonSchema } from '../../map';
import { DER_PRIVATE_PREFIXES } from '../../scan/rules/secrets';

const REPO = path.resolve(__dirname, '../../..');
const TS_NODE = [require.resolve('ts-node/dist/bin.js'), '--transpile-only'];

// --- fixtures ---

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-mcp-'));
const root = path.join(sandbox, 'demo');
const outside = path.join(sandbox, 'outside');

function respond(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
function fakeFetch(routes: Array<[string, unknown]>): FetchLike {
  return async (url: string) => {
    for (const [needle, body] of routes) if (url.includes(needle)) return respond(200, body);
    return respond(404, {});
  };
}
// Recorded public mirror responses (APIX's own testnet proof token and account)
const FIX = path.join(REPO, 'src', 'adapters', 'hedera', '__fixtures__');
const recorded = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const fixtureAdapter = () => new HederaAdapter({
  network: 'testnet',
  sleep: async () => {},
  fetchImpl: fakeFetch([
    ['/accounts/0.0.10780747', recorded('account-ecdsa.json')],
    ['/tokens/0.0.10783823', recorded('token-apixp.json')],
  ]),
});

/** Run the real CLI and parse its --json output (exit 1 = blockers, still JSON) */
function cliJson(args: string[]): unknown {
  try {
    return JSON.parse(execFileSync(process.execPath, [...TS_NODE, 'src/cli/index.ts', ...args], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string' && stdout.trim()) return JSON.parse(stdout);
    throw error;
  }
}

let client: Client;
let plantedKeys: string[] = [];

beforeAll(async () => {
  execFileSync(process.execPath, [...TS_NODE, 'scripts/scan-demo.ts', root], { cwd: REPO, stdio: 'ignore' });

  // A second map inside the root, matched by the recorded mirror responses
  fs.mkdirSync(path.join(root, 'chain'));
  fs.writeFileSync(path.join(root, 'chain', 'apix.yaml'), `
apix: 1
project: t
networks: [testnet]
holders:
  svc: { kind: service, account: { testnet: 0.0.10780747 } }
tokens:
  APIXP:
    id: { testnet: 0.0.10783823 }
    keys: { admin: svc, supply: none }
`);
  // A directory with no map, so apix_verify there skips the chain step (no network to read)
  fs.mkdirSync(path.join(root, 'blank'));

  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'apix.yaml'), 'apix: 1\n');
  fs.symlinkSync(outside, path.join(root, 'escape'));

  // Every fake key the demo planted, in files and in git history
  const keyPattern = new RegExp(`${DER_PRIVATE_PREFIXES.ED25519}[0-9a-f]{64}`, 'g');
  const history = execFileSync('git', ['log', '-p', '--all'], { cwd: root, encoding: 'utf8' });
  const files = ['.env', '.env.local'].map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  plantedKeys = [...new Set([...(history + files).matchAll(keyPattern)].map(m => m[0]))];

  const server = createApixMcpServer({ root, version: 'test', adapterFor: fixtureAdapter });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
}, 120000);

afterAll(async () => {
  await client?.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

type Call = { content: Array<{ type: string; text: string }>; isError?: boolean };
const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Call;
const verdictOf = (r: Call) => r.content[0].text;
const jsonOf = (r: Call) => JSON.parse(r.content[1].text);

// --- tools ---

describe('APIX MCP server', () => {
  it('lists the seven read-only tools, each telling the agent when to call it', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(['apix_brief', 'apix_check', 'apix_map', 'apix_map_schema', 'apix_map_validate', 'apix_scan', 'apix_verify']);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.description).toMatch(/Call /);
    }
  });

  it('apix_scan returns the 4 planted blockers, verdict first, and the same JSON as `apix scan --json`', async () => {
    const result = await call('apix_scan');
    expect(result.isError).toBeFalsy();
    expect(verdictOf(result)).toMatch(/^apix scan: 4 blockers, 4 warnings: BLOCKER /);
    expect(verdictOf(result)).toContain('Blockers must be fixed before mainnet.');
    expect(jsonOf(result)).toEqual(cliJson(['scan', '-d', fs.realpathSync(root), '--json']));
  }, 60000);

  it('apix_map_validate returns the same JSON as `apix map validate --json`', async () => {
    const result = await call('apix_map_validate');
    expect(verdictOf(result)).toMatch(/^apix map validate: 1 blocker, \d+ warnings?: /);
    expect(jsonOf(result)).toEqual(cliJson(['map', 'validate', '-d', fs.realpathSync(root), '--json']));
  }, 60000);

  it('apix_map_schema returns the apix.yaml JSON Schema', async () => {
    expect(jsonOf(await call('apix_map_schema'))).toEqual(jsonSchema());
  });

  it('apix_map returns who may do what, and says so when there is no map', async () => {
    const result = await call('apix_map');
    expect(verdictOf(result)).toMatch(/^apix map: 5 holders, 1 token, 1 contract declared in apix\.yaml\.$/);
    expect(jsonOf(result).content.tokens.CREDIT).toBeDefined();

    fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
    const none = await call('apix_map', { directory: 'empty' });
    expect(verdictOf(none)).toContain('no map');
    expect(jsonOf(none)).toEqual({ found: false, map: 'apix.yaml' });
  });

  it('apix_check reads the injected mirror fixtures and returns the same JSON as runCheck', async () => {
    const result = await call('apix_check', { directory: 'chain', network: 'testnet' });
    const expected = checkJson(await runCheck(fs.realpathSync(path.join(root, 'chain')), 'testnet', fixtureAdapter()));
    expect(jsonOf(result)).toEqual(JSON.parse(JSON.stringify(expected)));
    // The recorded token has a supply key where the map says "none": a real disagreement
    expect(verdictOf(result)).toMatch(/^apix check \(testnet\): 1 blocker/);
  });

  it('apix_check reports a failed mirror read, never a pass', async () => {
    const server = createApixMcpServer({
      root, version: 'test',
      adapterFor: () => new HederaAdapter({ network: 'testnet', sleep: async () => {}, fetchImpl: async () => respond(503, {}) }),
    });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const down = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(s), down.connect(c)]);
    const result = (await down.callTool({ name: 'apix_check', arguments: { directory: 'chain', network: 'testnet' } })) as Call;
    expect(jsonOf(result).reads.failed).toBeGreaterThan(0);
    expect(jsonOf(result).summary.blocker).toBeGreaterThan(0);
    await down.close();
  });

  it('apix_verify gives one verdict and the same JSON as runVerify (scan + map + chain)', async () => {
    const result = await call('apix_verify', { directory: 'chain', network: 'testnet' });
    expect(result.isError).toBeFalsy();
    // The chain fixture has a supply key where the map says "none": a real blocker
    expect(verdictOf(result)).toMatch(/^apix verify \(testnet\): Not verified: \d+ blockers? \(\d+ code, \d+ map, \d+ chain\)/);
    const expected = verifyJson(await runVerify(fs.realpathSync(path.join(root, 'chain')), { network: 'testnet', adapter: fixtureAdapter() }));
    expect(jsonOf(result)).toEqual(JSON.parse(JSON.stringify(expected)));
  }, 60000);

  it('apix_verify without a network skips the chain step rather than failing it', async () => {
    const result = await call('apix_verify', { directory: 'blank' });
    expect(result.isError).toBeFalsy();
    expect(jsonOf(result).steps.check).toHaveProperty('skipped');
    expect(jsonOf(result).network).toBeNull();
  }, 60000);

  it('apix_brief returns the recorded decisions, same JSON as `apix brief --json`', async () => {
    const result = await call('apix_brief', { directory: 'chain' });
    expect(result.isError).toBeFalsy();
    const brief = buildBrief(fs.realpathSync(path.join(root, 'chain')));
    expect(jsonOf(result)).toEqual({ brief: brief ?? '' });
    // The brief names the token the map declares
    expect(verdictOf(result)).toContain('APIXP');
  });

  it('refuses a network other than testnet or mainnet', async () => {
    const result = await call('apix_check', { network: 'previewnet' });
    expect(result.isError).toBe(true);
  });
});

// --- safety ---

describe('root boundary', () => {
  it.each([
    ['../', /outside the project root/],
    ['..', /outside the project root/],
    ['chain/../../outside', /outside the project root/],
    ['escape', /outside the project root/], // a symlink pointing out
  ])('refuses %s', async (directory, message) => {
    for (const tool of ['apix_scan', 'apix_map_validate', 'apix_map', 'apix_verify', 'apix_brief']) {
      const result = await call(tool, { directory });
      expect(result.isError).toBe(true);
      expect(verdictOf(result)).toMatch(message);
    }
  });

  it('refuses an absolute path, even one inside the root', async () => {
    for (const directory of [outside, root]) {
      const result = await call('apix_scan', { directory });
      expect(result.isError).toBe(true);
      expect(verdictOf(result)).toMatch(/absolute path/);
    }
  });

  it('resolveInRoot accepts the root and its subfolders', () => {
    expect(resolveInRoot(root)).toBe(fs.realpathSync(root));
    expect(resolveInRoot(root, 'chain')).toBe(fs.realpathSync(path.join(root, 'chain')));
    expect(() => resolveInRoot(root, '../outside')).toThrow(OutsideRootError);
  });
});

describe('secrets', () => {
  it('the demo really planted keys', () => {
    expect(plantedKeys.length).toBeGreaterThanOrEqual(3);
  });

  it('no tool result ever contains a planted key in full', async () => {
    const outputs = [
      await call('apix_scan'),
      await call('apix_map_validate'),
      await call('apix_map'),
      await call('apix_check', { directory: 'chain', network: 'testnet' }),
      await call('apix_verify', { directory: 'chain', network: 'testnet' }),
      await call('apix_brief'),
    ].map(r => r.content.map(c => c.text).join('\n'));
    for (const text of outputs) {
      for (const key of plantedKeys) expect(text).not.toContain(key);
      // and nothing that long, from any key, slips through either
      expect(text).not.toMatch(/[0-9a-f]{64}/);
    }
  });

  it('masks a configured secret that appears in an error message', async () => {
    const previous = process.env.HEDERA_PRIVATE_KEY;
    process.env.HEDERA_PRIVATE_KEY = 'supersecretvalue1234567890';
    try {
      const result = await call('apix_scan', { directory: 'supersecretvalue1234567890' });
      expect(result.isError).toBe(true);
      expect(verdictOf(result)).not.toContain('supersecretvalue1234567890');
      expect(verdictOf(result)).toContain('supers…');
    } finally {
      if (previous === undefined) delete process.env.HEDERA_PRIVATE_KEY;
      else process.env.HEDERA_PRIVATE_KEY = previous;
    }
  });
});
