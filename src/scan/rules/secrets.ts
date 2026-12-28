// src/scan/rules/secrets.ts
//
// Quick win 3: leaked keys and secrets. Private keys in source, secrets in
// browser-exposed env variables, keys read from client code, committed env
// files and keys left in git history.

import { execFileSync } from 'child_process';
import { maskValue } from '../../utils/secrets';
import { RawFinding as Finding } from '../types';
import { ProjectFacts, ScannedFile } from '../files';

// DER prefixes of Hedera private keys, as hex (what HEDERA_PRIVATE_KEY usually holds)
export const DER_PRIVATE_PREFIXES = {
  ED25519: '302e020100300506032b657004220420',
  ECDSA: '3030020100300706052b8104000a04220420',
};

export const DER_PRIVATE_KEY = new RegExp(
  `(?:${DER_PRIVATE_PREFIXES.ED25519}|${DER_PRIVATE_PREFIXES.ECDSA})[0-9a-fA-F]{64}`,
);
// A raw 32-byte hex value assigned to something named like a key
export const RAW_KEY_ASSIGNMENT = /(private[_-]?key|operator[_-]?key|signer[_-]?key|secret[_-]?key)["'`]?\s*[:=]\s*["'`](0x)?([0-9a-fA-F]{64})["'`]/i;
// apix-ignore (rule definition)
export const exposedSecretVariable = /\b(?:NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|PUBLIC)_[A-Z0-9_]*(?:PRIVATE|SECRET|MNEMONIC|SEED_PHRASE|OPERATOR_KEY)[A-Z0-9_]*/g;
const CLIENT_KEY_ACCESS = /process\.env\.[A-Z0-9_]*(?:PRIVATE_KEY|OPERATOR_KEY|SECRET|MNEMONIC)\b|import\.meta\.env\.[A-Z0-9_]*(?:PRIVATE|SECRET|MNEMONIC)\w*|PrivateKey\.from(?:String|StringED25519|StringECDSA|StringDer|Bytes)\s*\(/;
const ENV_SECRET_LINE = /^\s*(?:export\s+)?([A-Z0-9_]*(?:PRIVATE_KEY|OPERATOR_KEY|SECRET|MNEMONIC|API_KEY)[A-Z0-9_]*)\s*=\s*(.*)$/;
// Commented-out code is never bundled or run (a key written in a comment is still caught by keyInSource)
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#)/;
const PLACEHOLDER = /^["']?(|your[_-].*|<.*>|x{3,}.*|changeme|replace[_-]?me|todo|placeholder.*|\$\{.*\})["']?$/i;
/** Example values: elided ("302e02...", "sk-ant-…") or too short to be a real key */
function looksLikePlaceholder(value: string): boolean {
  const bare = value.replace(/^["']|["']$/g, '');
  return PLACEHOLDER.test(value) || /\.\.\.|…|xxxx|example|dummy|sample|your|here|changeme|replace|<|>/i.test(bare) || bare.length < 20;
}

/** Replace any key-looking hex in a line by its first 6 characters */
export function maskLine(line: string): string {
  const masked = line.replace(/(0x)?[0-9a-fA-F]{40,}/g, match => maskValue(match));
  return masked.trim().slice(0, 160);
}

function keyInSource(file: ScannedFile): Finding[] {
  const findings: Finding[] = [];
  file.lines.forEach((line, index) => {
    if (!DER_PRIVATE_KEY.test(line) && !RAW_KEY_ASSIGNMENT.test(line)) return;
    findings.push({
      rule: 'secrets/private-key-in-source',
      area: 'secrets',
      severity: file.isTest ? 'warning' : 'blocker',
      source: 'deterministic',
      title: 'Private key written in the code',
      message: file.isTest
        ? 'A private key appears in a test or fixture file. If it is real, anyone with the repo can use it.'
        : 'A private key is written directly in the code. Anyone who can read the repo can sign with it.',
      fix: 'Move the key to a server-side environment variable or a key store, then rotate it: a key that was committed must be treated as leaked.',
      file: file.rel,
      line: index + 1,
      evidence: maskLine(line),
    });
  });
  return findings;
}

function secretInPublicEnv(file: ScannedFile): Finding[] {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  file.lines.forEach((line, index) => {
    if (COMMENT_LINE.test(line)) return;
    for (const match of line.matchAll(exposedSecretVariable)) {
      const name = match[0];
      if (seen.has(name)) continue;
      seen.add(name);
      findings.push({
        rule: 'secrets/secret-in-public-env',
        area: 'secrets',
        severity: file.isTest ? 'warning' : 'blocker',
        source: 'deterministic',
        title: 'Secret in a browser-exposed variable',
        message: `${name} uses a public prefix, so the bundler ships its value to every visitor's browser.`,
        fix: 'Rename it without the public prefix, read it only in server code (API routes, server actions), and rotate the key if it was ever deployed.',
        file: file.rel,
        line: index + 1,
        evidence: maskLine(line),
      });
    }
  });
  return findings;
}

function keyInClientCode(file: ScannedFile): Finding[] {
  if (!file.isClient || file.isTest) return [];
  const findings: Finding[] = [];
  // A pages-router page may read keys inside getServerSideProps/getStaticProps, which never ship
  const serverDataPage = file.hasServerDataFunctions;
  file.lines.forEach((line, index) => {
    if (COMMENT_LINE.test(line)) return;
    if (!CLIENT_KEY_ACCESS.test(line)) return;
    findings.push({
      rule: 'secrets/key-in-client-code',
      area: 'secrets',
      severity: serverDataPage ? 'warning' : 'blocker',
      source: 'deterministic',
      title: 'Private key used in browser code',
      message: serverDataPage
        ? `This page renders in the browser (${file.clientReason}) and reads a private key. That is safe only inside getServerSideProps/getStaticProps; anywhere else the key ships to users.`
        : `This file ends up in the browser bundle (${file.clientReason}), and it reads or parses a private key. The key would be shipped to users, or the code only works because the key is exposed.`,
      fix: 'Sign on the server: move this logic to an API route or server action (add `import "server-only"`), and let the browser call it.',
      file: file.rel,
      line: index + 1,
      evidence: maskLine(line),
    });
  });
  return findings;
}

const EXAMPLE_ENV_NAMES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults']);

/** An env file meant to be copied, not used: .env.example, .env.local.example, .env.sample… */
export function isExampleEnv(rel: string): boolean {
  const name = rel.split(/[\\/]/).pop() ?? rel;
  return EXAMPLE_ENV_NAMES.has(name) || name.endsWith('.example');
}

function committedEnvFile(file: ScannedFile, facts: ProjectFacts): Finding[] {
  if (!file.isEnv || !facts.gitTracked?.has(file.rel)) return [];
  const example = isExampleEnv(file.rel);
  const findings: Finding[] = [];
  file.lines.forEach((line, index) => {
    const match = ENV_SECRET_LINE.exec(line);
    if (!match) return;
    const value = match[2].replace(/\s+#.*$/, '').trim();
    if (looksLikePlaceholder(value)) return;
    // A private key is a leak wherever it is committed, example file or not: a DER
    // Hedera key, or a raw 32-byte hex value (with or without 0x), quotes stripped.
    const bare = value.replace(/^["'`]|["'`]$/g, '').trim();
    const isPrivateKey = DER_PRIVATE_KEY.test(bare) || /^(?:0x)?[0-9a-fA-F]{64}$/.test(bare);
    if (example && !isPrivateKey) {
      // A template default, not a leak, but whatever sits here gets copied into real deployments
      findings.push({
        rule: 'secrets/value-in-example-env',
        area: 'secrets',
        severity: 'warning',
        source: 'deterministic',
        title: 'Real-looking value in an example env file',
        message: `${file.rel} is an example env file, but ${match[1]} holds a real-looking value. Values in example files get copied into real deployments.`,
        fix: `Replace the value with a placeholder (for example your_${match[1].toLowerCase()}_here). If it was a real key, rotate it.`,
        file: file.rel,
        line: index + 1,
        evidence: `${match[1]}=${maskValue(value)}`,
      });
      return;
    }
    findings.push({
      rule: 'secrets/env-file-committed',
      area: 'secrets',
      severity: 'blocker',
      source: 'deterministic',
      title: 'Secret committed in an env file',
      message: example
        ? `${file.rel} is an example env file tracked by git, but ${match[1]} is a real private key, not a placeholder. A committed key is leaked even in an example file.`
        : `${file.rel} is tracked by git and sets ${match[1]} to a real-looking value.`,
      fix: example
        ? `Rotate ${match[1]} now (a committed key must be treated as leaked), and replace the value with a placeholder (for example your_${match[1].toLowerCase()}_here).`
        : `Rotate ${match[1]}, replace the value with a placeholder, and add the file to .gitignore (keep only a .env.example with placeholders).`,
      file: file.rel,
      line: index + 1,
      evidence: `${match[1]}=${maskValue(value)}`,
    });
  });
  return findings;
}

/** Commits (any branch) that added or removed a Hedera private key, test files excluded */
export function keysInGitHistory(facts: ProjectFacts): Finding[] {
  if (!facts.isGitRepo) return [];
  const commits = new Map<string, string>();
  for (const prefix of Object.values(DER_PRIVATE_PREFIXES)) {
    try {
      const out = execFileSync(
        'git',
        ['log', '--all', '--format=%h%x09%ad%x09%s', '--date=short', `-G${prefix}[0-9a-fA-F]{64}`, '--', '.',
          ':(exclude,glob)**/__tests__/**', ':(exclude,glob)**/*.test.*', ':(exclude,glob)**/*.spec.*'],
        { cwd: facts.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, maxBuffer: 16 * 1024 * 1024 },
      );
      for (const line of out.split('\n').filter(Boolean)) {
        const [hash, date, ...subject] = line.split('\t');
        commits.set(hash, `${hash} (${date}) ${subject.join(' ')}`.trim());
      }
    } catch {
      // History unavailable (shallow clone, timeout): the scan reports gitHistoryChecked anyway
    }
  }
  if (commits.size === 0) return [];
  const list = [...commits.values()];
  return [{
    rule: 'secrets/key-in-git-history',
    area: 'secrets',
    severity: 'blocker',
    source: 'deterministic',
    title: 'Private key in git history',
    message: `${list.length} commit(s) added or removed a Hedera private key: ${list.slice(0, 5).join('; ')}${list.length > 5 ? '; …' : ''}. Deleting the file later does not remove it from history.`,
    fix: 'Treat the key as leaked: create a new key, move every account and token key to it, and drain anything the old key controls. Rewriting history is optional and does not make the old key safe.',
    // An acceptance covers these commits: a new commit with a key expires it
    reviewed: [...commits.keys()].sort(),
  }];
}

export function secretRules(files: ScannedFile[], facts: ProjectFacts): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (!file.isEnv) findings.push(...keyInSource(file));
    const publicEnv = secretInPublicEnv(file);
    findings.push(...publicEnv);
    // One problem, one finding: a public secret read in browser code is already reported above
    const reported = new Set(publicEnv.map(f => f.line));
    findings.push(...keyInClientCode(file).filter(f => !reported.has(f.line)));
    findings.push(...committedEnvFile(file, facts));
  }
  return findings;
}
