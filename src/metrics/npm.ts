// src/metrics/npm.ts
//
// Installs: daily download counts from the public npm downloads API.
// A download is interest, not use: it also counts CI installs and mirrors.

import { FetchLike } from '../adapters/hedera/mirror';
import { Source, failed } from './types';

export const NPM_PACKAGE = 'apix-hedera';

export interface NpmDownloads {
  package: string;
  start: string;
  end: string;
  total: number;
  /** Days with at least one download */
  activeDays: number;
  daily: Array<{ day: string; downloads: number }>;
}

export function npmRangeUrl(since: string, until: string, pkg = NPM_PACKAGE): string {
  return `https://api.npmjs.org/downloads/range/${since}:${until}/${pkg}`;
}

/** Parse a /downloads/range response. Anything unexpected is a failed source, not 0. */
export function parseNpmRange(body: unknown): Source<NpmDownloads> {
  const b = body as { error?: unknown; package?: unknown; start?: unknown; end?: unknown; downloads?: unknown } | null;
  if (!b || typeof b !== 'object') return failed('npm: the response is not a JSON object');
  if (typeof b.error === 'string') return failed(`npm: ${b.error}`);
  if (!Array.isArray(b.downloads) || typeof b.start !== 'string' || typeof b.end !== 'string') {
    return failed('npm: the response has no downloads/start/end');
  }
  const daily: NpmDownloads['daily'] = [];
  for (const d of b.downloads as Array<{ day?: unknown; downloads?: unknown }>) {
    if (typeof d?.day !== 'string' || typeof d.downloads !== 'number' || !Number.isFinite(d.downloads) || d.downloads < 0) {
      return failed('npm: a daily entry has no valid day/downloads');
    }
    daily.push({ day: d.day, downloads: d.downloads });
  }
  return {
    status: 'measured',
    data: {
      package: typeof b.package === 'string' ? b.package : NPM_PACKAGE,
      start: b.start,
      end: b.end,
      total: daily.reduce((n, d) => n + d.downloads, 0),
      activeDays: daily.filter(d => d.downloads > 0).length,
      daily,
    },
  };
}

export async function fetchNpmDownloads(fetchImpl: FetchLike, since: string, until: string): Promise<Source<NpmDownloads>> {
  let response;
  try {
    response = await fetchImpl(npmRangeUrl(since, until));
  } catch (error) {
    return failed(`npm: ${error instanceof Error ? error.message : String(error)}`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return failed(`npm: HTTP ${response.status}, not JSON`);
  }
  if (!response.ok) {
    const message = (body as { error?: unknown } | null)?.error;
    return failed(`npm: HTTP ${response.status}${typeof message === 'string' ? ` (${message})` : ''}`);
  }
  return parseNpmRange(body);
}
