// `apix scan`: every rule fires on a planted problem and stays quiet on the fix

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runScan } from '..';
import { toSarif } from '../sarif';
import { DER_PRIVATE_PREFIXES } from '../rules/secrets';

// Fake keys are assembled at runtime so no key-shaped string sits in this file
const FAKE_ED25519 = DER_PRIVATE_PREFIXES.ED25519 + 'ab'.repeat(32);
const FAKE_ECDSA = DER_PRIVATE_PREFIXES.ECDSA + 'ef'.repeat(32);
const FAKE_RAW = '0x' + 'cd'.repeat(32);

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-scan-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=test@apix.dev', '-c', 'user.name=apix-test', ...args], { cwd: root, stdio: 'ignore' });
}

const rules = (root: string, options = {}) => runScan(root, options).findings.map(f => f.rule);

describe('apix scan: secrets', () => {
  it('finds a DER private key written in server code, and masks it', () => {
    const root = project({ 'src/lib/hedera.ts': `const key = "${FAKE_ED25519}";\n` });
    const result = runScan(root);
    const finding = result.findings.find(f => f.rule === 'secrets/private-key-in-source');
    expect(finding).toMatchObject({ severity: 'blocker', file: 'src/lib/hedera.ts', line: 1 });
    expect(finding!.evidence).not.toContain(FAKE_ED25519);
    expect(JSON.stringify(result)).not.toContain(FAKE_ED25519);
  });

  it('finds a raw hex key assigned to a key-named variable', () => {
    const root = project({ 'hardhat.config.js': `module.exports = { privateKey: "${FAKE_RAW}" };\n` });
    expect(rules(root)).toContain('secrets/private-key-in-source');
  });

  it('downgrades keys in test files to warnings', () => {
    const root = project({ 'src/__tests__/x.test.ts': `const k = "${FAKE_ED25519}";\n` });
    const finding = runScan(root).findings.find(f => f.rule === 'secrets/private-key-in-source');
    expect(finding?.severity).toBe('warning');
  });

  it('does not let an apix-ignore comment silence a blocker', () => {
    const root = project({ 'src/a.ts': `// apix-ignore: documented sample\nconst k = "${FAKE_ED25519}";\n` });
    const finding = runScan(root).findings.find(f => f.rule === 'secrets/private-key-in-source');
    expect(finding?.severity).toBe('blocker');
    expect(finding?.message).toMatch(/comments cannot silence blockers/);
  });

  it('flags secrets in browser-exposed env variables', () => {
    // apix-ignore: planted example
    const root = project({ '.env.local': 'NEXT_PUBLIC_HEDERA_PRIVATE_KEY=abc\n', 'src/x.ts': 'const k = import.meta.env.VITE_OPERATOR_KEY;\n' });
    const found = runScan(root).findings.filter(f => f.rule === 'secrets/secret-in-public-env');
    expect(found.map(f => f.file).sort()).toEqual(['.env.local', 'src/x.ts']);
  });

  it('flags private keys read in client components, not in API routes', () => {
    const root = project({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
      'src/components/Mint.tsx': `'use client';\nconst key = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY!);\n`,
      'src/app/api/mint/route.ts': `import 'server-only';\nconst key = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY!);\n`,
    });
    const found = runScan(root).findings.filter(f => f.rule === 'secrets/key-in-client-code');
    expect(found.map(f => f.file)).toEqual(['src/components/Mint.tsx']);
  });

  it('flags a committed env file with a real value, not one with placeholders', () => {
    const root = project({
      '.env': `HEDERA_PRIVATE_KEY=${FAKE_ED25519}\n`,
      '.env.example': 'HEDERA_PRIVATE_KEY=your_private_key_here\nOPENAI_API_KEY=\n',
    });
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
    const found = runScan(root).findings.filter(f => f.rule === 'secrets/env-file-committed');
    expect(found.map(f => f.file)).toEqual(['.env']);
    expect(found[0].evidence).not.toContain(FAKE_ED25519);
  });

  describe('example env files (APIX-54)', () => {
    // 32 random-looking characters, like a template's default API key. Assembled
    // at runtime so the repo's own gitleaks check doesn't read it as a leak.
    const API_KEY = ['oKxs', '03sij', 'U_N0iOlrSsZFr29', 'IqbuF'].join('-');
    const committed = (files: Record<string, string>) => {
      const root = project(files);
      git(root, 'init', '-q');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'init');
      return runScan(root).findings.filter(f => f.area === 'secrets');
    };

    it('reports a real-looking value in .env.example as a warning, not a blocker', () => {
      const found = committed({ '.env.example': `ALCHEMY_API_KEY=${API_KEY}\n` });
      expect(found.map(f => [f.rule, f.severity, f.file, f.line])).toEqual([
        ['secrets/value-in-example-env', 'warning', '.env.example', 1],
      ]);
      expect(found[0].title).toBe('Real-looking value in an example env file');
      expect(found[0].message).toBe('.env.example is an example env file, but ALCHEMY_API_KEY holds a real-looking value. Values in example files get copied into real deployments.');
      expect(found[0].fix).toBe('Replace the value with a placeholder (for example your_alchemy_api_key_here). If it was a real key, rotate it.');
    });

    it('keeps the same line in a real .env a blocker', () => {
      const found = committed({ '.env': `ALCHEMY_API_KEY=${API_KEY}\n` });
      expect(found.map(f => [f.rule, f.severity])).toEqual([['secrets/env-file-committed', 'blocker']]);
    });

    it.each(['.env.local.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', 'packages/foundry/.env.example'])(
      'treats %s as an example file',
      rel => {
        const found = committed({ [rel]: `ALCHEMY_API_KEY=${API_KEY}\n` });
        expect(found.map(f => [f.rule, f.severity, f.file])).toEqual([['secrets/value-in-example-env', 'warning', rel]]);
      },
    );

    it.each(['.env.local', '.env.production', '.env.examples'])('treats %s as a real env file', rel => {
      const found = committed({ [rel]: `ALCHEMY_API_KEY=${API_KEY}\n` });
      expect(found.map(f => f.rule)).toEqual(['secrets/env-file-committed']);
    });

    it('reports nothing for an example file with placeholders only', () => {
      expect(committed({ '.env.example': 'ALCHEMY_API_KEY=your_api_key_here\nHEDERA_PRIVATE_KEY=\nOPENAI_API_KEY=<key>\n' })).toEqual([]);
    });

    it('never shows more than 6 characters of the value', () => {
      const [finding] = committed({ '.env.example': `ALCHEMY_API_KEY=${API_KEY}\n` });
      const shown = finding.evidence!.split('=')[1].replace(/…$/, '');
      expect(shown.length).toBeLessThanOrEqual(6);
      expect(JSON.stringify(finding)).not.toContain(API_KEY);
    });

    it('still flags a browser-exposed secret name in an example file as a blocker', () => {
      const found = committed({ '.env.example': 'NEXT_PUBLIC_HEDERA_PRIVATE_KEY=your_key_here\n' });
      expect(found.map(f => [f.rule, f.severity])).toEqual([['secrets/secret-in-public-env', 'blocker']]);
    });

    // A real-looking API key in an example file is a warning (above), but a private
    // key is a leak wherever it is committed — this is how our own OpenAI key leaked.
    it.each([
      ['a DER ED25519 key', `HEDERA_PRIVATE_KEY=${FAKE_ED25519}`],
      ['a DER ECDSA key', `HEDERA_PRIVATE_KEY=${FAKE_ECDSA}`],
      ['a raw 0x hex key', `OPERATOR_KEY=${FAKE_RAW}`],
    ])('keeps %s in .env.example a blocker, not a warning', (_label, line) => {
      const found = committed({ '.env.example': `${line}\n` });
      // The example-file line is a blocker, not the value-in-example-env warning.
      // (A committed DER key also, correctly, trips secrets/key-in-git-history.)
      const env = found.filter(f => f.rule.startsWith('secrets/') && f.file === '.env.example');
      expect(env.map(f => [f.rule, f.severity])).toEqual([['secrets/env-file-committed', 'blocker']]);
      expect(env[0].message).toContain('real private key');
      expect(found.some(f => f.rule === 'secrets/value-in-example-env')).toBe(false);
      expect(JSON.stringify(found)).not.toContain('ab'.repeat(32));
      expect(JSON.stringify(found)).not.toContain('ef'.repeat(32));
      expect(JSON.stringify(found)).not.toContain('cd'.repeat(32));
    });
  });

  it('finds a key that was committed and later deleted', () => {
    const root = project({ 'scripts/deploy.ts': `const k = "${FAKE_ED25519}";\n` });
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'add deploy script');
    fs.writeFileSync(path.join(root, 'scripts/deploy.ts'), 'const k = process.env.HEDERA_PRIVATE_KEY;\n');
    git(root, 'commit', '-q', '-am', 'move key to env');

    const result = runScan(root);
    expect(result.gitHistoryChecked).toBe(true);
    expect(rules(root)).toContain('secrets/key-in-git-history');
    expect(rules(root, { history: false })).not.toContain('secrets/key-in-git-history');
  });
});

describe('apix scan: Hedera mistakes', () => {
  it('flags 18-decimal conversions in a file using the Hedera SDK', () => {
    // apix-ignore: planted example
    const root = project({ 'src/pay.ts': `import { Hbar } from '@hiero-ledger/sdk';\nimport { parseEther } from 'ethers';\nconst amount = parseEther('1');\n` });
    expect(rules(root)).toContain('hedera/decimals-8-vs-18');
  });

  it('flags ED25519 key creation only when the project uses the EVM', () => {
    // apix-ignore: planted example
    const code = { 'scripts/account.ts': `const key = PrivateKey.generate();\n` };
    expect(rules(project(code))).not.toContain('hedera/ed25519-with-evm');
    const evm = project({ ...code, 'package.json': JSON.stringify({ dependencies: { ethers: '6.0.0' } }) });
    expect(rules(evm)).toContain('hedera/ed25519-with-evm');
  });

  it('flags native HBAR transfers in files that work with contracts', () => {
    // apix-ignore: planted example
    const root = project({ 'src/fund.ts': `const contractId = ContractId.fromString(id);\nnew TransferTransaction().addHbarTransfer(contractId, new Hbar(5));\n` });
    expect(rules(root)).toContain('hedera/hbar-transfer-skips-receive');
  });

  it('flags hardcoded fees sent to the token service precompile', () => {
    const root = project({ 'contracts/Token.sol': `import "./IHederaTokenService.sol";\ncontract T { function make() external { hts.createFungibleToken{value: 2000000000}(token, 0, 8); } }\n` });
    const finding = runScan(root).findings.find(f => f.rule === 'hedera/hardcoded-fee-in-contract');
    expect(finding?.severity).toBe('warning');
  });

  it('reports nothing on a clean project', () => {
    const root = project({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', '@hiero-ledger/sdk': '2.90.0' } }),
      'src/app/api/token/route.ts': `import 'server-only';\nimport { PrivateKey } from '@hiero-ledger/sdk';\nconst key = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY!);\n`,
      '.env.example': 'HEDERA_PRIVATE_KEY=\n',
    });
    expect(runScan(root).findings).toEqual([]);
  });
});

describe('apix scan: identity, acceptance and honesty', () => {
  it('gives a finding the same id after unrelated edits move it', () => {
    const root = project({ 'src/a.ts': `const k = "${FAKE_ED25519}";\n` });
    const before = runScan(root).findings[0];
    fs.writeFileSync(path.join(root, 'src/a.ts'), `// a comment\n\nconst k = "${FAKE_ED25519}";\n`);
    const after = runScan(root).findings[0];
    expect(after.line).toBe(3);
    expect(after.id).toBe(before.id);
  });

  it('lets apix-ignore silence warnings, and reports them as not counted', () => {
    const root = project({ 'package.json': JSON.stringify({ dependencies: { ethers: '6.0.0' } }), 'scripts/a.ts': '// apix-ignore: reviewed, never used with the EVM\nconst key = PrivateKey.generate();\n' });
    const result = runScan(root);
    expect(result.findings).toEqual([]);
    expect(result.suppressed).toEqual([expect.objectContaining({ rule: 'hedera/ed25519-with-evm', by: 'inline' })]);
  });

  it('accepts a blocker only through the allow-list, and flags stale entries', () => {
    const root = project({ 'src/a.ts': `const k = "${FAKE_ED25519}";\n` });
    const { id } = runScan(root).findings[0];
    fs.writeFileSync(path.join(root, 'apix.allowlist.json'), JSON.stringify({
      schemaVersion: 1,
      accepted: [{ id, reason: 'Public local-node key, documented' }, { id: 'deadbeefdeadbeef', reason: 'old' }, { id: 'noreason00000000', reason: ' ' }],
    }));
    const result = runScan(root);
    expect(result.summary.blocker).toBe(0);
    expect(result.suppressed).toEqual([expect.objectContaining({ id, by: 'allowlist', reason: 'Public local-node key, documented' })]);
    expect(result.staleAllowlistEntries).toEqual(['deadbeefdeadbeef']);
  });

  it('treats an unreadable allow-list as a blocker, not as "everything accepted"', () => {
    const root = project({ 'apix.allowlist.json': '{ not json', 'src/a.ts': `const k = "${FAKE_ED25519}";\n` });
    expect(rules(root)).toEqual(expect.arrayContaining(['apix/allowlist-invalid', 'secrets/private-key-in-source']));
  });

  it('says which files it did not read', () => {
    const root = project({ 'src/big.ts': 'x'.repeat(600 * 1024), 'src/small.ts': 'export const a = 1;\n' });
    const { coverage } = runScan(root);
    expect(coverage).toMatchObject({ filesFound: 2, filesScanned: 1, truncated: false, skipped: [{ file: 'src/big.ts', reason: 'too-large' }] });
  });

  it('writes SARIF that GitHub code scanning accepts', () => {
    const root = project({ 'src/a.ts': `const k = "${FAKE_ED25519}";\n` });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sarif: any = toSarif(runScan(root), '0.0.0');
    expect(sarif.version).toBe('2.1.0');
    const [result] = sarif.runs[0].results;
    expect(result).toMatchObject({ ruleId: 'secrets/private-key-in-source', level: 'error', locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1 } } }] });
    expect(sarif.runs[0].tool.driver.rules[0].properties['security-severity']).toBe('9.0');
    expect(JSON.stringify(sarif)).not.toContain(FAKE_ED25519);
  });
});

describe('apix scan: browser code is decided from the code', () => {
  const next = JSON.stringify({ dependencies: { next: '16.0.0' } });
  const readKey = 'export const key = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY!);\n';

  it('follows imports from a client component, including the @/ alias', () => {
    const root = project({
      'package.json': next,
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
      'src/app/wallet/Pay.tsx': `'use client';\nimport { key } from '@/lib/signer';\n`,
      'src/lib/signer.ts': readKey,
    });
    const finding = runScan(root).findings.find(f => f.rule === 'secrets/key-in-client-code');
    expect(finding).toMatchObject({ file: 'src/lib/signer.ts', severity: 'blocker' });
    expect(finding!.message).toContain('imported by browser code (src/app/wallet/Pay.tsx)');
  });

  it('does not judge by folder: a server file in components/ is fine, a server-only module is never browser code', () => {
    const root = project({
      'package.json': next,
      'src/components/server/token.ts': readKey,
      'src/app/Mint.tsx': `'use client';\nimport { key } from '../lib/key';\n`,
      'src/lib/key.ts': `import 'server-only';\n${readKey}`,
    });
    expect(rules(root)).not.toContain('secrets/key-in-client-code');
  });

  it('only warns for a pages-router page that reads keys in getServerSideProps', () => {
    const root = project({
      'package.json': next,
      'pages/admin.tsx': `export async function getServerSideProps() {\n  const key = process.env.HEDERA_PRIVATE_KEY;\n  return { props: {} };\n}\n`,
    });
    const finding = runScan(root).findings.find(f => f.rule === 'secrets/key-in-client-code');
    expect(finding?.severity).toBe('warning');
  });
});

// False positives found by scanning 19 public Hedera repos (25 Nov 2026)
describe('apix scan: false positives seen on real repos', () => {
  it('ignores commented-out code in browser files', () => {
    const root = project({ 'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }), 'src/Wallet.tsx': `'use client';\n// const k = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY);\n` });
    expect(runScan(root).findings).toEqual([]);
  });

  it('does not flag key helpers that handle both ED25519 and ECDSA on purpose', () => {
    const root = project({
      'package.json': JSON.stringify({ dependencies: { ethers: '6.0.0' } }),
      'src/keys.ts': `export const parse = (v: string, t: string) => t === 'ED25519' ? PrivateKey.fromStringED25519(v) : PrivateKey.fromStringECDSA(v);\n`,
    });
    expect(rules(root)).not.toContain('hedera/ed25519-with-evm');
  });

  it('does not treat payments to the app\'s own functions as hardcoded fees', () => {
    const root = project({
      'contracts/Hub.sol': `import "./IHederaTokenService.sol";\ncontract Hub { function f() external { this.subscribe{ value: 1e8 }(0); } }\n`,
      'test/Hub.t.sol': `contract T { function t() public { hts.createFungibleToken{value: 1e8}(token, 0, 2); } }\n`,
    });
    expect(rules(root)).not.toContain('hedera/hardcoded-fee-in-contract');
  });

  it('treats "0xyour_private_key" in a committed example env file as a placeholder', () => {
    const root = project({ '.env.docker.example': 'HEDERA_PRIVATE_KEY=0xyour_private_key_goes_here_please\n' });
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
    expect(rules(root)).not.toContain('secrets/env-file-committed');
  });

  it('reports a public secret read in browser code once, not twice', () => {
    // apix-ignore: planted example
    const root = project({ 'package.json': JSON.stringify({ dependencies: { vite: '7.0.0' } }), 'src/main.tsx': 'const s = import.meta.env.VITE_DROPBOX_CLIENT_SECRET;\n' });
    expect(rules(root)).toEqual(['secrets/secret-in-public-env']);
  });
});
