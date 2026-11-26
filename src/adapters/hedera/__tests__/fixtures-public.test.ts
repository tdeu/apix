// The fixtures folder is allow-listed in .gitleaks.toml because mirror node
// responses contain public keys. This test keeps that allow-list honest: no
// private key may ever land there.

import * as fs from 'fs';
import * as path from 'path';
import { DER_PRIVATE_KEY, RAW_KEY_ASSIGNMENT } from '../../../scan/rules/secrets';

const dir = path.join(__dirname, '..', '__fixtures__');

describe('mirror node fixtures', () => {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));

  it('exist (so this guard is not vacuous)', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)('%s holds no private key material', file => {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    expect(DER_PRIVATE_KEY.test(text)).toBe(false);
    expect(RAW_KEY_ASSIGNMENT.test(text)).toBe(false);
    expect(text).not.toMatch(/private/i);
  });
});
