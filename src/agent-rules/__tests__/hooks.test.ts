// Claude Code hooks: install idempotently next to the user's own hooks, and
// refuse edits that write keys into code

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installClaudeHooks, removeClaudeHooks, SETTINGS_PATH, HOOK_SIGNATURE } from '../hooks';
import { preToolUseVerdict, preToolUseDecision, postToolUseNote, runHook } from '../hook-runner';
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
    expect(installClaudeHooks(root)).toBe('unchanged'); // idempotent: the Bash group is added once
    const s = settings(root);
    expect(s.model).toBe('opus');
    expect(s.hooks.PreToolUse).toHaveLength(3); // the user's, APIX Write|Edit|MultiEdit, APIX Bash
    expect(s.hooks.PreToolUse[0]).toEqual(mine);
    expect(s.hooks.PreToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(['Bash', 'Write|Edit|MultiEdit', 'Bash']);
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

describe('the hard stop: ask before an irreversible token decision', () => {
  const CREATE = (sym: string, dec: number, extra = '') =>
    `import { TokenCreateTransaction } from '@hiero-ledger/sdk';\nconst tx = new TokenCreateTransaction().setTokenSymbol("${sym}").setDecimals(${dec})${extra};\n`;
  const withMap = (root: string, body: string) => fs.writeFileSync(path.join(root, 'apix.yaml'), body);
  const REWARD_6 = `apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  op: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  REWARD:\n    id: { testnet: 0.0.2 }\n    symbol: REWARD\n    decimals: 6\n`;

  it('asks when a new file creates a token with values the map does not record', () => {
    const root = tmp();
    const reason = preToolUseDecision({ tool_name: 'Write', tool_input: { file_path: 'scripts/create.ts', content: CREATE('REWARD', 6) } }, root);
    expect(reason).toMatch(/creates token REWARD/);
    expect(reason).toMatch(/decimals 6/);
    expect(reason).toMatch(/apix map schema/); // no map: points at the schema
  });

  it('does not ask when the map already records those values (prior approval)', () => {
    const root = tmp();
    withMap(root, REWARD_6);
    expect(preToolUseDecision({ tool_name: 'Write', tool_input: { file_path: 'scripts/create.ts', content: CREATE('REWARD', 6) } }, root)).toBeNull();
  });

  it('asks with the contradiction wording when an edit changes a value the map fixes', () => {
    const root = tmp();
    withMap(root, REWARD_6);
    fs.writeFileSync(path.join(root, 'create.ts'), CREATE('REWARD', 6));
    const reason = preToolUseDecision({ tool_name: 'Edit', tool_input: { file_path: 'create.ts', old_string: 'setDecimals(6)', new_string: 'setDecimals(0)' } }, root);
    expect(reason).toMatch(/apix.yaml records REWARD decimals 6; this edit sets decimals 0/);
    expect(reason).toMatch(/fixed when a token is created/);
    expect(reason).toMatch(/update apix.yaml in the same commit/);
  });

  it('names the recorded token (the rename question) when the created symbol is not in the map', () => {
    const root = tmp();
    withMap(root, REWARD_6);
    const reason = preToolUseDecision({ tool_name: 'Write', tool_input: { file_path: 'scripts/create.ts', content: CREATE('RWD', 0) } }, root) ?? '';
    expect(reason).toMatch(/creates token RWD/);
    expect(reason).toMatch(/REWARD/);
    expect(reason).toMatch(/decimals 6/); // REWARD's recorded value
    expect(reason).toMatch(/replace/);
    expect(reason.length).toBeLessThanOrEqual(400);
  });

  it('lists every recorded token (up to the cap) when the new symbol matches none', () => {
    const root = tmp();
    const twoTokens = `apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  op: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  REWARD:\n    id: { testnet: 0.0.2 }\n    symbol: REWARD\n    decimals: 6\n  CREDIT:\n    id: { testnet: 0.0.3 }\n    symbol: CREDIT\n    decimals: 2\n`;
    withMap(root, twoTokens);
    const reason = preToolUseDecision({ tool_name: 'Write', tool_input: { file_path: 'scripts/create.ts', content: CREATE('LOYAL', 0) } }, root) ?? '';
    expect(reason).toMatch(/REWARD/);
    expect(reason).toMatch(/CREDIT/);
    expect(reason.length).toBeLessThanOrEqual(400);
  });

  it('keeps the generic wording when there is no map', () => {
    const root = tmp();
    const reason = preToolUseDecision({ tool_name: 'Write', tool_input: { file_path: 'scripts/create.ts', content: CREATE('RWD', 0) } }, root) ?? '';
    expect(reason).toMatch(/creates token RWD/);
    expect(reason).not.toMatch(/replace/);
    expect(reason).toMatch(/apix map schema/);
  });

  it('does not ask when an edit only changes a comment in a token-creating file', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'create.ts'), `// note\n${CREATE('REWARD', 6)}`);
    expect(preToolUseDecision({ tool_name: 'Edit', tool_input: { file_path: 'create.ts', old_string: '// note', new_string: '// updated note' } }, root)).toBeNull();
  });

  it('asks when an edit adds a key setter to an existing creation', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'create.ts'), CREATE('REWARD', 6));
    const reason = preToolUseDecision({ tool_name: 'Edit', tool_input: { file_path: 'create.ts', old_string: '.setDecimals(6)', new_string: '.setDecimals(6).setSupplyKey(operatorKey)' } }, root);
    expect(reason).toMatch(/supply key/);
  });

  it('deny (secret) wins over ask: runHook denies a key even in a token-creating edit', () => {
    const key = DER_PRIVATE_PREFIXES.ECDSA + 'ab'.repeat(32);
    const out = JSON.parse(runHook('pre-tool-use', JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'create.ts', content: `${CREATE('REWARD', 6)}const k = "${key}";\n` } })));
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(JSON.stringify(out)).not.toContain(key);
  });

  it('asks before a mainnet command, not testnet, not a plain echo', () => {
    const root = tmp();
    expect(preToolUseDecision({ tool_name: 'Bash', tool_input: { command: 'npx hardhat run scripts/deploy.ts --network mainnet' } }, root)).toMatch(/targets mainnet/);
    expect(preToolUseDecision({ tool_name: 'Bash', tool_input: { command: 'npx hardhat run scripts/deploy.ts --network testnet' } }, root)).toBeNull();
    expect(preToolUseDecision({ tool_name: 'Bash', tool_input: { command: 'echo mainnet' } }, root)).toBeNull();
  });

  it('makes no decision on an unapplicable edit or malformed input (fail open)', () => {
    const root = tmp();
    // old_string not in the (missing) file → cannot apply → no decision
    expect(preToolUseDecision({ tool_name: 'Edit', tool_input: { file_path: 'nope.ts', old_string: 'x', new_string: 'y' } }, root)).toBeNull();
    expect(runHook('pre-tool-use', 'not json')).toBe('');
  });

  it('emits "ask" in the JSON Claude Code expects', () => {
    const root = tmp();
    const out = JSON.parse(runHook('pre-tool-use', JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'create.ts', content: CREATE('REWARD', 6) } }), { CLAUDE_PROJECT_DIR: root } as NodeJS.ProcessEnv));
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'ask' });
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/creates token REWARD/);
  });

  it('PostToolUse hands over the exact apix.yaml lines to record', () => {
    const root = tmp();
    const input = { tool_name: 'Write', tool_input: { file_path: 'create.ts', content: CREATE('REWARD', 6) } };
    preToolUseDecision(input, root); // writes the record note for PostToolUse
    fs.writeFileSync(path.join(root, 'create.ts'), input.tool_input.content); // the edit is applied
    const note = postToolUseNote(input, root);
    expect(note).toMatch(/Record this decision in apix.yaml now/);
    expect(note).toContain('tokens:\n  REWARD:');
    expect(note).toMatch(/decimals: 6/);
  });

  it('PostToolUse points at the recorded token when the edit creates a different one', () => {
    const root = tmp();
    withMap(root, REWARD_6);
    const input = { tool_name: 'Write', tool_input: { file_path: 'create.ts', content: CREATE('RWD', 0) } };
    preToolUseDecision(input, root);
    fs.writeFileSync(path.join(root, 'create.ts'), input.tool_input.content);
    const note = postToolUseNote(input, root) ?? '';
    expect(note).toMatch(/apix.yaml also records REWARD; if RWD replaces it, remove or update that entry\./);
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
