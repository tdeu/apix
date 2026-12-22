// src/agent-rules/rules-file.ts
//
// Writes the APIX checklist into the coding agent's rules files without
// touching anything else in them: the section lives between two markers and
// is replaced in place on every run (so upgrades update it).

import * as fs from 'fs';
import * as path from 'path';
import { CHECKLIST, RULES_VERSION } from './checklist';

export const BEGIN_MARKER = '<!-- apix:begin';
export const END_MARKER = '<!-- apix:end -->';

const SECTION_PATTERN = /<!-- apix:begin[^>]*-->[\s\S]*?<!-- apix:end -->\n?/;

export type RulesTarget = 'AGENTS.md' | 'CLAUDE.md' | 'GEMINI.md' | '.cursor/rules/apix.mdc';

export interface RulesFileChange {
  file: RulesTarget;
  action: 'created' | 'updated' | 'added-section' | 'unchanged';
}

function section(): string {
  return `${BEGIN_MARKER} v${RULES_VERSION} -->\n${CHECKLIST}${END_MARKER}\n`;
}

function cursorRule(): string {
  return `---\ndescription: Web3 production rules from APIX (keys, authority, Hedera, mainnet)\nalwaysApply: true\n---\n\n${section()}`;
}

/** New content for a file that may already have user content, or null if nothing changes */
export function mergeSection(existing: string | null): { content: string; action: RulesFileChange['action'] } {
  const block = section();
  if (existing === null || existing.trim() === '') return { content: block, action: 'created' };
  if (SECTION_PATTERN.test(existing)) {
    const content = existing.replace(SECTION_PATTERN, block);
    return { content, action: content === existing ? 'unchanged' : 'updated' };
  }
  const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return { content: existing + separator + block, action: 'added-section' };
}

/**
 * Targets: AGENTS.md always (read by Codex, Cursor and most agents), CLAUDE.md
 * when the project already has one, GEMINI.md when the project already has one
 * or a .gemini/ folder (Gemini CLI reads GEMINI.md, not AGENTS.md, by default),
 * and a Cursor rule when .cursor/ exists.
 */
export function defaultTargets(root: string): RulesTarget[] {
  const targets: RulesTarget[] = ['AGENTS.md'];
  if (fs.existsSync(path.join(root, 'CLAUDE.md'))) targets.push('CLAUDE.md');
  if (fs.existsSync(path.join(root, 'GEMINI.md')) || fs.existsSync(path.join(root, '.gemini'))) targets.push('GEMINI.md');
  if (fs.existsSync(path.join(root, '.cursor'))) targets.push('.cursor/rules/apix.mdc');
  return targets;
}

export const HEDERA_DOCS_TIP =
  "Tip: give your agent Hedera's docs: claude mcp add --transport http --scope user hedera-docs https://docs.hedera.com/mcp (Cursor/Codex: docs/mcp.md)";

/**
 * Read-only, best-effort: is a `hedera-docs` MCP server configured in a project
 * config file we can see (.mcp.json for Claude Code, .cursor/mcp.json for Cursor)?
 * User-scope configs live outside the project and are invisible here; that is fine,
 * the tip is harmless. A missing or unparseable file just counts as "not found".
 */
export function hederaDocsConfigured(root: string): boolean {
  for (const rel of ['.mcp.json', '.cursor/mcp.json']) {
    try {
      const servers = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'))?.mcpServers;
      if (servers && typeof servers === 'object' && 'hedera-docs' in servers) return true;
    } catch {
      // missing or unreadable: can't confirm it here, keep looking
    }
  }
  return false;
}

/** The tip to print after writing rules, or null when hedera-docs is already configured. */
export function hederaDocsTip(root: string): string | null {
  return hederaDocsConfigured(root) ? null : HEDERA_DOCS_TIP;
}

export function writeRules(root: string, targets: RulesTarget[] = defaultTargets(root), dryRun = false): RulesFileChange[] {
  const changes: RulesFileChange[] = [];
  for (const target of targets) {
    const abs = path.join(root, target);
    if (target === '.cursor/rules/apix.mdc') {
      // APIX owns this file entirely
      const content = cursorRule();
      const existing = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
      const action = existing === null ? 'created' : existing === content ? 'unchanged' : 'updated';
      if (!dryRun && action !== 'unchanged') {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
      }
      changes.push({ file: target, action });
      continue;
    }
    const existing = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    const { content, action } = mergeSection(existing);
    if (!dryRun && action !== 'unchanged') fs.writeFileSync(abs, content);
    changes.push({ file: target, action });
  }
  return changes;
}
