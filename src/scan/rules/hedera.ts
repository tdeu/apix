// src/scan/rules/hedera.ts
//
// Quick win 2: Hedera mistakes that coding agents make and testnet rarely
// catches. Each rule points at a documented Hedera behaviour:
// https://docs.hedera.com/evm/development/troubleshooting
// https://hedera.com/blog/hip-1261-a-developer-guide-to-simple-fees

import { Finding } from '../types';
import { ProjectFacts, ScannedFile, isSuppressed } from '../files';
import { maskLine } from './secrets';

const HEDERA_SDK_IMPORT = /from\s+['"]@(?:hashgraph|hiero-ledger)\/sdk['"]|require\(\s*['"]@(?:hashgraph|hiero-ledger)\/sdk['"]\s*\)/;
const EIGHTEEN_DECIMALS = /\bparseEther\s*\(|\bformatEther\s*\(|\b(?:parseUnits|formatUnits)\s*\([^)]*,\s*18\s*\)|\b1e18\b|10n?\s*\*\*\s*18n?\b|1_000_000_000_000_000_000/;
const ED25519_KEY_CREATION = /PrivateKey\.(?:generateED25519|generate|fromStringED25519)\s*\(/;
const HBAR_TRANSFER = /\.addHbarTransfer\s*\(/;
const CONTRACT_REFERENCE = /\bContractId\b|\bcontractId\b|CONTRACT_ID/;
const HTS_PRECOMPILE = /0x167\b|IHederaTokenService|HederaTokenService|HTS_PRECOMPILE/;
const LITERAL_VALUE = /\{\s*value\s*:\s*\d[\d_]*(?:\s*(?:\*|e)\s*[\d_]+)?\s*\}|msg\.value\s*(?:==|>=|<=|>|<)\s*\d[\d_]{4,}/;

function lineFindings(
  file: ScannedFile,
  pattern: RegExp,
  build: (line: string, index: number) => Finding,
): Finding[] {
  const findings: Finding[] = [];
  file.lines.forEach((line, index) => {
    if (!isSuppressed(file, index) && pattern.test(line)) findings.push(build(line, index));
  });
  return findings;
}

/** Native HBAR has 8 decimals (tinybars); the EVM and JSON-RPC relay use 18 (weibars) */
function decimalMix(file: ScannedFile): Finding[] {
  if (file.ext === '.sol' || !HEDERA_SDK_IMPORT.test(file.text)) return [];
  return lineFindings(file, EIGHTEEN_DECIMALS, (line, index) => ({
    rule: 'hedera/decimals-8-vs-18',
    area: 'hedera',
    severity: 'warning',
    source: 'deterministic',
    title: 'HBAR amounts mixed between 8 and 18 decimals',
    message: 'This file uses the Hedera SDK (HBAR in tinybars, 8 decimals) and an 18-decimal conversion (EVM weibars). Mixing them is an off-by-10^10 error.',
    fix: 'Keep one unit per code path: Hbar/Hbar.fromTinybars for SDK calls, 18 decimals only for JSON-RPC/EVM calls, and convert explicitly at the boundary.',
    file: file.rel,
    line: index + 1,
    evidence: maskLine(line),
  }));
}

/** EVM tooling only signs with ECDSA (secp256k1) keys */
function ed25519WithEvm(file: ScannedFile, facts: ProjectFacts): Finding[] {
  if (!facts.usesEvm || file.ext === '.sol') return [];
  return lineFindings(file, ED25519_KEY_CREATION, (line, index) => ({
    rule: 'hedera/ed25519-with-evm',
    area: 'hedera',
    severity: file.isTest ? 'info' : 'warning',
    source: 'deterministic',
    title: 'ED25519 key in a project that uses the EVM',
    // apix-ignore (rule text)
    message: 'This creates or loads an ED25519 key (PrivateKey.generate() is ED25519 too), but the project uses EVM tooling, which only signs with ECDSA. The account will hold HBAR and tokens but cannot send EVM transactions.',
    fix: 'Use PrivateKey.generateECDSA() / fromStringECDSA() for accounts that must sign EVM transactions. An account key cannot simply be switched later without a key update.',
    file: file.rel,
    line: index + 1,
    evidence: maskLine(line),
  }));
}

/** A native CryptoTransfer credits a contract without running receive()/fallback() */
function hbarTransferToContract(file: ScannedFile): Finding[] {
  if (file.ext === '.sol' || !/TransferTransaction/.test(file.text) || !CONTRACT_REFERENCE.test(file.text)) return [];
  const matches = lineFindings(file, HBAR_TRANSFER, (line, index) => ({
    rule: 'hedera/hbar-transfer-skips-receive',
    area: 'hedera',
    severity: 'warning',
    source: 'deterministic',
    title: 'HBAR transfer that may skip contract code',
    message: 'This file sends HBAR with a native TransferTransaction and also works with a contract. If the recipient is a contract, its receive()/fallback() logic does not run: the balance changes, the contract never knows.',
    fix: 'To pay a contract and run its logic, call a payable function with ContractExecuteTransaction().setPayableAmount(...).',
    file: file.rel,
    line: index + 1,
    evidence: maskLine(line),
  }));
  // One finding per file, on the credit side of the transfer when it can be told apart
  const credit = matches.find(f => !/\(\s*-|Hbar\(\s*-|negated\(\)/.test(f.evidence ?? ''));
  return matches.length ? [credit ?? matches[0]] : [];
}

/** Fees moved to HIP-1261 Simple Fees; hardcoded amounts in contracts can now fail */
function hardcodedFeeInContract(file: ScannedFile): Finding[] {
  if (file.ext !== '.sol') return [];
  const touchesHts = HTS_PRECOMPILE.test(file.text);
  return lineFindings(file, LITERAL_VALUE, (line, index) => ({
    rule: 'hedera/hardcoded-fee-in-contract',
    area: 'cost',
    severity: touchesHts ? 'warning' : 'info',
    source: 'deterministic',
    title: 'Fee amount hardcoded in a contract',
    message: touchesHts
      ? 'This contract calls the token service (HTS precompile) with a hardcoded value. Under HIP-1261 Simple Fees, token-creation fees changed, and a fixed value can fail with INSUFFICIENT_TX_FEE.'
      : 'This contract compares or forwards a hardcoded amount. If it stands for a network fee, it will drift as fees change.',
    fix: 'Pass the amount in from the caller (estimated with the mirror node fee API or the SDK), or make it a parameter an admin can update; test on testnet after fee schedule changes.',
    file: file.rel,
    line: index + 1,
    evidence: maskLine(line),
  }));
}

export function hederaRules(files: ScannedFile[], facts: ProjectFacts): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.isEnv) continue;
    findings.push(...decimalMix(file));
    findings.push(...ed25519WithEvm(file, facts));
    findings.push(...hbarTransferToContract(file));
    findings.push(...hardcodedFeeInContract(file));
  }
  return findings;
}
