// src/agent-rules/__tests__/map-hook.test.ts
//
// When the agent edits apix.yaml, the PostToolUse note also runs
// `apix map validate` on it.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { postToolUseNote } from '../hook-runner';

function tmpWithMap(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-maphook-'));
  fs.writeFileSync(path.join(dir, 'apix.yaml'), body);
  return dir;
}
const edit = (file: string) => ({ tool_input: { file_path: file, new_string: '' } });

describe('postToolUseNote on apix.yaml', () => {
  it('reports validation errors for an invalid map', () => {
    const dir = tmpWithMap('apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  a: { kind: robot }\n');
    const note = postToolUseNote(edit('apix.yaml'), dir);
    expect(note).toMatch(/apix\.yaml is not valid/);
  });

  it('reports authority blockers for a valid-but-risky map', () => {
    const dir = tmpWithMap([
      'apix: 1', 'project: p', 'networks: [testnet]',
      'holders:', '  awa: { kind: person, account: { testnet: 0.0.1 } }',
      'contracts:', '  C:', '    id: { testnet: 0.0.2 }', '    admin_key: awa', '    upgrade: { by: awa }',
    ].join('\n'));
    const note = postToolUseNote(edit('apix.yaml'), dir);
    expect(note).toMatch(/authority problem/);
    expect(note).toMatch(/BLOCKER/);
  });

  it('says nothing extra for a clean map', () => {
    const dir = tmpWithMap([
      'apix: 1', 'project: p', 'networks: [testnet]',
      'holders:', '  s: { kind: service, account: { testnet: 0.0.1 } }',
    ].join('\n'));
    expect(postToolUseNote(edit('apix.yaml'), dir)).toBeNull();
  });

  it('does not run map validate for a non-map file', () => {
    const dir = tmpWithMap('apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  a: { kind: robot }\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# hi\n');
    expect(postToolUseNote(edit('README.md'), dir)).toBeNull();
  });
});
