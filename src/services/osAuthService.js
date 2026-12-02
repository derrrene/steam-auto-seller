import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// --- Static PowerShell scripts (executed via UTF-16LE Base64 -EncodedCommand; zero interpolation!) ---

const PS_CHECK_HELLO_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  '[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null',
  '$op = [Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()',
  '$task = $asTask.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]).Invoke($null, @($op))',
  '$task.Wait() | Out-Null',
  "Write-Output ('HELLO_STATUS=' + $task.Result.ToString())",
].join('\n');

const PS_VERIFY_HELLO_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  '[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null',
  "$msg = if ($env:SAS_AUTH_REASON) { $env:SAS_AUTH_REASON } else { 'Unlock Steam Auto-Seller Vault' }",
  '$op = [Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($msg)',
  '$task = $asTask.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null, @($op))',
  '$task.Wait() | Out-Null',
  "Write-Output ('HELLO_RESULT=' + $task.Result.ToString())",
].join('\n');

// Native Windows Credential Prompt + LogonUserW verification fallback for PCs without Windows Hello configured
const PS_VERIFY_WIN_CRED_SCRIPT = `
$ErrorActionPreference = 'Stop'
$cs = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class SasWinCredVerify {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDUI_INFO {
        public int cbSize;
        public IntPtr hwndParent;
        public string pszMessageText;
        public string pszCaptionText;
        public IntPtr hbmBanner;
    }

    [DllImport("credui.dll", CharSet = CharSet.Unicode)]
    private static extern uint CredUIPromptForWindowsCredentials(
        ref CREDUI_INFO pUiInfo,
        uint dwAuthError,
        ref uint pulAuthPackage,
        IntPtr pvInAuthBuffer,
        uint ulInAuthBufferSize,
        out IntPtr ppvOutAuthBuffer,
        out uint pulOutAuthBufferSize,
        ref bool pfSave,
        uint dwFlags
    );

    [DllImport("credui.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredUnPackAuthenticationBuffer(
        uint dwFlags,
        IntPtr pAuthBuffer,
        uint cbAuthBuffer,
        StringBuilder pszUserName,
        ref int pcchMaxUserName,
        StringBuilder pszDomainName,
        ref int pcchMaxDomainName,
        StringBuilder pszPassword,
        ref int pcchMaxPassword
    );

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LogonUser(
        string lpszUsername,
        string lpszDomain,
        string lpszPassword,
        int dwLogonType,
        int dwLogonProvider,
        out IntPtr phToken
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("ole32.dll")]
    private static extern void CoTaskMemFree(IntPtr pv);

    public static string VerifyCurrentUser(string message) {
        CREDUI_INFO info = new CREDUI_INFO();
        info.cbSize = Marshal.SizeOf(info);
        info.hwndParent = IntPtr.Zero;
        info.pszCaptionText = "Steam Auto-Seller";
        info.pszMessageText = string.IsNullOrEmpty(message) ? "Enter your Windows password to unlock Steam Auto-Seller Vault" : message;

        uint authPkg = 0;
        IntPtr outBuf = IntPtr.Zero;
        uint outSize = 0;
        bool save = false;
        const uint CREDUIWIN_GENERIC = 0x1;

        uint res = CredUIPromptForWindowsCredentials(ref info, 0, ref authPkg, IntPtr.Zero, 0, out outBuf, out outSize, ref save, CREDUIWIN_GENERIC);
        if (res == 1223) return "Canceled";
        if (res != 0) return "PromptFailed:" + res;

        try {
            int uLen = 512, dLen = 512, pLen = 512;
            StringBuilder user = new StringBuilder(uLen);
            StringBuilder domain = new StringBuilder(dLen);
            StringBuilder pass = new StringBuilder(pLen);
            if (!CredUnPackAuthenticationBuffer(0, outBuf, outSize, user, ref uLen, domain, ref dLen, pass, ref pLen)) {
                return "UnpackFailed";
            }

            string enteredUser = user.ToString();
            string enteredDomain = domain.ToString();
            int slash = enteredUser.IndexOf('\\\\');
            if (slash > 0) {
                enteredDomain = enteredUser.Substring(0, slash);
                enteredUser = enteredUser.Substring(slash + 1);
            }
            string expectedUser = Environment.UserName;
            if (!string.Equals(enteredUser, expectedUser, StringComparison.OrdinalIgnoreCase)) {
                return "WrongUser";
            }
            if (string.IsNullOrEmpty(enteredDomain)) {
                enteredDomain = ".";
            }

            IntPtr tok = IntPtr.Zero;
            // LOGON32_LOGON_INTERACTIVE = 2, LOGON32_PROVIDER_DEFAULT = 0
            bool ok = LogonUser(enteredUser, enteredDomain, pass.ToString(), 2, 0, out tok);
            if (!ok) {
                // Fallback for Microsoft accounts / PIN-backed accounts: LOGON32_LOGON_NETWORK = 3
                ok = LogonUser(enteredUser, enteredDomain, pass.ToString(), 3, 0, out tok);
            }
            if (tok != IntPtr.Zero) CloseHandle(tok);
            return ok ? "Verified" : "InvalidCredentials";
        } finally {
            if (outBuf != IntPtr.Zero) CoTaskMemFree(outBuf);
        }
    }
}
"@
Add-Type -TypeDefinition $cs -Language CSharp
$msg = if ($env:SAS_AUTH_REASON) { $env:SAS_AUTH_REASON } else { 'Unlock Steam Auto-Seller Vault' }
Write-Output ('WINCRED_RESULT=' + [SasWinCredVerify]::VerifyCurrentUser($msg))
`;

function encodePowerShellCommand(scriptText) {
  return Buffer.from(scriptText, 'utf16le').toString('base64');
}

// --- RFC 6238 TOTP (6-digit, 30s period, SHA-1) — Compatible with Google/Microsoft Auth, Authy, Apple Passwords ---

export function base32Encode(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(str) {
  const clean = String(str || '')
    .toUpperCase()
    .replace(/[\s=-]+/g, '');
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) {
    throw new Error('Invalid Base32 TOTP secret.');
  }
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx < 0) throw new Error('Invalid Base32 character.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecretBase32(numBytes = 20) {
  return base32Encode(crypto.randomBytes(numBytes));
}

export function buildTotpOtpAuthUri({ secretBase32, accountLabel = 'Vault', issuer = 'Steam Auto-Seller' }) {
  const cleanIssuer = encodeURIComponent(String(issuer || 'Steam Auto-Seller'));
  const cleanLabel = encodeURIComponent(String(accountLabel || 'Vault'));
  const cleanSecret = encodeURIComponent(String(secretBase32 || '').replace(/[\s=-]+/g, '').toUpperCase());
  return `otpauth://totp/${cleanIssuer}:${cleanLabel}?secret=${cleanSecret}&issuer=${cleanIssuer}&algorithm=SHA1&digits=6&period=30`;
}

export function generateTotpCode(secretBase32, nowMs = Date.now(), stepOffset = 0) {
  const key = base32Decode(secretBase32);
  try {
    const counter = Math.floor(nowMs / 1000 / 30) + stepOffset;
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeBigUInt64BE(BigInt(Math.max(0, counter)), 0);
    const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);
    return String(binary % 1_000_000).padStart(6, '0');
  } finally {
    key.fill(0);
  }
}

export function verifyTotpCode(secretBase32, code, { nowMs = Date.now(), window = 1 } = {}) {
  const clean = String(code ?? '').replace(/\s+/g, '').trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const providedBuf = Buffer.from(clean, 'utf8');
  let matched = false;
  for (let delta = -window; delta <= window; delta++) {
    try {
      const expected = generateTotpCode(secretBase32, nowMs, delta);
      const expectedBuf = Buffer.from(expected, 'utf8');
      if (expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)) {
        matched = true;
      }
    } catch {
      return false;
    }
  }
  return matched;
}

export function generateRecoveryCodes(count = 8) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5, 10)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code) {
  return String(code ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(code) {
  const norm = normalizeRecoveryCode(code);
  if (!norm) return '';
  return crypto.createHash('sha256').update(`sas-vault-recovery-v1:${norm}`, 'utf8').digest('hex');
}

export function generateSixDigitTransferCode() {
  return String(crypto.randomInt(100000, 1_000_000));
}

// --- Machine Fingerprint (privacy-safe SHA-256 hash; detects moving vault to a new computer/OS) ---

let cachedMachineFingerprint = null;

function readRawMachineIdentity(platform = process.platform) {
  const parts = [platform, process.arch];
  try {
    parts.push(os.userInfo().username || '');
  } catch {
    parts.push(process.env.USERNAME || process.env.USER || '');
  }

  if (platform === 'win32') {
    try {
      const res = spawnSync(
        'reg.exe',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 5000, windowsHide: true }
      );
      if (res.status === 0 && res.stdout) {
        const m = String(res.stdout).match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/);
        if (m && m[1]) {
          parts.push(`win-guid:${m[1].toLowerCase()}`);
          return parts.join('|');
        }
      }
    } catch {
      // Fall back to hostname below
    }
  } else if (platform === 'linux') {
    for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        if (fs.existsSync(p)) {
          const mid = fs.readFileSync(p, 'utf8').trim();
          if (mid) {
            parts.push(`linux-mid:${mid.toLowerCase()}`);
            return parts.join('|');
          }
        }
      } catch {
        // Try next path
      }
    }
  }

  parts.push(`host:${os.hostname()}`);
  return parts.join('|');
}

export function getMachineFingerprint({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedMachineFingerprint) {
    return cachedMachineFingerprint;
  }
  const raw = readRawMachineIdentity(process.platform);
  cachedMachineFingerprint = crypto
    .createHash('sha256')
    .update(`sas-machine-id-v1:${raw}`, 'utf8')
    .digest('hex');
  return cachedMachineFingerprint;
}

// --- OS Native Biometric / PIN / Password Verification ---

export class OsAuthService {
  constructor({ platform = process.platform } = {}) {
    this.platform = platform;
    this._cachedSupport = null;
  }

  getSupportInfo({ forceRefresh = false } = {}) {
    if (!forceRefresh && this._cachedSupport) {
      return { ...this._cachedSupport };
    }

    if (this.platform === 'win32') {
      try {
        const res = spawnSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(PS_CHECK_HELLO_SCRIPT)],
          { encoding: 'utf8', timeout: 10_000, windowsHide: true }
        );
        const out = String(res.stdout || '');
        if (res.status === 0 && /HELLO_STATUS=Available/i.test(out)) {
          this._cachedSupport = {
            supported: true,
            method: 'windows_hello',
            label: 'Windows Hello (Face / Fingerprint / PIN)',
            reason: null,
          };
          return { ...this._cachedSupport };
        }
      } catch {
        // Fall through to native Windows password prompt
      }

      this._cachedSupport = {
        supported: true,
        method: 'windows_password',
        label: 'Windows Password / PIN',
        reason: null,
      };
      return { ...this._cachedSupport };
    }

    if (this.platform === 'linux') {
      const hasGui = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
      const hasPkexec =
        spawnSync('sh', ['-c', 'command -v pkexec >/dev/null 2>&1'], {
          timeout: 3000,
          stdio: 'ignore',
        }).status === 0;
      if (hasGui && hasPkexec) {
        this._cachedSupport = {
          supported: true,
          method: 'linux_polkit',
          label: 'Linux System Password / Fingerprint',
          reason: null,
        };
        return { ...this._cachedSupport };
      }
      this._cachedSupport = {
        supported: false,
        method: 'none',
        label: 'Unavailable',
        reason: hasGui
          ? 'Polkit (pkexec) is not installed.'
          : 'Headless Linux session (no graphical desktop prompt available).',
      };
      return { ...this._cachedSupport };
    }

    this._cachedSupport = {
      supported: false,
      method: 'none',
      label: 'Unavailable',
      reason: `OS biometric/PIN unlock is not supported on ${this.platform}.`,
    };
    return { ...this._cachedSupport };
  }

  async verifyUser(reason = 'Unlock Steam Auto-Seller Vault') {
    const support = this.getSupportInfo();
    if (!support.supported) {
      return {
        verified: false,
        method: support.method,
        error: support.reason || 'OS sign-in verification is unavailable on this computer.',
      };
    }

    const cleanReason = String(reason || 'Unlock Steam Auto-Seller Vault')
      .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
      .trim()
      .slice(0, 120);

    if (support.method === 'windows_hello') {
      try {
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(PS_VERIFY_HELLO_SCRIPT)],
          {
            timeout: 120_000,
            windowsHide: true,
            env: { ...process.env, SAS_AUTH_REASON: cleanReason },
          }
        );
        const match = String(stdout || '').match(/HELLO_RESULT=(\w+)/);
        const code = match ? match[1] : 'Unknown';
        if (code === 'Verified') {
          return { verified: true, method: 'windows_hello', error: null };
        }
        if (code === 'Canceled') {
          return { verified: false, method: 'windows_hello', canceled: true, error: 'Windows Hello prompt was cancelled.' };
        }
        return {
          verified: false,
          method: 'windows_hello',
          error: `Windows Hello verification did not succeed (${code}). You can unlock with your Master Passphrase instead.`,
        };
      } catch (err) {
        return {
          verified: false,
          method: 'windows_hello',
          error: `Windows Hello verification failed: ${err.message}`,
        };
      }
    }

    if (support.method === 'windows_password') {
      try {
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(PS_VERIFY_WIN_CRED_SCRIPT)],
          {
            timeout: 120_000,
            windowsHide: true,
            env: { ...process.env, SAS_AUTH_REASON: cleanReason },
          }
        );
        const match = String(stdout || '').match(/WINCRED_RESULT=([^\r\n]+)/);
        const code = match ? match[1].trim() : 'Unknown';
        if (code === 'Verified') {
          return { verified: true, method: 'windows_password', error: null };
        }
        if (code === 'Canceled') {
          return { verified: false, method: 'windows_password', canceled: true, error: 'Windows sign-in prompt was cancelled.' };
        }
        return {
          verified: false,
          method: 'windows_password',
          error: `Windows password verification failed (${code}).`,
        };
      } catch (err) {
        return {
          verified: false,
          method: 'windows_password',
          error: `Windows sign-in verification failed: ${err.message}`,
        };
      }
    }

    if (support.method === 'linux_polkit') {
      try {
        const user = os.userInfo().username;
        await execFileAsync('pkexec', ['--user', user, '/bin/true'], {
          timeout: 120_000,
        });
        return { verified: true, method: 'linux_polkit', error: null };
      } catch (err) {
        const canceled = err.code === 126 || err.code === 127;
        return {
          verified: false,
          method: 'linux_polkit',
          canceled,
          error: canceled
            ? 'System authentication prompt was cancelled.'
            : 'Linux system authentication failed.',
        };
      }
    }

    return { verified: false, method: 'none', error: 'Unsupported OS authentication method.' };
  }
}

export const osAuthService = new OsAuthService();
