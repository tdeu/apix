// src/agent-rules/generic-secrets.ts
//
// High-confidence generic secrets for the PreToolUse gate (APIX-79, part 3):
// only values with a recognisable prefix and shape, so a match is almost
// always a real credential. No entropy guessing.

import * as path from 'path';
import { isTestPath } from '../scan/files';
import { isExampleEnv } from '../scan/rules/secrets';

export interface GenericSecret {
  /** Name used in the message: "it writes a <name> into <file>" */
  name: string;
  /** The matched value (callers must mask it before showing it) */
  value: string;
}

interface SecretPattern {
  name: string;
  pattern: RegExp;
  /** Return false to ignore a match (an obvious placeholder) */
  accept?: (match: RegExpExecArray, filePath: string) => boolean;
}

// Characters allowed in a token body, and a guard so a match is not part of a longer word
const END = '(?![A-Za-z0-9_-])';
const START = '(?<![A-Za-z0-9_-])';

// Database URL: scheme://user:password@host (user may be empty, as in redis://:pw@host)
const DB_URL = /(?<![A-Za-z0-9+.-])(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/([^:/?#@\s'"`]*):([^/?#@\s'"`]*)@([^/?#:\s'"`]+)/g;
const DB_PLACEHOLDER = /^(?:password|pass|changeme|<[^>]*>|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\*+)?$/i;
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1)$/i;

/** A test file, an example env file, or a file under an examples/ folder or named *.example.* */
function isTestOrExample(filePath: string): boolean {
  const rel = filePath.split(path.sep).join('/');
  const base = path.basename(rel);
  return isTestPath(rel) || isExampleEnv(base) || /(^|\/)examples?\//.test(rel) || /\.(?:example|sample|template)(?:\.|$)/.test(base);
}

const PATTERNS: SecretPattern[] = [
  {
    name: 'AWS access key ID',
    pattern: new RegExp(`${START}(?:AKIA|ASIA)[0-9A-Z]{16}${END}`, 'g'),
    // AWS's own documentation keys end in EXAMPLE (AKIAIOSFODNN7EXAMPLE)
    accept: m => !m[0].endsWith('EXAMPLE'),
  },
  { name: 'Stripe live secret key', pattern: new RegExp(`${START}sk_live_[0-9A-Za-z]{20,}${END}`, 'g') },
  { name: 'Stripe live restricted key', pattern: new RegExp(`${START}rk_live_[0-9A-Za-z]{20,}${END}`, 'g') },
  { name: 'GitHub token', pattern: new RegExp(`${START}gh[pousr]_[0-9A-Za-z]{36}${END}`, 'g') },
  { name: 'GitHub token', pattern: new RegExp(`${START}github_pat_[0-9A-Za-z]{22}_[0-9A-Za-z]{59}${END}`, 'g') },
  { name: 'Slack token', pattern: new RegExp(`${START}xox[bpars]-\\d+-[0-9A-Za-z-]{20,}${END}`, 'g') },
  { name: 'Anthropic API key', pattern: new RegExp(`${START}sk-ant-[a-z]+\\d*-[0-9A-Za-z_-]{40,}${END}`, 'g') },
  { name: 'OpenAI API key', pattern: new RegExp(`${START}sk-proj-[0-9A-Za-z_-]{40,}${END}`, 'g') },
  { name: 'Google API key', pattern: new RegExp(`${START}AIza[0-9A-Za-z_-]{35}${END}`, 'g') },
  {
    // A header followed by key material: raw newlines, or "\n" escapes inside a JSON service account
    name: 'PEM private key',
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\\r|\\n|\s)+[A-Za-z0-9+/=]{40,}/g,
  },
  {
    name: 'database URL with a password',
    pattern: DB_URL,
    accept: (m, filePath) => {
      const password = m[3];
      if (DB_PLACEHOLDER.test(password)) return false;
      if (LOCAL_HOST.test(m[4]) && isTestOrExample(filePath)) return false;
      return true;
    },
  },
];

/** The first high-confidence secret in `text`, or null */
export function findGenericSecret(text: string, filePath: string): GenericSecret | null {
  for (const { name, pattern, accept } of PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      if (!accept || accept(m, filePath)) return { name, value: m[0] };
    }
  }
  return null;
}
