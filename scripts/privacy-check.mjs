#!/usr/bin/env node
/**
 * Privacy & Secret Leak Scanner
 * Runs automatically before every git commit (--staged), git push (--commits),
 * and via `npm run check:privacy` (tracked files via `git ls-files -z`).
 * Blocks commits/pushes if personal info, machine paths/usernames, Steam secrets,
 * vault/key files, or API keys are detected.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ZERO_SHA = '0000000000000000000000000000000000000000';
const MAX_GIT_BUFFER = 25 * 1024 * 1024;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runGitBuf(args) {
  return execFileSync('git', args, {
    cwd: ROOT_DIR,
    maxBuffer: MAX_GIT_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runGitUtf8(args) {
  return runGitBuf(args).toString('utf8');
}

function splitNullSeparated(str) {
  return str.split('\0').filter((s) => s.length > 0);
}

/**
 * Decode UTF-8, UTF-16LE, or UTF-16BE buffers into text.
 * Returns null only for genuinely binary buffers.
 */
export function decodeTextBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';

  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    if (body.length % 2 === 1) body.subarray(0, body.length - 1).swap16();
    else body.swap16();
    return body.toString('utf16le');
  }
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const sub = buf.subarray(3);
    if (sub.includes(0)) return null;
    return sub.toString('utf8');
  }

  if (!buf.includes(0)) {
    return buf.toString('utf8');
  }

  // Heuristic BOM-less UTF-16LE / UTF-16BE detection (common in PowerShell outputs)
  const sampleLen = Math.min(buf.length - (buf.length % 2), 2048);
  if (sampleLen >= 4) {
    let pairs = 0;
    let leAsciiPairs = 0;
    let beAsciiPairs = 0;
    for (let i = 0; i < sampleLen; i += 2) {
      const b0 = buf[i];
      const b1 = buf[i + 1];
      pairs += 1;
      const b0Text = b0 === 0x09 || b0 === 0x0a || b0 === 0x0d || (b0 >= 0x20 && b0 <= 0x7e);
      const b1Text = b1 === 0x09 || b1 === 0x0a || b1 === 0x0d || (b1 >= 0x20 && b1 <= 0x7e);
      if (b1 === 0 && b0Text) leAsciiPairs += 1;
      if (b0 === 0 && b1Text) beAsciiPairs += 1;
    }
    if (pairs > 0 && leAsciiPairs / pairs >= 0.8) {
      return buf.toString('utf16le');
    }
    if (pairs > 0 && beAsciiPairs / pairs >= 0.8) {
      const copy = Buffer.from(buf.subarray(0, buf.length - (buf.length % 2)));
      copy.swap16();
      return copy.toString('utf16le');
    }
  }

  return null; // Genuine binary file
}

const FORBIDDEN_FILE_PATTERNS = [
  { regex: /(^|\/)data\//i, reason: 'Local data/ directory must never be committed' },
  { regex: /(^|\/)logs\//i, reason: 'Local logs/ directory must never be committed' },
  { regex: /(^|\/)vault\.json(\.bak|\.corrupt.*)?$/i, reason: 'Encrypted vault.json must never be committed' },
  { regex: /\.enc$/i, reason: 'Encrypted recovery/export (.enc) file must never be committed' },
  { regex: /\.dpapi$/i, reason: 'Windows DPAPI runner token (.dpapi) file must never be committed' },
  { regex: /(^|\/)history\.json$/i, reason: 'Local history.json must never be committed' },
  { regex: /(^|\/)price-cache\.json$/i, reason: 'Local price-cache.json must never be committed' },
  { regex: /\.mafile$/i, reason: 'Steam Guard .maFile must never be committed' },
  { regex: /(^|\/)\.env(\.|$)(?!example$)/i, reason: '.env secret file must never be committed' },
  { regex: /(^|\/)\.key$|\.pem$|\.p12$|\.pfx$/i, reason: 'Private encryption key file must never be committed' },
  { regex: /(^|\/)secrets\.json$/i, reason: 'secrets.json must never be committed' },
];

const SECRET_RULES = [
  {
    name: 'Hardcoded Windows user path',
    regex: /[A-Za-z]:[\\/]Users[\\/](?!<[^>]+>|Public\b|Default\b|Jane\b)[A-Za-z0-9._-]+/g,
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
    regex:
      /\bAIza[0-9A-Za-z_-]{35}\b|\bAKIA[0-9A-Z]{16}\b|\bsk-(?:proj|ant)-[A-Za-z0-9_-]{20,}\b|\bsk-[A-Za-z0-9]{24,}\b/g,
  },
  {
    name: 'Private cryptographic key block',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    name: 'Steam Guard shared_secret / identity_secret value',
    regex:
      /(?:["']?(?:shared_secret|identity_secret|sharedSecret|identitySecret)["']?\s*[:=]\s*["'][A-Za-z0-9+/=]{16,}["'])/g,
  },
  {
    name: 'Steam Guard revocation code',
    regex: /(?:["']?(?:revocation_code|revocationCode)["']?\s*[:=]\s*["']R[0-9A-Z]{5,}["'])/gi,
  },
  {
    name: 'Steam session cookie literal (steamLoginSecure / sessionid)',
    regex: /\b(?:steamLoginSecure|sessionid)\s*=\s*[A-Za-z0-9%._-]{16,}/g,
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

function scanEntry({ label, relPath, buf }, findings) {
  const normRel = relPath.replace(/\\/g, '/');

  for (const rule of FORBIDDEN_FILE_PATTERNS) {
    if (rule.regex.test(normRel)) {
      findings.push({ file: label, line: 0, rule: rule.reason });
    }
  }

  // Do not scan self-regex definitions inside scripts/privacy-check.mjs
  if (normRel === 'scripts/privacy-check.mjs') return;
  if (!buf || buf.length === 0) return;

  const text = decodeTextBuffer(buf);
  if (text === null) return; // Binary

  // Detect standalone 64-hex raw 256-bit key files (like data/.key copied elsewhere)
  if (/^[0-9a-f]{64}$/i.test(text.trim())) {
    findings.push({
      file: label,
      line: 1,
      rule: 'Raw 64-hex (256-bit) encryption key detected',
    });
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    for (const rule of allRules) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(lineText)) {
        findings.push({
          file: label,
          line: i + 1,
          rule: rule.name,
        });
      }
    }
  }
}

function getWorkingTreeFiles() {
  try {
    const out = runGitUtf8(['ls-files', '-z']);
    return splitNullSeparated(out);
  } catch {
    // Fallback recursive walk when git isn't available
    const files = [];
    const skipDirs = new Set(['node_modules', '.git', 'data', 'logs']);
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

function scanStaged(findings) {
  const out = runGitUtf8(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR']);
  const stagedFiles = splitNullSeparated(out);
  for (const relPath of stagedFiles) {
    let buf = null;
    try {
      buf = runGitBuf(['show', `:${relPath}`]);
    } catch {
      buf = null;
    }
    scanEntry({ label: `${relPath} (staged)`, relPath, buf }, findings);
  }
  return stagedFiles.length;
}

function readStdinWithTimeout(timeoutMs = 250) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    let sawData = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onErr);
      try {
        process.stdin.pause();
      } catch {}
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk) => {
      sawData = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => finish();
    const onErr = () => finish();

    const timer = setTimeout(() => {
      if (!sawData) finish();
    }, timeoutMs);
    timer.unref?.();

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onErr);
    process.stdin.resume();
  });
}

async function collectCommitsToScan(rangeArg) {
  const commits = new Set();

  if (rangeArg) {
    const list = runGitUtf8(['rev-list', rangeArg]).trim();
    for (const sha of list.split(/\r?\n/).filter(Boolean)) commits.add(sha);
    return Array.from(commits);
  }

  // Read git pre-push stdin lines: <local ref> <local sha> <remote ref> <remote sha>
  const stdinText = await readStdinWithTimeout(250);

  const refLines = stdinText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (refLines.length > 0) {
    for (const line of refLines) {
      const parts = line.split(/\s+/);
      if (parts.length < 4) continue;
      const [, localSha, , remoteSha] = parts;
      if (!localSha || localSha === ZERO_SHA) continue;
      try {
        const revArgs =
          !remoteSha || remoteSha === ZERO_SHA
            ? ['rev-list', localSha, '--not', '--remotes']
            : ['rev-list', `${remoteSha}..${localSha}`];
        const out = runGitUtf8(revArgs).trim();
        for (const sha of out.split(/\r?\n/).filter(Boolean)) commits.add(sha);
      } catch {
        // Fallback if remote ref does not exist locally
        try {
          const out = runGitUtf8(['rev-list', localSha, '-n', '50']).trim();
          for (const sha of out.split(/\r?\n/).filter(Boolean)) commits.add(sha);
        } catch {}
      }
    }
    return Array.from(commits);
  }

  // Fallback when --commits is invoked manually without stdin
  try {
    const out = runGitUtf8(['rev-list', '@{u}..HEAD']).trim();
    for (const sha of out.split(/\r?\n/).filter(Boolean)) commits.add(sha);
    return Array.from(commits);
  } catch {
    try {
      const out = runGitUtf8(['rev-list', 'HEAD', '-n', '20']).trim();
      for (const sha of out.split(/\r?\n/).filter(Boolean)) commits.add(sha);
    } catch {}
    return Array.from(commits);
  }
}

async function scanCommits(rangeArg, findings) {
  const commits = await collectCommitsToScan(rangeArg);
  let scannedCount = 0;

  for (const commitSha of commits) {
    const shortSha = commitSha.slice(0, 7);
    let changed = [];
    try {
      const out = runGitUtf8([
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        '-z',
        '--root',
        '--diff-filter=ACMR',
        commitSha,
      ]);
      changed = splitNullSeparated(out);
    } catch {
      continue;
    }

    for (const relPath of changed) {
      let buf = null;
      try {
        buf = runGitBuf(['show', `${commitSha}:${relPath}`]);
      } catch {
        buf = null;
      }
      scanEntry({ label: `${relPath} (commit ${shortSha})`, relPath, buf }, findings);
      scannedCount += 1;
    }
  }

  return { commitCount: commits.length, scannedCount };
}

function scanTrackedWorkingTree(findings) {
  const files = getWorkingTreeFiles();
  for (const relPath of files) {
    const fullPath = path.join(ROOT_DIR, relPath);
    const buf = fs.existsSync(fullPath) ? fs.readFileSync(fullPath) : null;
    scanEntry({ label: relPath, relPath, buf }, findings);
  }
  return files.length;
}

async function main() {
  const args = process.argv.slice(2);
  const isStaged = args.includes('--staged');
  const commitsIdx = args.indexOf('--commits');
  const isCommits = commitsIdx !== -1;
  const rangeArg =
    isCommits && args[commitsIdx + 1] && !args[commitsIdx + 1].startsWith('--')
      ? args[commitsIdx + 1]
      : null;

  const findings = [];
  let summaryText = '';

  if (isStaged) {
    const count = scanStaged(findings);
    summaryText = `Scanned ${count} staged file(s)`;
  } else if (isCommits) {
    const { commitCount, scannedCount } = await scanCommits(rangeArg, findings);
    summaryText = `Scanned ${scannedCount} blob(s) across ${commitCount} commit(s)`;
  } else {
    const count = scanTrackedWorkingTree(findings);
    summaryText = `Scanned ${count} tracked file(s)`;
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

  console.log(
    `[PRIVACY CHECK PASSED] ${summaryText} — no personal info, computer details, or secrets found.`
  );
  process.exit(0);
}

// Allow importing helper functions in unit tests without running CLI
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    console.error('[PRIVACY CHECK ERROR]', err.message);
    process.exit(1);
  });
}
