// `apix rules`: writes the checklist without touching the user's own content

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mergeSection, writeRules, defaultTargets, hederaDocsTip, HEDERA_DOCS_TIP, BEGIN_MARKER, END_MARKER } from '../rules-file';
import { RULES_VERSION } from '../checklist';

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

  it('replaces an existing older block in place with the current version and leaves text around it untouched', () => {
    const before = `# Top\n\n${BEGIN_MARKER} v1 -->\nold rules\n${END_MARKER}\n\n## Bottom\n`;
    const { content, action } = mergeSection(before);
    expect(action).toBe('updated');
    expect(content).not.toContain('old rules');
    // only the APIX block changed; content outside the markers is untouched
    expect(content.startsWith('# Top\n\n')).toBe(true);
    expect(content.endsWith('\n## Bottom\n')).toBe(true);
    // the replacement carries the current (corrected) guidance
    expect(content).toContain(`${BEGIN_MARKER} v${RULES_VERSION} -->`);
    expect(RULES_VERSION).toBeGreaterThanOrEqual(2);
    expect(content).toContain('### Decisions');
    expect(content).toContain('tinybars');
    expect(content).not.toContain('18 in the EVM');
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

describe('apix rules for Gemini CLI (APIX-89)', () => {
  it('writes the block into an existing GEMINI.md, keeping the user content', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'GEMINI.md'), '# Gemini notes\n\nPrefer small diffs.\n');
    expect(defaultTargets(root)).toEqual(['AGENTS.md', 'GEMINI.md']);
    expect(writeRules(root)).toEqual([
      { file: 'AGENTS.md', action: 'created' },
      { file: 'GEMINI.md', action: 'added-section' },
    ]);
    const text = fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf8');
    expect(text.startsWith('# Gemini notes\n\nPrefer small diffs.\n')).toBe(true);
    expect(text).toContain(`${BEGIN_MARKER} v${RULES_VERSION} -->`);
    // same managed block as AGENTS.md
    expect(text.endsWith(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'))).toBe(true);
  });

  it('creates GEMINI.md when the project only has a .gemini/ folder', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.gemini'));
    expect(writeRules(root)).toEqual([
      { file: 'AGENTS.md', action: 'created' },
      { file: 'GEMINI.md', action: 'created' },
    ]);
    expect(fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf8')).toContain(`${BEGIN_MARKER} v${RULES_VERSION} -->`);
  });

  it('does not create GEMINI.md in a project with no sign of Gemini', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Claude\n');
    fs.mkdirSync(path.join(root, '.cursor'));
    expect(defaultTargets(root)).not.toContain('GEMINI.md');
    writeRules(root);
    expect(fs.existsSync(path.join(root, 'GEMINI.md'))).toBe(false);
  });

  it('is idempotent: a rerun changes nothing and never duplicates the block', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.gemini'));
    fs.writeFileSync(path.join(root, 'GEMINI.md'), 'Intro\n');
    writeRules(root);
    const first = fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf8');
    expect(writeRules(root).map(c => c.action)).toEqual(['unchanged', 'unchanged']);
    const second = fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf8');
    expect(second).toBe(first);
    expect(second.split(BEGIN_MARKER).length - 1).toBe(1);
  });

  it('updates an older block in GEMINI.md in place and leaves text around it untouched', () => {
    const root = tmp();
    const before = `# Top\n\n${BEGIN_MARKER} v1 -->\nold rules\n${END_MARKER}\n\n## Bottom\n`;
    fs.writeFileSync(path.join(root, 'GEMINI.md'), before);
    const changes = writeRules(root);
    expect(changes).toContainEqual({ file: 'GEMINI.md', action: 'updated' });
    const after = fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf8');
    expect(after).not.toContain('old rules');
    expect(after.startsWith('# Top\n\n')).toBe(true);
    expect(after.endsWith('\n## Bottom\n')).toBe(true);
    expect(after.split(BEGIN_MARKER).length - 1).toBe(1);
  });
});

describe('hedera-docs MCP tip (APIX-76)', () => {
  it('returns the tip when there is no MCP config at all', () => {
    const root = tmp();
    expect(hederaDocsTip(root)).toBe(HEDERA_DOCS_TIP);
    expect(HEDERA_DOCS_TIP).toContain('hedera-docs');
    expect(HEDERA_DOCS_TIP).toContain('https://docs.hedera.com/mcp');
  });

  it('returns the tip when .mcp.json configures other servers but not hedera-docs', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { apix: { command: 'npx' } } }));
    expect(hederaDocsTip(root)).toBe(HEDERA_DOCS_TIP);
  });

  it('suppresses the tip when .mcp.json configures hedera-docs', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { 'hedera-docs': { url: 'https://docs.hedera.com/mcp' } } }));
    expect(hederaDocsTip(root)).toBeNull();
  });

  it('suppresses the tip when .cursor/mcp.json configures hedera-docs', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.cursor'));
    fs.writeFileSync(path.join(root, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { 'hedera-docs': { url: 'https://docs.hedera.com/mcp' } } }));
    expect(hederaDocsTip(root)).toBeNull();
  });

  it('returns the tip (best effort) when .mcp.json is unparseable', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, '.mcp.json'), '{ not valid json');
    expect(hederaDocsTip(root)).toBe(HEDERA_DOCS_TIP);
  });

  it('never writes or creates a config file while detecting', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { apix: {} } }));
    const before = fs.readFileSync(path.join(root, '.mcp.json'), 'utf8');
    hederaDocsTip(root);
    expect(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(root, '.cursor/mcp.json'))).toBe(false);
    expect(fs.readdirSync(root).sort()).toEqual(['.mcp.json']);
  });
});
