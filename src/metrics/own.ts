// src/metrics/own.ts
//
// What counts as the APIX team's own: repositories under our GitHub owners,
// forks of them, and proofs paid for by our operator account or pointing at
// one of our repositories. These are listed separately ("APIX team") and never
// counted as external adoption.

/** GitHub owners whose repositories are ours */
export const TEAM_OWNERS = ['tdeu', '0xfishbone'] as const;

/** Hedera accounts that are ours: the operator that pays for our proofs (README, "Operator account") */
export const TEAM_ACCOUNTS = ['0.0.10780747'] as const;

const lower = (s: string) => s.toLowerCase();

/** "owner/repo" or a github.com URL -> is the owner one of ours */
export function isTeamRepo(repo: string | undefined | null): boolean {
  if (!repo) return false;
  const match = /^(?:https?:\/\/github\.com\/)?([^/\s]+)\/[^/\s]+/i.exec(repo.trim());
  return match ? (TEAM_OWNERS as readonly string[]).includes(lower(match[1])) : false;
}

export function isTeamAccount(accountId: string | undefined | null): boolean {
  return !!accountId && (TEAM_ACCOUNTS as readonly string[]).includes(accountId);
}
