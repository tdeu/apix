// Claude Code hooks: install idempotently next to the user's own hooks, and
// refuse edits that write keys into code

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installClaudeHooks, removeClaudeHooks, SETTINGS_PATH, HOOK_SIGNATURE } from '../hooks';
import { preToolUseVerdict, postToolUseNote, runHook } from '../hook-runner';
import { DER_PRIVATE_PREFIXES } from '../../scan/rules/secrets';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apix-hooks-'));
const FAKE_KEY = DER_PRIVATE_PREFIXES.ECDSA + 'ef'.repeat(32);
const settings = (root: string) => JSON.parse(fs.readFileSync(path.join(root, SETTINGS_PATH), 'utf8'));

describe('installing the hooks', () => {
  it('keeps the user\'s settings and hooks, and adds APIX once', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.claude'));
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: './my-lint.sh' }] };
    fs.writeFileSync(path.join(root, SETTINGS_PATH), JSON.stringify({ model: 'opus', hooks: { PreToolUse: [mine] } }));

    expect(installClaudeHooks(root)).toBe('updated');
    expect(installClaudeHooks(root)).toBe('unchanged');
    const s = settings(root);
    expect(s.model).toBe('opus');
    expect(s.hooks.PreToolUse).toHaveLength(2);
    expect(s.hooks.PreToolUse[0]).toEqual(mine);
    expect(s.hooks.PostToolUse).toHaveLength(1);
    expect(JSON.stringify(s)).not.toContain('npx apix');
    expect(s.hooks.PostToolUse[0].hooks[0].command).toBe('"${CLAUDE_PROJECT_DIR}/node_modules/.bin/apix" hook post-tool-use 2>/dev/null || true');
  });

  it('removes only APIX\'s hooks', () => {
    const root = tmp();
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: './my-lint.sh' }] };
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, SETTINGS_PATH), JSON.stringify({ hooks: { PreToolUse: [mine] } }));
    installClaudeHooks(root);
    expect(removeClaudeHooks(root)).toBe('removed');
    expect(settings(root)).toEqual({ hooks: { PreToolUse: [mine] } });
    expect(JSON.stringify(settings(root))).not.toContain(HOOK_SIGNATURE);
  });

  it('refuses to overwrite a settings file it cannot read', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, SETTINGS_PATH), '{ broken');
    expect(() => installClaudeHooks(root)).toThrow(/not valid JSON/);
    expect(fs.readFileSync(path.join(root, SETTINGS_PATH), 'utf8')).toBe('{ broken');
  });
});

describe('the gate before an edit', () => {
  it('refuses writing a private key into code', () => {
    const reason = preToolUseVerdict({ tool_name: 'Write', tool_input: { file_path: 'src/lib/client.ts', content: `const key = "${FAKE_KEY}";` } });
    expect(reason).toMatch(/writes a private key into src\/lib\/client.ts/);
    expect(reason).not.toContain(FAKE_KEY);
  });

  it('lets keys go into a local env file, but not into an example env file', () => {
    expect(preToolUseVerdict({ tool_name: 'Write', tool_input: { file_path: '.env.local', content: `HEDERA_PRIVATE_KEY=${FAKE_KEY}` } })).toBeNull();
    expect(preToolUseVerdict({ tool_name: 'Write', tool_input: { file_path: '.env.example', content: `HEDERA_PRIVATE_KEY=${FAKE_KEY}` } })).not.toBeNull();
  });

  it('refuses a secret in a browser-exposed variable, in an Edit or a MultiEdit', () => {
    // apix-ignore: planted example
    expect(preToolUseVerdict({ tool_name: 'Edit', tool_input: { file_path: 'src/a.tsx', old_string: 'x', new_string: 'process.env.NEXT_PUBLIC_OPERATOR_KEY' } })).toMatch(/public prefix/);
    // apix-ignore: planted example
    expect(preToolUseVerdict({ tool_name: 'MultiEdit', tool_input: { file_path: 'a.ts', edits: [{ new_string: 'ok' }, { new_string: 'VITE_PRIVATE_KEY' }] } })).toMatch(/public prefix/);
  });

  it('lets ordinary edits through', () => {
    expect(preToolUseVerdict({ tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', new_string: 'const key = process.env.HEDERA_PRIVATE_KEY;' } })).toBeNull();
  });

  it('answers in the JSON Claude Code expects, and stays silent on bad input', () => {
    const out = JSON.parse(runHook('pre-tool-use', JSON.stringify({ tool_input: { file_path: 'a.ts', content: `k = "${FAKE_KEY}"` } })));
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(runHook('pre-tool-use', 'not json')).toBe('');
    expect(runHook('unknown-event', '{}')).toBe('');
  });
});

describe('the note after an edit', () => {
  it('tells the agent what APIX found in the file it just changed', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { next: '16.0.0' } }));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/Mint.tsx'), `'use client';\nconst k = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY!);\n`);
    fs.writeFileSync(path.join(root, 'src/other.ts'), 'export const a = 1;\n');

    const note = postToolUseNote({ tool_input: { file_path: path.join(root, 'src/Mint.tsx') } }, root);
    expect(note).toMatch(/BLOCKER Private key used in browser code \(src\/Mint.tsx:2\)/);
    expect(postToolUseNote({ tool_input: { file_path: 'src/other.ts' } }, root)).toBeNull();
  });
});
