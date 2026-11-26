// src/scan/sarif.ts
//
// SARIF 2.1.0 output, so GitHub code scanning (and GitLab, and most CI
// security dashboards) can show APIX findings without a custom integration.

import { Finding, Severity } from './types';

const LEVEL: Record<Severity, 'error' | 'warning' | 'note'> = {
  blocker: 'error',
  warning: 'warning',
  info: 'note',
};

// GitHub sorts code-scanning alerts by this 0–10 score
const SECURITY_SEVERITY: Record<Severity, string> = {
  blocker: '9.0',
  warning: '5.0',
  info: '2.0',
};

export function toSarif(result: { findings: Finding[] }, version: string): object {
  const rules = new Map<string, { id: string; name: string; shortDescription: { text: string }; help: { text: string }; properties: object }>();
  for (const finding of result.findings) {
    if (rules.has(finding.rule)) continue;
    rules.set(finding.rule, {
      id: finding.rule,
      name: finding.rule.replace(/[^A-Za-z0-9]+(.)/g, (_, c: string) => c.toUpperCase()),
      shortDescription: { text: finding.title },
      help: { text: finding.fix },
      properties: { tags: ['security', finding.area], 'security-severity': SECURITY_SEVERITY[finding.severity] },
    });
  }

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'APIX',
          version,
          informationUri: 'https://github.com/tdeu/apix',
          rules: [...rules.values()],
        },
      },
      results: result.findings.map(finding => ({
        ruleId: finding.rule,
        level: LEVEL[finding.severity],
        message: { text: `${finding.message} Fix: ${finding.fix}` },
        partialFingerprints: { apixFindingId: finding.id },
        // Repo-wide findings (git history) are pinned to the repo root
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: finding.file ?? '.' },
            ...(finding.line ? { region: { startLine: finding.line } } : {}),
          },
        }],
      })),
    }],
  };
}
