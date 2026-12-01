#!/usr/bin/env node
/**
 * Privacy & Secret Leak Scanner
 * Runs automatically before every git commit / git push (and via `npm run check:privacy`).
 * Blocks pushes if personal info, machine paths/usernames, Steam secrets, or API keys are detected.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getFilesToScan() {
  try {
    const out = execFileSync('git', ['ls-files'], { cwd: ROOT_DIR, encoding: 'utf8' });
    return out
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter(Boolean);
  } catch {
    // Fallback recursive walk when git isn't in PATH (e.g. direct npm run check:privacy)
    const files = [];
    const skipDirs = new Set(['node_modules', '.git', 'data']);
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skipDirs.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(path.relative(ROOT_DIR, full).replaceAll('\\', '/'));
      }
    }
    walk(ROOT_DIR);
    return files;
  }
}

const FORBIDDEN_FILE_PATTERNS = [
  { regex: /^data\//i, reason: 'Local data/ directory must never be committed' },
  { regex: /\.mafile$/i, reason: 'Steam Guard .maFile must never be committed' },
  { regex: /(^|\/)\.env(\.|$)(?!example$)/i, reason: '.env secret file must never be committed' },
  { regex: /(^|\/)\.key$|\.pem$|\.p12$|\.pfx$/i, reason: 'Private encryption key file must never be committed' },
  { regex: /(^|\/)secrets\.json$/i, reason: 'secrets.json must never be committed' },
];

const SECRET_RULES = [
  {
    name: 'Hardcoded Windows user path',
    regex: /[A-Za-z]:[\\/]Users[\\/](?!<[^>]+>|Public\b|Default\b)[A-Za-z0-9._-]+/g,
  },
  {
    name: 'Hardcoded macOS/Linux user path',
    regex: /(?:\/Users\/|\/home\/)(?!<[^>]+>|runner\b)[A-Za-z0-9._-]+/g,
  },
  {
    name: 'GitHub personal access token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    name: 'Cloud / AI API key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b|\bAKIA[0-9A-Z]{16}\b|\bsk-[A-Za-z0-9]{24,}\b/g,
  },
  {
    name: 'Private cryptographic key block',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    name: 'Steam Guard shared_secret / identity_secret value',
    regex: /"(?:shared_secret|identity_secret|sharedSecret|identitySecret)"\s*:\s*"[A-Za-z0-9+/=]{16,}"/g,
  },
  {
    name: 'Steam Guard revocation code',
    regex: /"revocation_code"\s*:\s*"R[0-9]{5,}"/gi,
  },
  {
    name: 'Steam Web API key assignment',
    regex: /(?:steam[_-]?api[_-]?key|web[_-]?api[_-]?key)\s*[:=]\s*["'][0-9A-Fa-f]{32}["']/gi,
  },
  {
    name: 'Hardcoded SteamID64',
    regex: /\b7656119[0-9]{10}\b/g,
  },
  {
    name: 'JWT / Steam refresh token',
    regex: /\beyJ[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    name: 'Personal email address',
    regex: /\b[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com\b|example\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi,
  },
];

// Dynamically add checks for the current machine's OS username & hostname
const dynamicMachineChecks = [];
try {
  const osUser = os.userInfo().username;
  if (osUser && osUser.length >= 3 && !['root', 'user', 'admin', 'runner'].includes(osUser.toLowerCase())) {
    dynamicMachineChecks.push({
      name: 'Current PC username detected',
      regex: new RegExp(`\\b${escapeRegex(osUser)}\\b`, 'gi'),
    });
  }
} catch {
  // Ignore if os.userInfo unavailable
}

try {
  const host = os.hostname();
  if (host && host.length >= 4 && !['localhost'].includes(host.toLowerCase())) {
    dynamicMachineChecks.push({
      name: 'Current computer hostname detected',
      regex: new RegExp(`\\b${escapeRegex(host)}\\b`, 'gi'),
    });
  }
} catch {
  // Ignore
}

const allRules = [...SECRET_RULES, ...dynamicMachineChecks];
const files = getFilesToScan();
const findings = [];

for (const relPath of files) {
  for (const rule of FORBIDDEN_FILE_PATTERNS) {
    if (rule.regex.test(relPath)) {
      findings.push({ file: relPath, line: 0, rule: rule.reason });
    }
  }

  // Do not scan binary files or self-regex definitions inside scripts/privacy-check.mjs
  if (relPath === 'scripts/privacy-check.mjs') continue;

  const fullPath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(fullPath)) continue;

  const buf = fs.readFileSync(fullPath);
  if (buf.includes(0)) continue; // Skip binary files

  const lines = buf.toString('utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    for (const rule of allRules) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(lineText)) {
        findings.push({
          file: relPath,
          line: i + 1,
          rule: rule.name,
        });
      }
    }
  }
}

if (findings.length > 0) {
  console.error('\n[PRIVACY CHECK FAILED] Potential personal info or secrets found:\n');
  for (const f of findings) {
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
    console.error(`  - ${loc}  -->  ${f.rule}`);
  }
  console.error('\nPush/commit blocked. Remove the flagged information before pushing to GitHub.\n');
  process.exit(1);
}

console.log(`[PRIVACY CHECK PASSED] Scanned ${files.length} file(s) — no personal info, computer details, or secrets found.`);
