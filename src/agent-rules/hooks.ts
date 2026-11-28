// src/agent-rules/hooks.ts
//
// Claude Code hooks for APIX, installed by `apix rules`:
// - PreToolUse (Write/Edit/MultiEdit): refuses an edit that writes a private
//   key into code or puts a secret in a browser-exposed variable. This is the
//   gate *before* the agent acts.
// - PostToolUse: scans the file the agent just changed and tells the agent
//   what APIX found, next to the tool result. Warn only.
//
// Locally the hooks fail open (a missing or broken APIX never stops the
// session); the gate that cannot be switched off is CI.
//
// Install pattern after Pawl's packages/setup (MIT): entries are recognised by
// a signature in their command, so re-running replaces APIX's own hooks and
// never touches the user's.

import * as fs from 'fs';
import * as path from 'path';

export const SETTINGS_PATH = '.claude/settings.json';
/** Every APIX hook command contains this; it is how re-runs and uninstall find them */
export const HOOK_SIGNATURE = '.bin/apix" hook ';
const MATCHER = 'Write|Edit|MultiEdit';

type HookCommand = { type: 'command'; command: string; timeout?: number };
type MatcherGroup = { matcher?: string; hooks: HookCommand[] };
type Settings = { hooks?: Record<string, MatcherGroup[]>; [key: string]: unknown };

function command(event: 'pre-tool-use' | 'post-tool-use' | 'stop' | 'session-start'): string {
  // The project's own APIX (never `npx apix`: that npm name belongs to another package)
  return `"\${CLAUDE_PROJECT_DIR}/node_modules/${HOOK_SIGNATURE}${event} 2>/dev/null || true`;
}

function isApixGroup(group: MatcherGroup): boolean {
  return (group.hooks ?? []).some(hook => typeof hook.command === 'string' && hook.command.includes(HOOK_SIGNATURE));
}

function withoutApix(settings: Settings): Settings {
  const hooks: Record<string, MatcherGroup[]> = {};
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    const kept = groups.filter(group => !isApixGroup(group));
    if (kept.length) hooks[event] = kept;
  }
  const next: Settings = { ...settings, hooks };
  if (Object.keys(hooks).length === 0) delete next.hooks;
  return next;
}

function readSettings(file: string): Settings {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as Settings;
  } catch {
    throw new Error(`${SETTINGS_PATH} is not valid JSON; fix it first, APIX will not overwrite it.`);
  }
}

export type HooksAction = 'created' | 'updated' | 'unchanged' | 'removed' | 'absent';

export function installClaudeHooks(root: string, dryRun = false): HooksAction {
  const file = path.join(root, SETTINGS_PATH);
  const existed = fs.existsSync(file);
  const before = readSettings(file);
  const base = withoutApix(before);
  const hooks = { ...(base.hooks ?? {}) };
  const pre: HookCommand[] = [{ type: 'command', command: command('pre-tool-use'), timeout: 30 }];
  hooks.PreToolUse = [
    ...(hooks.PreToolUse ?? []),
    { matcher: MATCHER, hooks: pre },
    // Bash: ask before a command runs against mainnet (same runner, different matcher)
    { matcher: 'Bash', hooks: pre },
  ];
  const post: HookCommand[] = [{ type: 'command', command: command('post-tool-use'), timeout: 60 }];
  hooks.PostToolUse = [
    ...(hooks.PostToolUse ?? []),
    { matcher: MATCHER, hooks: post },
    // Bash: record testnet/test runs in the session ledger (for the Stop hook)
    { matcher: 'Bash', hooks: post },
  ];
  // Stop: before the agent finishes, make it record the caveats it stated in chat
  hooks.Stop = [...(hooks.Stop ?? []), { hooks: [{ type: 'command', command: command('stop'), timeout: 30 }] }];
  // SessionStart: brief the agent on the decisions recorded in apix.yaml
  hooks.SessionStart = [
    ...(hooks.SessionStart ?? []),
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', command: command('session-start'), timeout: 20 }] },
  ];
  const next = { ...base, hooks };
  const content = JSON.stringify(next, null, 2) + '\n';
  if (existed && content === fs.readFileSync(file, 'utf8')) return 'unchanged';
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return existed ? 'updated' : 'created';
}

export function removeClaudeHooks(root: string, dryRun = false): HooksAction {
  const file = path.join(root, SETTINGS_PATH);
  if (!fs.existsSync(file)) return 'absent';
  const before = readSettings(file);
  const after = withoutApix(before);
  if (JSON.stringify(after) === JSON.stringify(before)) return 'absent';
  if (!dryRun) fs.writeFileSync(file, JSON.stringify(after, null, 2) + '\n');
  return 'removed';
}
