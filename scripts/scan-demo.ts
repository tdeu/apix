// scripts/scan-demo.ts
//
// Builds a small Hedera app with planted problems, for demoing `apix scan`
// and `apix rules`. Fake keys are generated at runtime (never committed), so
// this script itself stays clean for gitleaks and for `apix scan`.
//
//   npm run demo:scan            # creates the demo and prints how to scan it
//   npm run demo:scan -- <dir>   # create it somewhere else

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { DER_PRIVATE_PREFIXES } from '../src/scan/rules/secrets';

const root = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'carbon-credits-demo'));
const fakeKey = () => DER_PRIVATE_PREFIXES.ED25519 + randomBytes(32).toString('hex');

const files: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'carbon-credits-demo',
    private: true,
    dependencies: { next: '16.0.0', react: '19.0.0', '@hiero-ledger/sdk': '2.90.0', ethers: '6.13.0' },
  }, null, 2) + '\n',
  '.gitignore': 'node_modules\n.next\n.env.local\n',
  // The production map, with planted authority problems for `apix map validate`:
  // CREDIT's admin is a person (warning) and supply is a person (warning), and
  // the Marketplace names one person as both admin and upgrade with no timelock
  // (the "Wasabi" blocker).
  'apix.yaml': [
    'apix: 1',
    'project: carbon-credits',
    'networks: [testnet, mainnet]',
    'holders:',
    '  treasury: { kind: multisig, threshold: 2, members: [awa, mei], account: { testnet: 0.0.5123400 } }',
    '  awa: { kind: person, account: { testnet: 0.0.5123401 } }',
    '  mei: { kind: person, account: { testnet: 0.0.5123402 } }',
    '  signer: { kind: service, account: { testnet: 0.0.5123499 } }',
    '  credit-issuer:',
    '    kind: agent',
    '    via: signer',
    '    limits:',
    '      - { action: mint, token: CREDIT, max: 10000, per: day }',
    'tokens:',
    '  CREDIT:',
    '    id: { testnet: 0.0.5200001 }',
    '    keys: { admin: awa, supply: mei, kyc: mei, pause: treasury }',
    'contracts:',
    '  Marketplace:',
    '    id: { testnet: 0.0.5200010 }',
    '    admin_key: awa',
    '    upgrade: { by: awa }',
    'alerts:',
    '  slack: "#ops"',
    '',
  ].join('\n'),
  // Committed by mistake, with a real-looking key
  '.env': `HEDERA_ACCOUNT_ID=0.0.5123456\nHEDERA_PRIVATE_KEY=${fakeKey()}\nHEDERA_NETWORK=testnet\n`,
  // Not committed, but the public prefix ships it to every browser
  '.env.local': `NEXT_PUBLIC_HEDERA_PRIVATE_KEY=${fakeKey()}\n`,
  'src/app/api/credits/route.ts': [
    "import 'server-only';",
    "import { Client, PrivateKey, TokenMintTransaction } from '@hiero-ledger/sdk';",
    '',
    '// Server side: the right place to sign',
    'const operatorKey = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY!);',
    '',
  ].join('\n'),
  'src/components/MintButton.tsx': [
    "'use client';",
    "import { PrivateKey, TokenMintTransaction } from '@hiero-ledger/sdk';",
    '',
    '// An agent "fixed" a signing error by moving minting to the browser',
    'export function MintButton() {',
    '  const key = PrivateKey.fromStringECDSA(process.env.NEXT_PUBLIC_HEDERA_PRIVATE_KEY!);',
    '  return <button onClick={() => mint(key)}>Mint credits</button>;',
    '}',
    '',
  ].join('\n'),
  'src/lib/payments.ts': [
    "import { Hbar, TransferTransaction } from '@hiero-ledger/sdk';",
    "import { parseEther } from 'ethers';",
    '',
    '// Price shown in the UI and charged through the SDK',
    // apix-ignore: planted example for the demo
    "export const creditPrice = parseEther('2.5');",
    '',
  ].join('\n'),
  'src/lib/treasury.ts': [
    "import { ContractId, Hbar, TransferTransaction } from '@hiero-ledger/sdk';",
    '',
    'const marketplace = ContractId.fromString(process.env.MARKETPLACE_CONTRACT_ID!);',
    '',
    'export async function fundMarketplace(client: any, from: string) {',
    '  return new TransferTransaction()',
    '    .addHbarTransfer(from, new Hbar(-100))',
    // apix-ignore: planted example for the demo
    '    .addHbarTransfer(marketplace.toString(), new Hbar(100))',
    '    .execute(client);',
    '}',
    '',
  ].join('\n'),
  'scripts/create-issuer-account.ts': [
    "import { PrivateKey } from '@hiero-ledger/sdk';",
    '',
    '// Account for the credit-issuer agent, which also calls the marketplace contract',
    'const issuerKey = PrivateKey.generate();',
    '',
  ].join('\n'),
  'contracts/CreditToken.sol': [
    '// SPDX-License-Identifier: MIT',
    'pragma solidity ^0.8.20;',
    'import "./hedera/IHederaTokenService.sol";',
    '',
    'contract CreditToken {',
    '    IHederaTokenService constant hts = IHederaTokenService(address(0x167));',
    '',
    '    function createCredit(IHederaTokenService.HederaToken memory token) external payable {',
    '        hts.createFungibleToken{value: 2000000000}(token, 0, 2);',
    '    }',
    '}',
    '',
  ].join('\n'),
};

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=demo@apix.dev', '-c', 'user.name=APIX demo', ...args], { cwd: root, stdio: 'ignore' });
}

fs.rmSync(root, { recursive: true, force: true });
for (const [rel, content] of Object.entries(files)) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// History: a deploy script once held a key, later "fixed" by reading the env
git('init', '-q');
fs.writeFileSync(path.join(root, 'scripts/deploy.ts'), `const key = "${fakeKey()}";\n`);
git('add', '-A');
git('commit', '-q', '-m', 'feat: carbon credits marketplace');
fs.writeFileSync(path.join(root, 'scripts/deploy.ts'), 'const key = process.env.HEDERA_PRIVATE_KEY;\n');
git('commit', '-q', '-am', 'fix: read deploy key from env');

console.log(`Demo app created at ${root}\n`);
console.log('Try:');
console.log(`  npx ts-node --transpile-only src/cli/index.ts scan -d ${root}`);
console.log(`  npx ts-node --transpile-only src/cli/index.ts scan -d ${root} --json`);
console.log(`  npx ts-node --transpile-only src/cli/index.ts map validate -d ${root}`);
console.log(`  npx ts-node --transpile-only src/cli/index.ts rules -d ${root}`);
