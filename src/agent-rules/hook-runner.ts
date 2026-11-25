// src/agent-rules/hook-runner.ts
//
// What runs inside the Claude Code hooks (`apix hook pre-tool-use` and
// `apix hook post-tool-use`). Input is the hook JSON on stdin; output is the
// JSON Claude Code reads on stdout. Never throws: on any problem the edit
// goes ahead (fail open locally; CI is the gate that cannot be bypassed).

import * as path from 'path';
import { DER_PRIVATE_KEY, RAW_KEY_ASSIGNMENT, exposedSecretVariable } from '../scan/rules/secrets';
import { runScan } from '../scan';

export interface HookInput {
  hook_event_name?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    content?: string;
    old_string?: string;
    new_string?: string;
    edits?: Array<{ new_string?: string }>;
  };
}

/** The text an edit is about to write */
function writtenText(input: HookInput): string {
  const tool = input.tool_input ?? {};
  return [tool.content, tool.new_string, ...(tool.edits ?? []).map(e => e.new_string)].filter((t): t is string => typeof t === 'string').join('\n');
}

/** Local env files are where keys belong; example/template env files are not */
function isPrivateEnvFile(filePath: string): boolean {
  const base = path.basename(filePath);
  return base.startsWith('.env') && !/\.(example|sample|template|dist)$/.test(base);
}

/** Returns the reason to refuse the edit, or null to let it through */
export function preToolUseVerdict(input: HookInput): string | null {
  const filePath = input.tool_input?.file_path ?? '';
  const text = writtenText(input);
  if (!text) return null;

  const publicSecret = text.match(new RegExp(exposedSecretVariable.source));
  if (publicSecret) {
    return `APIX blocked this edit: ${publicSecret[0]} uses a public prefix, so its value would ship to every visitor's browser. ` +
      'Use a name without the public prefix and read it only in server code (API route or server action).';
  }
  if (!isPrivateEnvFile(filePath) && (DER_PRIVATE_KEY.test(text) || RAW_KEY_ASSIGNMENT.test(text))) {
    return `APIX blocked this edit: it writes a private key into ${filePath || 'a file'}. ` +
      'Keys belong in a server-side environment variable (.env.local, never committed) or a key store; read them with process.env in server code.';
  }
  return null;
}

/** Findings in the file the agent just changed, as a note for the agent, or null */
export function postToolUseNote(input: HookInput, root: string): string | null {
  const filePath = input.tool_input?.file_path;
  if (!filePath) return null;
  const rel = path.relative(root, path.resolve(root, filePath)).split(path.sep).join('/');
  if (rel.startsWith('..')) return null;
  const result = runScan(root, { history: false });
  const mine = result.findings.filter(f => f.file === rel && f.severity !== 'info');
  if (mine.length === 0) return null;
  const lines = mine.slice(0, 5).map(f => `- ${f.severity.toUpperCase()} ${f.title} (${rel}:${f.line ?? '?'}): ${f.fix}`);
  if (mine.length > 5) lines.push(`- …and ${mine.length - 5} more: run \`apix scan\`.`);
  return [`APIX found ${mine.length} problem${mine.length === 1 ? '' : 's'} in the file you just changed. Fix blockers before continuing; do not silence them with apix-ignore.`, ...lines].join('\n');
}

export function runHook(event: string, stdin: string, env: NodeJS.ProcessEnv = process.env): string {
  let input: HookInput;
  try {
    input = JSON.parse(stdin || '{}');
  } catch {
    return '';
  }
  const root = env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  try {
    if (event === 'pre-tool-use') {
      const reason = preToolUseVerdict(input);
      return reason ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) : '';
    }
    if (event === 'post-tool-use') {
      const note = postToolUseNote(input, root);
      return note ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } }) : '';
    }
  } catch {
    // Fail open: a broken check must not stop the agent locally
  }
  return '';
}
