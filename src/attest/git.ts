// src/attest/git.ts
//
// The git facts a proof pins: the commit checked, whether the working tree
// was clean, the committed bytes of apix.yaml, and (with --repo) a public
// remote URL with any credentials removed. Local git commands only.

import { execFileSync } from 'child_process';

export interface GitFacts {
  /** Full hash of HEAD */
  commit: string;
  /** Tracked changes, or untracked files that are not ignored */
  dirty: boolean;
}

/** An error the proof commands report with exit 2 ("could not run") */
export class ProofError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProofError';
  }
}

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

/** HEAD and whether the tree is dirty. Throws a ProofError outside a git repository or before the first commit. */
export function gitFacts(dir: string): GitFacts {
  let commit: string;
  try {
    git(dir, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    throw new ProofError(`${dir} is not inside a git repository: a proof pins the commit that was checked, so it needs one.`);
  }
  try {
    commit = git(dir, ['rev-parse', '--verify', 'HEAD']).trim();
  } catch {
    throw new ProofError('This repository has no commit yet: commit your code, then publish a proof of that commit.');
  }
  // --untracked-files=normal overrides a status.showUntrackedFiles=no setting:
  // an untracked file (an apix.yaml, a source file) can change the result.
  const status = git(dir, ['status', '--porcelain', '--untracked-files=normal']);
  return { commit, dirty: status.trim().length > 0 };
}

/**
 * The bytes of the map file as committed in `commit` (`git show <commit>:./<rel>`,
 * relative to `dir`), so a checkout on any OS reproduces the hash whatever its
 * line-ending settings. Null when the file is not in that commit.
 */
export function committedFile(dir: string, commit: string, rel: string): Buffer | null {
  try {
    return execFileSync('git', ['show', `${commit}:./${rel}`], { cwd: dir, env: process.env, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
}

/** origin's URL, made public: credentials, query and ".git" removed. Throws a ProofError if there is none. */
export function publicRepoUrl(dir: string): string {
  let raw: string;
  try {
    raw = git(dir, ['remote', 'get-url', 'origin']).trim();
  } catch {
    throw new ProofError('--repo needs a git remote named origin; this repository has none.');
  }
  return sanitizeRemote(raw);
}

/**
 * https://user:token@github.com/o/r.git -> https://github.com/o/r
 * git@github.com:o/r.git                -> https://github.com/o/r
 * ssh://git@host:22/o/r.git             -> https://host/o/r
 * A local path or file:// remote is refused: there is nothing public to point at.
 */
export function sanitizeRemote(raw: string): string {
  const value = raw.trim();
  const scp = /^[^@/\s]+@([^:/\s]+):(?!\/)(.+)$/.exec(value);
  let host: string;
  let pathname: string;
  if (scp) {
    host = scp[1];
    pathname = scp[2];
  } else {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ProofError('--repo: origin is not a URL (a local path?), so there is no public repository to record.');
    }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol) || !url.hostname) {
      throw new ProofError(`--repo: origin uses ${url.protocol} and is not a public repository URL.`);
    }
    host = url.hostname;
    pathname = url.pathname;
  }
  const clean = pathname.replace(/^\/+/, '').replace(/[?#].*$/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!clean) throw new ProofError('--repo: origin has no repository path.');
  return `https://${host.toLowerCase()}/${clean}`;
}
