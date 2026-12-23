// src/metrics/types.ts
//
// Adoption metrics from public signals (APIX-58). APIX collects no telemetry,
// so every number here comes from a public source: npm downloads, GitHub code
// search and Actions runs, and the APIX proof registry on the mirror node.
// Each source reports whether it was measured: a source that failed is "not
// measured" with the reason, never a 0.

/** How a source went. `partial`: some items could not be read (listed in the source). */
export type SourceStatus =
  | { status: 'measured' }
  | { status: 'partial'; reason: string }
  | { status: 'not-measured'; reason: string };

/** A source's result: its status plus its data when it was (at least partly) measured */
export type Source<T> = SourceStatus & { data?: T };

export function failed<T>(reason: string): Source<T> {
  return { status: 'not-measured', reason };
}

/** True when a source has data to count */
export function hasData<T>(source: Source<T>): source is Source<T> & { data: T } {
  return source.status !== 'not-measured' && source.data !== undefined;
}
