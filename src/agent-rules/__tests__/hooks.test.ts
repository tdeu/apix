// Claude Code hooks: install idempotently next to the user's own hooks, and
// refuse edits that write keys into code

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installClaudeHooks, removeClaudeHooks, SETTINGS_PATH, HOOK_SIGNATURE } from '../hooks';
import { preToolUseVerdict, preToolUseDecision, postToolUseNote, recordLedger, stopDecision, runHook } from '../hook-runner';
import { execFileSync } from 'child_process';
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
    expect(s.hooks.PostToolUse).toHaveLength(2); // APIX Write|Edit|MultiEdit, APIX Bash (session ledger)
    expect(s.hooks.PostToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(['Write|Edit|MultiEdit', 'Bash']);
    expect(s.hooks.Stop).toHaveLength(1); // the APIX Stop hook (record caveats before finishing)
    expect(s.hooks.Stop[0].hooks[0].command).toContain('hook stop');
    expect(s.hooks.SessionStart).toHaveLength(1); // the APIX session-start brief
    expect(s.hooks.SessionStart[0].matcher).toBe('startup|resume|clear|compact');
    expect(s.hooks.SessionStart[0].hooks[0].command).toContain('hook session-start');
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

describe('the gate before an edit: generic secrets (APIX-79, part 3)', () => {
  // Built by concatenation so this file never holds a literal token
  const body = (n: number) => 'aB3dE5fG7h'.repeat(Math.ceil(n / 10)).slice(0, n);
  const pemBody = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
  const SECRETS: Array<[string, string]> = [
    ['AWS access key ID', 'AKIA' + 'Q7R2T9W4Y6U1I3O5'],
    ['AWS access key ID', 'ASIA' + 'Q7R2T9W4Y6U1I3O5'],
    ['Stripe live secret key', 'sk_' + 'live_' + body(24)],
    ['Stripe live restricted key', 'rk_' + 'live_' + body(24)],
    ['GitHub token', 'ghp' + '_' + body(36)],
    ['GitHub token', 'gho' + '_' + body(36)],
    ['GitHub token', 'ghu' + '_' + body(36)],
    ['GitHub token', 'ghs' + '_' + body(36)],
    ['GitHub token', 'ghr' + '_' + body(36)],
    ['GitHub token', 'github' + '_pat_' + body(22) + '_' + body(59)],
    ['Slack token', 'xoxb' + '-123456789012-1234567890123-' + body(24)],
    ['Slack token', 'xoxp' + '-123456789012-1234567890123-' + body(24)],
    ['Slack token', 'xoxa' + '-2-' + body(40)],
    ['Slack token', 'xoxr' + '-1-' + body(40)],
    ['Slack token', 'xoxs' + '-123456789012-' + body(40)],
    ['Anthropic API key', 'sk-' + 'ant-api03-' + body(93)],
    ['OpenAI API key', 'sk-' + 'proj-' + body(120)],
    ['Google API key', 'AI' + 'za' + body(35)],
    ['PEM private key', '-----BEGIN ' + 'PRIVATE KEY-----\n' + pemBody + '\n-----END PRIVATE KEY-----'],
    ['PEM private key', '-----BEGIN RSA ' + 'PRIVATE KEY-----\r\n' + pemBody],
    ['database URL with a password', 'postgres' + '://app:' + 'Zq81vLmx0Pw@db.prod.example.net:5432/app'],
    ['database URL with a password', 'postgresql' + '://app:' + 'Zq81vLmx0Pw@db.internal/app'],
    ['database URL with a password', 'mysql' + '://root:' + 'Zq81vLmx0Pw@10.0.0.4/app'],
    ['database URL with a password', 'mongodb+srv' + '://app:' + 'Zq81vLmx0Pw@cluster0.abcde.mongodb.net/app'],
    ['database URL with a password', 'mongodb' + '://app:' + 'Zq81vLmx0Pw@mongo:27017'],
    ['database URL with a password', 'redis' + '://:' + 'Zq81vLmx0Pw@cache.internal:6379'],
    ['database URL with a password', 'amqp' + '://app:' + 'Zq81vLmx0Pw@rabbit.internal'],
  ];
  const write = (file_path: string, content: string) => preToolUseVerdict({ tool_name: 'Write', tool_input: { file_path, content } });

  it.each(SECRETS)('refuses a %s written into code', (name, value) => {
    const reason = write('src/lib/client.ts', `const value = ${JSON.stringify(value)};`);
    expect(reason).toContain(`it writes ${/^[AEIOU]/i.test(name) ? 'an' : 'a'} ${name} (`);
    expect(reason).toContain('into src/lib/client.ts');
    expect(reason).toContain('Secrets belong in a server-side environment variable (.env.local, never committed) or a secret store');
  });

  it.each(SECRETS)('never shows more than 6 characters of a %s', (_name, value) => {
    const out = runHook('pre-tool-use', JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'a.ts', content: `x = ${JSON.stringify(value)}` } }));
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe('deny');
    // No 7-character slice of the secret appears in the answer
    for (let i = 0; i + 7 <= value.length; i++) expect(out).not.toContain(value.slice(i, i + 7));
    expect(out).toContain(`(${value.slice(0, 6)}…)`);
  });

  it('refuses a private key inside a JSON service account', () => {
    const json = JSON.stringify({ type: 'service_account', private_key: '-----BEGIN ' + 'PRIVATE KEY-----\n' + pemBody + '\n-----END PRIVATE KEY-----\n' });
    expect(write('config/service-account.json', json)).toMatch(/writes a PEM private key \(.{6}…\) into config\/service-account.json/);
  });

  it.each(SECRETS)('lets a %s go where a Hedera key may go (a local env file)', (_name, value) => {
    expect(write('.env.local', `SECRET=${JSON.stringify(value)}`)).toBeNull();
    expect(write('.env', `SECRET=${JSON.stringify(value)}`)).toBeNull();
  });

  it('still refuses them in an example env file, like a Hedera key', () => {
    expect(write('.env.example', `AWS_ACCESS_KEY_ID=${SECRETS[0][1]}`)).toMatch(/AWS access key ID/);
  });

  it('lets database URLs with a placeholder password through', () => {
    for (const pw of ['password', 'pass', 'changeme', 'PASSWORD', '<password>', '${DB_PASSWORD}', '$DB_PASSWORD', '****', '']) {
      expect(write('src/db.ts', `const url = "postgres://app:${pw}@db.prod.example.net/app";`)).toBeNull();
    }
    expect(write('src/db.ts', 'const url = "postgres://app@db.prod.example.net/app";')).toBeNull(); // no password at all
  });

  it('lets a localhost database URL through in a test or example file, not in app code', () => {
    const local = 'postgres' + '://app:Zq81vLmx0Pw@localhost:5432/app';
    const loopback = 'mysql' + '://app:Zq81vLmx0Pw@127.0.0.1/app';
    for (const file of ['src/__tests__/db.test.ts', 'test/db.ts', 'src/db.spec.ts', '.env.example', 'examples/basic/db.ts', 'docker-compose.example.yml']) {
      expect(write(file, `url = "${local}"`)).toBeNull();
      expect(write(file, `url = "${loopback}"`)).toBeNull();
    }
    expect(write('src/db.ts', `url = "${local}"`)).toMatch(/database URL with a password/);
    // A remote host in a test file is still refused
    expect(write('src/__tests__/db.test.ts', 'url = "postgres' + '://app:Zq81vLmx0Pw@db.prod.example.net/app"')).toMatch(/database URL/);
  });

  it('lets strings that only start like a prefix through', () => {
    const harmless = [
      'const k = "sk_' + 'test_' + body(24) + '";', // Stripe test key, not live
      'const prefix = "AKIA";',
      'if (id.startsWith("AKIA")) {}',
      'const k = "AKIA' + 'IOSFODNN7EXAMPLE";', // AWS documentation key
      'const k = "sk_' + 'live_";',
      'const t = "ghp_' + 'yourtokenhere";',
      'const t = "xoxb-your-slack-bot-token-goes-here";',
      'const k = "sk-' + 'ant-your-key-here";',
      'const k = "sk-' + 'proj-...";',
      'const k = "AIza' + 'Sy...";',
      'if (pem.startsWith("-----BEGIN ' + 'PRIVATE KEY-----")) {}',
      'const docs = "postgres://user:password@host:5432/db";',
      'const re = /redis:\\/\\/[^@]+@/;',
      'const key = process.env.STRIPE_SECRET_KEY;',
    ];
    for (const content of harmless) expect(write('src/lib/client.ts', content)).toBeNull();
  });
});

describe('the hard stop: ask before an irreversible token decision', () => {
  const CREATE = (sym: string, dec: number, extra = '') =>
    // apix-ignore: test fixture that creates tokens on purpose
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

describe('the Stop hook: record caveats before finishing', () => {
  let sid = 0;
  // A fresh session id per test so ledgers never collide
  const session = () => `sess-${Date.now()}-${sid++}`;
  const SOL_PAYABLE = `contract Market { function buy() external payable { require(msg.value > 0); } }\n`;
  const SOL_PLAIN = `contract Lib { function add(uint a) external pure returns (uint) { return a + 1; } }\n`;

  // simulate a PostToolUse edit of `rel` with `content` in this session
  const edited = (root: string, session_id: string, rel: string, content: string) => {
    fs.writeFileSync(path.join(root, rel), content);
    recordLedger({ session_id, tool_name: 'Write', tool_input: { file_path: rel } }, root);
  };
  const stop = (root: string, session_id: string, last: string, over = {}) =>
    stopDecision({ session_id, last_assistant_message: last, ...over }, root);

  it('blocks and quotes a caveat the agent stated after a sensitive edit', () => {
    const root = tmp();
    const s = session();
    edited(root, s, 'Market.sol', SOL_PAYABLE);
    const reason = stop(root, s, 'Done. This only works for the contract owner.');
    expect(reason).toMatch(/before finishing, record these caveats/);
    expect(reason).toContain('This only works for the contract owner.');
  });

  it('does not block a second time (stop_hook_active)', () => {
    const root = tmp();
    const s = session();
    edited(root, s, 'Market.sol', SOL_PAYABLE);
    expect(stop(root, s, 'This only works for the contract owner.', { stop_hook_active: true })).toBeNull();
  });

  it('does not block when no sensitive file was edited', () => {
    const root = tmp();
    const s = session();
    edited(root, s, 'README.md', '# docs\n');
    expect(stop(root, s, 'This only works for the contract owner. I have not tested it.')).toBeNull();
  });

  it('adds the derived verification caveat when payable Solidity changed without a testnet run', () => {
    const root = tmp();
    const s = session();
    edited(root, s, 'Market.sol', SOL_PAYABLE);
    const reason = stop(root, s, 'All done, looks good.') ?? '';
    expect(reason).toMatch(/not verified on-chain/);
    expect(reason).not.toMatch(/only works/);
  });

  it('does not add the derived caveat when a testnet command ran', () => {
    const root = tmp();
    const s = session();
    edited(root, s, 'Market.sol', SOL_PAYABLE);
    recordLedger({ session_id: s, tool_name: 'Bash', tool_input: { command: 'npx hardhat test --network testnet' } }, root);
    expect(stop(root, s, 'All done, looks good.')).toBeNull();
  });

  it('ignores caveat wording inside a code block', () => {
    const root = tmp();
    const s = session();
    edited(root, s, 'Market.sol', SOL_PAYABLE); // payable → derived caveat will fire
    const reason = stop(root, s, 'Here is the snippet:\n```solidity\n// this only works for the owner\n```\nDone.') ?? '';
    expect(reason).not.toContain('this only works for the owner');
    expect(reason).toMatch(/not verified on-chain/); // the derived line still fires
  });

  it('falls back to git diff for the edited set when session_id is missing', () => {
    const root = tmp();
    execFileSync('git', ['-c', 'user.email=t@a.dev', '-c', 'user.name=t', 'init', '-q'], { cwd: root });
    fs.writeFileSync(path.join(root, 'Market.sol'), SOL_PLAIN); // tracked, non-payable
    execFileSync('git', ['-c', 'user.email=t@a.dev', '-c', 'user.name=t', 'add', '-A'], { cwd: root });
    execFileSync('git', ['-c', 'user.email=t@a.dev', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: root });
    fs.writeFileSync(path.join(root, 'Market.sol'), SOL_PAYABLE); // now changed (git diff sees it)
    const reason = stopDecision({ last_assistant_message: 'This only works for the owner.' }, root); // no session_id
    expect(reason).toContain('This only works for the owner.');
  });

  it('makes no decision on malformed input', () => {
    expect(runHook('stop', 'not json')).toBe('');
  });

  it('emits the Stop block JSON Claude Code expects', () => {
    const root = tmp();
    const s = session();
    edited(root, s, 'Market.sol', SOL_PAYABLE);
    const out = JSON.parse(runHook('stop', JSON.stringify({ session_id: s, last_assistant_message: 'This only works for the contract owner.' }), { CLAUDE_PROJECT_DIR: root } as NodeJS.ProcessEnv));
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('This only works for the contract owner.');
  });
});

describe('the session-start brief hook', () => {
  it('emits the SessionStart additionalContext JSON, and nothing on malformed input', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'apix.yaml'), 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  op: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  REWARD:\n    id: { testnet: 0.0.2 }\n    decimals: 6\n');
    const out = JSON.parse(runHook('session-start', JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact' }), { CLAUDE_PROJECT_DIR: root } as NodeJS.ProcessEnv));
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'SessionStart' });
    expect(out.hookSpecificOutput.additionalContext).toContain('REWARD');
    expect(runHook('session-start', 'not json')).toBe('');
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
