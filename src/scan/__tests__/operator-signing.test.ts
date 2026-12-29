// APIX-53: the two "who signs?" rules. Each fires on a planted server route and
// stays quiet on the fixes — an authed route, a wallet-signed client transfer,
// and a plain script that uses the operator.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runScan } from '..';

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-opsign-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

const NEXT_PKG = JSON.stringify({ dependencies: { next: '15.0.0', '@hiero-ledger/sdk': '2.90.0' } });
const find = (root: string, rule: string) => runScan(root, { history: false }).findings.filter(f => f.rule === rule);

// A transfer route whose recipient comes from the request (operator is the sender).
// Mirrors the real generated route: a typed `const body: T = await request.json()`.
const TRANSFER_RECIPIENT = `import { NextRequest, NextResponse } from 'next/server';
import { htsManager } from '../../../../lib/hedera/hts-operations';
import { TransferTokenParams } from '../../../../types/hedera';
export async function POST(request: NextRequest) {
  const body: TransferTokenParams = await request.json();
  const result = await htsManager.transferToken({ tokenId: body.tokenId, toAccountId: body.toAccountId, amount: body.amount });
  return NextResponse.json({ result });
}
`;

// A transfer whose *sender* comes from the request — the unambiguous case.
const TRANSFER_SENDER = `import { NextRequest, NextResponse } from 'next/server';
import { TransferTransaction, AccountId } from '@hiero-ledger/sdk';
import { client } from '../../../../lib/hedera/client';
export async function POST(request: NextRequest) {
  const { fromAccountId, toAccountId, amount } = await request.json();
  const tx = await new TransferTransaction()
    .addTokenTransfer('0.0.123', AccountId.fromString(fromAccountId), -amount)
    .addTokenTransfer('0.0.123', AccountId.fromString(toAccountId), amount)
    .execute(client);
  return NextResponse.json({ status: tx.transactionId.toString() });
}
`;

const MINT_ROUTE = `import { NextRequest, NextResponse } from 'next/server';
import { htsManager } from '../../../../lib/hedera/hts-operations';
export async function POST(request: NextRequest) {
  const body = await request.json();
  const result = await htsManager.mintToken({ tokenId: body.tokenId, amount: body.amount });
  return NextResponse.json({ result });
}
`;

const CREATE_ROUTE = `import { NextRequest, NextResponse } from 'next/server';
import { htsManager } from '../../../../lib/hedera/hts-operations';
export async function POST(request: NextRequest) {
  const body = await request.json();
  const result = await htsManager.createToken({ name: body.name, symbol: body.symbol });
  return NextResponse.json({ result });
}
`;

describe('hedera/operator-signs-for-user', () => {
  it('blocks a transfer whose sender account comes from the request body', () => {
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/tokens/transfer/route.ts': TRANSFER_SENDER });
    const f = find(root, 'hedera/operator-signs-for-user');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'blocker', file: 'src/app/api/tokens/transfer/route.ts' });
  });

  it('warns on a transfer for a recipient taken from the request', () => {
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/tokens/transfer/route.ts': TRANSFER_RECIPIENT });
    const f = find(root, 'hedera/operator-signs-for-user');
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('warning');
  });

  it('fires on a pages-router API handler too', () => {
    const root = project({
      'package.json': NEXT_PKG,
      'pages/api/tokens/transfer.js': `import { htsManager } from '../../../lib/hts';
export default async function handler(req, res) {
  const { tokenId, fromAccountId, toAccountId, amount } = req.body;
  const result = await htsManager.transferToken({ tokenId, fromAccountId, toAccountId, amount });
  res.json({ result });
}
`,
    });
    const f = find(root, 'hedera/operator-signs-for-user');
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('blocker');
  });

  it('does not fire when the route has an auth check', () => {
    const authed = `import { NextRequest, NextResponse } from 'next/server';
import { htsManager } from '../../../../lib/hedera/hts-operations';
export async function POST(request: NextRequest) {
  if (request.headers.get('authorization') !== 'Bearer ' + process.env.ADMIN_API_TOKEN) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const body = await request.json();
  const result = await htsManager.transferToken({ tokenId: body.tokenId, toAccountId: body.toAccountId, amount: body.amount });
  return NextResponse.json({ result });
}
`;
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/airdrop/route.ts': authed });
    expect(find(root, 'hedera/operator-signs-for-user')).toHaveLength(0);
  });

  it('ignores a client component that signs the transfer with the user wallet', () => {
    const client = `'use client';
import { TransferTransaction } from '@hiero-ledger/sdk';
import { useWallet } from '../hooks/useWallet';
export function SendTokens({ tokenId, to, amount }: { tokenId: string; to: string; amount: number }) {
  const { signer } = useWallet();
  const send = async () => {
    const tx = await new TransferTransaction().addTokenTransfer(tokenId, signer.getAccountId(), -amount).addTokenTransfer(tokenId, to, amount).freezeWithSigner(signer);
    await tx.executeWithSigner(signer);
  };
  return <button onClick={send}>Send</button>;
}
`;
    const root = project({ 'package.json': NEXT_PKG, 'src/components/SendTokens.tsx': client });
    expect(find(root, 'hedera/operator-signs-for-user')).toHaveLength(0);
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
  });

  it('ignores a plain script (not a route) that uses the operator', () => {
    const script = `import { TransferTransaction, AccountId } from '@hiero-ledger/sdk';
import { client } from '../lib/client';
async function main(toAccountId: string) {
  await new TransferTransaction().addTokenTransfer('0.0.1', AccountId.fromString(toAccountId), 10).execute(client);
}
main(process.argv[2]);
`;
    const root = project({ 'package.json': NEXT_PKG, 'scripts/distribute.ts': script });
    expect(find(root, 'hedera/operator-signs-for-user')).toHaveLength(0);
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
  });
});

describe('hedera/unprotected-operator-route', () => {
  it('blocks an unprotected mint route', () => {
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/tokens/mint/route.ts': MINT_ROUTE });
    const f = find(root, 'hedera/unprotected-operator-route');
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('blocker');
  });

  it('warns on an unprotected create-token route (spends HBAR, not existing supply)', () => {
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/tokens/create/route.ts': CREATE_ROUTE });
    const f = find(root, 'hedera/unprotected-operator-route');
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('warning');
  });

  it('does not fire when the route checks a bearer token', () => {
    const authed = `import { NextRequest, NextResponse } from 'next/server';
import { htsManager } from '../../../../lib/hedera/hts-operations';
export async function POST(request: NextRequest) {
  const token = process.env.ADMIN_API_TOKEN;
  if (!token || request.headers.get('authorization') !== 'Bearer ' + token) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const body = await request.json();
  const result = await htsManager.mintToken({ tokenId: body.tokenId, amount: body.amount });
  return NextResponse.json({ result });
}
`;
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/tokens/mint/route.ts': authed });
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
  });

  it('does not fire when a middleware matcher covers /api', () => {
    const root = project({
      'package.json': NEXT_PKG,
      'src/middleware.ts': `export { default } from 'next-auth/middleware';\nexport const config = { matcher: ['/api/:path*'] };\n`,
      'src/app/api/tokens/mint/route.ts': MINT_ROUTE,
    });
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
  });

  it('downgrades to a warning when a middleware exists but may not cover the route', () => {
    const root = project({
      'package.json': NEXT_PKG,
      'src/middleware.ts': `export function middleware() {}\nexport const config = { matcher: ['/dashboard/:path*'] };\n`,
      'src/app/api/tokens/mint/route.ts': MINT_ROUTE,
    });
    const f = find(root, 'hedera/unprotected-operator-route');
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('warning');
  });

  it('stays quiet on a read-only info route', () => {
    const info = `import { NextRequest, NextResponse } from 'next/server';
import { htsManager } from '../../../../lib/hedera/hts-operations';
export async function GET(request: NextRequest) {
  const tokenId = request.nextUrl.searchParams.get('tokenId')!;
  const info = await htsManager.getTokenInfo(tokenId);
  return NextResponse.json({ info });
}
`;
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/tokens/info/route.ts': info });
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
    expect(find(root, 'hedera/operator-signs-for-user')).toHaveLength(0);
  });
});

// APIX-91: the rules against real generator output, old and new.
describe('generated admin routes', () => {
  const OLD = path.join(__dirname, 'fixtures', 'pre-apix-53');
  const oldRoute = (name: string) => fs.readFileSync(path.join(OLD, `${name}.route.txt`), 'utf8');

  it('fire on the routes the generator wrote before users signed their own transactions', () => {
    const root = project({
      'package.json': NEXT_PKG,
      'src/app/api/tokens/create/route.ts': oldRoute('create'),
      'src/app/api/tokens/mint/route.ts': oldRoute('mint'),
      'src/app/api/tokens/transfer/route.ts': oldRoute('transfer'),
    });
    const unprotected = find(root, 'hedera/unprotected-operator-route').map(f => [f.file, f.severity]).sort();
    expect(unprotected).toEqual([
      ['src/app/api/tokens/create/route.ts', 'warning'],
      ['src/app/api/tokens/mint/route.ts', 'blocker'],
      ['src/app/api/tokens/transfer/route.ts', 'blocker'],
    ]);
    const forUser = find(root, 'hedera/operator-signs-for-user');
    expect(forUser.map(f => [f.file, f.severity])).toEqual([['src/app/api/tokens/transfer/route.ts', 'warning']]);
  });

  it('treat a route whose first statement is the generated admin guard as protected', () => {
    // No comment or string mentions the token: the guard call alone is the access check
    const guarded = `import { NextRequest, NextResponse } from 'next/server';
import { guardAdmin } from '../../../../lib/hedera/admin-guard';
import { htsManager } from '../../../../lib/hedera/hts-operations';
export async function POST(request: NextRequest) {
  const denied = guardAdmin(request);
  if (denied) return denied;
  const body = await request.json();
  const result = await htsManager.mintToken({ tokenId: body.tokenId, amount: body.amount });
  return NextResponse.json({ result });
}
`;
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/tokens/mint/route.ts': guarded });
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
  });
});

// APIX-100: routes that call the other generated managers (consensus, smart
// contracts) sign with the operator too.
describe('routes that call the generated consensus and contract managers', () => {
  const OLD = path.join(__dirname, 'fixtures', 'pre-apix-100');
  const oldRoute = (name: string) => fs.readFileSync(path.join(OLD, `${name}.route.txt`), 'utf8');

  it('fire on the consensus routes `apix add consensus` generated before they were guarded', () => {
    const root = project({
      'package.json': NEXT_PKG,
      'src/app/api/consensus/topics/route.ts': oldRoute('topics'),
      'src/app/api/consensus/messages/route.ts': oldRoute('messages'),
    });
    const f = find(root, 'hedera/unprotected-operator-route').sort((a, b) => a.file!.localeCompare(b.file!));
    expect(f.map(x => [x.file, x.severity])).toEqual([
      ['src/app/api/consensus/messages/route.ts', 'warning'],
      ['src/app/api/consensus/topics/route.ts', 'warning'],
    ]);
    expect(f[0].message).toMatch(/submits HCS messages/);
    expect(f[1].message).toMatch(/creates an HCS topic/);
    expect(find(root, 'hedera/operator-signs-for-user')).toHaveLength(0);
  });

  it('stay quiet on the same routes once they call the admin guard first', () => {
    const guard = (text: string) => text
      .replace("import { consensusManager", "import { guardAdmin } from '../../../../lib/hedera/admin-guard';\nimport { consensusManager")
      .replace(/(export async function POST\(request: NextRequest\) \{\r?\n)/, '$1  const denied = guardAdmin(request);\n  if (denied) return denied;\n');
    const root = project({
      'package.json': NEXT_PKG,
      'src/app/api/consensus/topics/route.ts': guard(oldRoute('topics')),
      'src/app/api/consensus/messages/route.ts': guard(oldRoute('messages')),
    });
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
  });

  const contractRoute = (call: string) => `import { NextRequest, NextResponse } from 'next/server';
import { smartContractManager } from '../../../../lib/hedera/smart-contract-operations';
export async function POST(request: NextRequest) {
  const body = await request.json();
  const result = await smartContractManager.${call}({ contractId: body.contractId, functionName: body.fn, gas: 100000 });
  return NextResponse.json({ result });
}
`;

  it('warns on an open route that executes a contract through smartContractManager', () => {
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/contract/run/route.ts': contractRoute('executeContract') });
    const f = find(root, 'hedera/unprotected-operator-route');
    expect(f.map(x => x.severity)).toEqual(['warning']);
    expect(f[0].message).toMatch(/deploys or executes a contract/);
  });

  it('stays quiet on a read-only contract call', () => {
    const root = project({ 'package.json': NEXT_PKG, 'src/app/api/contract/read/route.ts': contractRoute('callContract') });
    expect(find(root, 'hedera/unprotected-operator-route')).toHaveLength(0);
  });
});
