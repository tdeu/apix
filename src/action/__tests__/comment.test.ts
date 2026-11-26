// The PR comment: one sticky comment, readable, honest about coverage

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { renderComment, MARKER } from '../comment';
import { runScan } from '../../scan';
import { DER_PRIVATE_PREFIXES } from '../../scan/rules/secrets';

const FAKE = DER_PRIVATE_PREFIXES.ED25519 + '12'.repeat(32);

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-comment-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

describe('APIX PR comment', () => {
  it('starts with the marker that makes it sticky, and lists blockers with their fix', () => {
    const body = renderComment(runScan(project({ 'src/a.ts': `const k = "${FAKE}";\n` }), { history: false }));
    expect(body.startsWith(MARKER)).toBe(true);
    expect(body).toContain('**1 blocker** must be fixed before merging');
    expect(body).toContain('| 🔴 | Private key written in the code | `src/a.ts:1` |');
    expect(body).toContain('Scanned 1 of 1 files');
    expect(body).not.toContain(FAKE);
  });

  it('says so when everything is clean', () => {
    const body = renderComment(runScan(project({ 'src/a.ts': 'export const a = 1;\n' }), { history: false }));
    expect(body).toContain('No leaked keys or known Hedera mistakes');
    expect(body).not.toContain('| Problem |');
  });

  it('flags a partial scan', () => {
    const body = renderComment(runScan(project({ 'src/big.ts': 'x'.repeat(600 * 1024) }), { history: false }));
    expect(body).toContain('**partial scan**');
  });

  it('keeps table cells on one line even when a message has pipes', () => {
    const result = runScan(project({ 'src/a.ts': `const k = "${FAKE}";\n` }), { history: false });
    result.findings[0].fix = 'a | b\nc';
    expect(renderComment(result)).toContain('a \\| b c');
  });
});
