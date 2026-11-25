// `apix scan`: every rule fires on a planted problem and stays quiet on the fix

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runScan } from '..';
import { DER_PRIVATE_PREFIXES } from '../rules/secrets';

// Fake keys are assembled at runtime so no key-shaped string sits in this file
const FAKE_ED25519 = DER_PRIVATE_PREFIXES.ED25519 + 'ab'.repeat(32);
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

  it('honours apix-ignore on the line above', () => {
    const root = project({ 'src/a.ts': `// apix-ignore: documented sample\nconst k = "${FAKE_ED25519}";\n` });
    expect(rules(root)).not.toContain('secrets/private-key-in-source');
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
