// `apix rules`: writes the checklist without touching the user's own content

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mergeSection, writeRules, defaultTargets, BEGIN_MARKER, END_MARKER } from '../rules-file';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apix-rules-'));

describe('apix rules', () => {
  it('creates AGENTS.md when there is none', () => {
    const root = tmp();
    expect(writeRules(root)).toEqual([{ file: 'AGENTS.md', action: 'created' }]);
    const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    expect(text).toContain(BEGIN_MARKER);
    expect(text).toContain('Web3 production rules');
  });

  it('keeps the user content and appends the section once', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# My project\n\nUse pnpm.\n');
    expect(defaultTargets(root)).toEqual(['AGENTS.md', 'CLAUDE.md']);
    writeRules(root);
    const first = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
    expect(first.startsWith('# My project\n\nUse pnpm.\n')).toBe(true);

    expect(writeRules(root).map(c => c.action)).toEqual(['unchanged', 'unchanged']);
    expect(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8')).toBe(first);
  });

  it('replaces an outdated section in place and leaves text around it', () => {
    const before = `# Top\n\n${BEGIN_MARKER} v0 -->\nold rules\n${END_MARKER}\n\n## Bottom\n`;
    const { content, action } = mergeSection(before);
    expect(action).toBe('updated');
    expect(content).not.toContain('old rules');
    expect(content.startsWith('# Top\n\n')).toBe(true);
    expect(content.endsWith('\n## Bottom\n')).toBe(true);
  });

  it('writes a Cursor rule when the project uses Cursor', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.cursor'));
    writeRules(root);
    const rule = fs.readFileSync(path.join(root, '.cursor/rules/apix.mdc'), 'utf8');
    expect(rule).toContain('alwaysApply: true');
  });

  it('writes nothing in dry-run mode', () => {
    const root = tmp();
    expect(writeRules(root, undefined, true)).toEqual([{ file: 'AGENTS.md', action: 'created' }]);
    expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
  });
});
