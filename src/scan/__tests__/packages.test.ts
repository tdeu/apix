// APIX-84: Hedera-looking dependencies that are not on APIX's known list

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runScan } from '..';
import { closestKnownPackage } from '../rules/packages';

function projectWith(pkg: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-pkg-'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2));
  return root;
}

const scan = (pkg: Record<string, unknown>) =>
  runScan(projectWith(pkg), { history: false }).findings.filter(f => f.rule.endsWith('-hedera-package'));

describe('apix scan: unknown Hedera packages (APIX-84)', () => {
  it('accepts the official scopes and known names', () => {
    expect(scan({
      dependencies: {
        '@hiero-ledger/sdk': '^2.91.0',
        '@hashgraph/sdk': '^2.81.0',
        '@hashgraph/hedera-wallet-connect': '^2.1.3',
        '@hashgraph/hedera-agent-kit': '^4.2.0',
        '@hashgraphonline/standards-sdk': '^0.1.0',
        'apix-hedera': '^2.3.0',
      },
    })).toEqual([]);
  });

  it('warns on an invented Hedera-looking name, on package.json with its line', () => {
    const [finding, ...rest] = scan({ dependencies: { react: '^19.0.0', 'hedera-sdk-js': '^1.0.0' } });
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      rule: 'hedera/unknown-hedera-package',
      severity: 'warning',
      file: 'package.json',
      line: 4,
      fix: 'Use @hiero-ledger/sdk or @hashgraph/sdk.',
    });
    expect(finding.message).toBe("hedera-sdk-js looks like a Hedera package but isn't on APIX's list of known Hedera packages. Check it on npmjs.com before installing: AI agents sometimes invent package names that others then publish.");
  });

  it('warns on a lookalike scope', () => {
    expect(scan({ dependencies: { '@hedera/sdk': '^1.0.0', '@hashgraph-sdk/core': '1.0.0' } }).map(f => f.rule))
      .toEqual(['hedera/unknown-hedera-package', 'hedera/unknown-hedera-package']);
  });

  it('ignores normal packages', () => {
    expect(scan({ dependencies: { react: '^19.0.0', next: '15.0.0' }, devDependencies: { jest: '^29.0.0' } })).toEqual([]);
  });

  it('matches Hedera-looking names case-insensitively', () => {
    expect(scan({ dependencies: { 'My-HBAR-Utils': '1.0.0', 'HashPack-Connector': '1.0.0' } })).toHaveLength(2);
    expect(scan({ dependencies: { '@HashGraph/SDK': '^2.0.0' } })).toEqual([]);
  });

  it('covers devDependencies, optionalDependencies and peerDependencies', () => {
    const found = scan({
      devDependencies: { 'hiero-test-utils': '1.0.0' },
      optionalDependencies: { 'hbar-price': '1.0.0' },
      peerDependencies: { 'hashgraph-react': '1.0.0' },
    });
    expect(found.map(f => f.message.split(' ')[0]).sort()).toEqual(['hashgraph-react', 'hbar-price', 'hiero-test-utils']);
  });

  it('checks the package an npm alias installs, and skips workspace packages', () => {
    const found = scan({ dependencies: { sdk: 'npm:hedera-sdk-js@^1.0.0', hedera: 'npm:@hashgraph/sdk@^2.0.0', '@me/hedera-utils': 'workspace:*' } });
    expect(found.map(f => f.message.split(' ')[0])).toEqual(['hedera-sdk-js']);
  });

  it('points to the moved name for the old Hedera Agent Kit, as info', () => {
    const [finding] = scan({ dependencies: { 'hedera-agent-kit': '^3.8.2' } });
    expect(finding).toMatchObject({ rule: 'hedera/moved-hedera-package', severity: 'info', file: 'package.json', line: 3 });
    expect(finding.fix).toBe('Replace hedera-agent-kit with @hashgraph/hedera-agent-kit.');
  });

  it('points hashconnect to Hedera WalletConnect, as info', () => {
    const [finding, ...rest] = scan({ dependencies: { hashconnect: '^3.0.14' } });
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ rule: 'hedera/moved-hedera-package', severity: 'info', file: 'package.json', line: 3 });
    expect(finding.fix).toBe('Replace hashconnect with @hashgraph/hedera-wallet-connect.');
    expect(finding.message).toMatch(/shutdown for 2026/);
  });

  it('suggests the closest known name when there is an obvious one', () => {
    expect(scan({ dependencies: { 'hedera-wallet-connect': '0.0.1' } })[0].fix).toBe('Did you mean @hashgraph/hedera-wallet-connect?');
    expect(closestKnownPackage('@evil/hedera-agent-kit')).toBe('@hashgraph/hedera-agent-kit');
    expect(closestKnownPackage('hedera-agent-kit-js')).toBe('@hashgraph/hedera-agent-kit');
    expect(closestKnownPackage('hbar-utils')).toBeNull();
  });

  it('gives the finding a stable id that does not depend on its line', () => {
    const first = scan({ dependencies: { 'hedera-sdk-js': '^1.0.0' } })[0];
    const moved = scan({ dependencies: { aaa: '1.0.0', 'hedera-sdk-js': '^1.0.0' } })[0];
    expect(first.id).toMatch(/^[0-9a-f]{16}$/);
    expect(moved.line).not.toBe(first.line);
    expect(moved.id).toBe(first.id);
  });

  it('never blocks: warnings and info only', () => {
    const result = runScan(projectWith({ dependencies: { 'hedera-sdk-js': '1.0.0', 'hedera-agent-kit': '3.0.0' } }), { history: false });
    expect(result.summary.blocker).toBe(0);
  });
});
