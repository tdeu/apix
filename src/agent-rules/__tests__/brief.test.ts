// The session-start brief: a short, public-structure-only summary of apix.yaml.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildBrief } from '../brief';

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-brief-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

const REWARD_MAP = `apix: 1
project: shop
networks: [testnet]
holders:
  operator: { kind: service, account: { testnet: 0.0.100 } }
  board: { kind: multisig, threshold: 2, members: [a, b], account: { testnet: 0.0.101 } }
  a: { kind: person, account: { testnet: 0.0.102 } }
  b: { kind: person, account: { testnet: 0.0.103 } }
tokens:
  REWARD:
    id: { testnet: 0.0.200 }
    symbol: REWARD
    type: fungible
    decimals: 6
    supply_type: infinite
    treasury: operator
    keys: { admin: operator, supply: operator, freeze: none }
    caveats:
      - "Supply is fixed; minting beyond intent is impossible by design."
`;

describe('buildBrief', () => {
  it('summarises the run-b map: token, decimals, caveat and the header rule', () => {
    const brief = buildBrief(project({ 'apix.yaml': REWARD_MAP }))!;
    expect(brief).toContain('REWARD');
    expect(brief).toContain('decimals 6');
    expect(brief).toContain('Supply is fixed; minting beyond intent is impossible by design.');
    expect(brief).toMatch(/Read apix.yaml before changing any key, decimals, supply, unit or token id/);
    expect(brief).toMatch(/if a change is intended, update apix.yaml in the same commit/);
    expect(brief).toContain('treasury operator');
    expect(brief).toContain('(none = must not exist)');
    expect(brief).toContain('Holders: operator (service), board (multisig, 2-of-2)');
    expect(brief.length).toBeLessThanOrEqual(2800);
  });

  it('marks a token key held by a contract (APIX-55)', () => {
    const map = REWARD_MAP.replace('supply: operator,', 'supply: Minter,') + 'contracts:\n  Minter: { id: { testnet: 0.0.300 } }\n';
    const brief = buildBrief(project({ 'apix.yaml': map }))!;
    expect(brief).toContain('keys: admin operator, supply Minter (contract), freeze none');
  });

  it('caps a large map at 2800 chars, tokens and caveats before contracts, ending with …more', () => {
    const tokens = Array.from({ length: 20 }, (_, i) =>
      `  TOK${i}:\n    id: { testnet: 0.0.${300 + i} }\n    decimals: ${i % 18}\n    caveats:\n      - "Caveat number ${i}: this behaviour is assumed and was not verified on-chain in this change."\n      - "Second caveat ${i}: only the owner can perform the privileged action here."`,
    ).join('\n');
    const contracts = Array.from({ length: 10 }, (_, i) => `  ZContract${i}:\n    id: { testnet: 0.0.${500 + i} }\n    admin_key: owner`).join('\n');
    const bigMap = `apix: 1\nproject: big\nnetworks: [testnet]\nholders:\n  owner: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n${tokens}\ncontracts:\n${contracts}\n`;
    const brief = buildBrief(project({ 'apix.yaml': bigMap }))!;

    expect(brief.length).toBeLessThanOrEqual(2800);
    expect(brief).toContain('TOK0');
    expect(brief).toContain('Caveats:');
    expect(brief.endsWith('…more in apix.yaml')).toBe(true);
    expect(brief).not.toContain('ZContract'); // truncated before the contracts section
    expect(brief).not.toContain('Holders:');
  });

  it('reports an invalid map and a missing map', () => {
    expect(buildBrief(project({ 'apix.yaml': 'apix: 1\nproject: p\n' }))).toMatch(/apix.yaml is invalid \(\d+ problems?\); run `npx --no-install apix map validate`/);
    expect(buildBrief(project({ 'README.md': '# x\n' }))).toMatch(/no apix.yaml in this project.*apix map schema/s);
  });

  it('shows the last apix check when the artifact exists, and nothing when it does not', () => {
    const withArtifact = project({ 'apix.yaml': REWARD_MAP, 'apix/check.testnet.json': JSON.stringify({ summary: { blocker: 2, warning: 3, info: 0 } }) });
    expect(buildBrief(withArtifact)).toContain('Last apix check on testnet: 2 blockers, 3 warnings (run `npx --no-install apix check --network testnet` to refresh).');
    expect(buildBrief(project({ 'apix.yaml': REWARD_MAP }))).not.toContain('Last apix check');
  });

  it('never leaks a secret from a .env file (it reads only apix.yaml and the check artifact)', () => {
    const SECRET = '302e020100300506032b657004220420' + 'ab'.repeat(16);
    const brief = buildBrief(project({ 'apix.yaml': REWARD_MAP, '.env': `HEDERA_PRIVATE_KEY=${SECRET}\n`, '.env.local': `OPERATOR_KEY=${SECRET}\n` }))!;
    expect(brief).not.toContain(SECRET);
    expect(brief).not.toContain('302e020100');
  });
});
