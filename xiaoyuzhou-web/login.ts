/**
 * Xiaoyuzhou Web SSO login (`opencli xiaoyuzhou login`) & credential status (`opencli xiaoyuzhou whoami`).
 *
 * Uses `https://accounts.xiaoyuzhoufm.com/login` (QR code or SMS) via OpenCLI's
 * browser bridge to extract `.xiaoyuzhoufm.com` session tokens and persist them
 * into `~/.opencli/xiaoyuzhou.json` — eliminating the need for mobile packet
 * capture while remaining 100% compatible with built-in `opencli xiaoyuzhou`.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  TimeoutError,
} from '@jackwener/opencli/errors';
import {
  DEFAULT_DEVICE_ID,
  TOKEN_TTL_MS,
  WEB_UA,
  XIAOYUZHOU_LOGIN_URL,
  XIAOYUZHOU_WEB_API_BASE,
  XIAOYUZHOU_WEB_ORIGIN,
  getCredentialFilePath,
  loadCredentialsOptional,
  normalizeCredentials,
  refreshCredentials,
  saveCredentials,
  shouldRefreshCredentials,
  type XiaoyuzhouCredentials,
} from './shared.js';

const DEFAULT_TIMEOUT_SEC = 300;
const POLL_INTERVAL_SEC = 2;

async function readTokensFromPage(page: any): Promise<{ access: string; refresh: string }> {
  let access = '';
  let refresh = '';
  try {
    const cookies = await page.getCookies({ url: XIAOYUZHOU_WEB_ORIGIN });
    if (Array.isArray(cookies)) {
      for (const c of cookies) {
        if (c?.name === 'x-jike-access-token' && c.value) access = decodeURIComponent(String(c.value));
        if (c?.name === 'x-jike-refresh-token' && c.value) refresh = decodeURIComponent(String(c.value));
      }
    }
  } catch {
    // Fallback to document.cookie when getCookies is unavailable
  }
  if (!access || !refresh) {
    try {
      const docTokens = await page.evaluate(`(() => {
        const out = { access: '', refresh: '' };
        for (const pair of (document.cookie || '').split(';')) {
          const i = pair.indexOf('=');
          if (i === -1) continue;
          const k = pair.slice(0, i).trim();
          const v = pair.slice(i + 1).trim();
          if (k === 'x-jike-access-token') out.access = decodeURIComponent(v);
          if (k === 'x-jike-refresh-token') out.refresh = decodeURIComponent(v);
        }
        return out;
      })()`);
      if (!access && docTokens?.access) access = String(docTokens.access);
      if (!refresh && docTokens?.refresh) refresh = String(docTokens.refresh);
    } catch {}
  }
  return { access: access.trim(), refresh: refresh.trim() };
}

async function verifyWebUser(creds: XiaoyuzhouCredentials): Promise<{ uid: string; nickname: string } | null> {
  const cookieHeader = `x-jike-access-token=${encodeURIComponent(creds.access_token)}; x-jike-refresh-token=${encodeURIComponent(creds.refresh_token)}`;
  const resp = await fetch(`${XIAOYUZHOU_WEB_API_BASE}/web/user/get-me`, {
    method: 'GET',
    headers: {
      'User-Agent': WEB_UA,
      Origin: XIAOYUZHOU_WEB_ORIGIN,
      Referer: `${XIAOYUZHOU_WEB_ORIGIN}/`,
      Cookie: cookieHeader,
      'x-jike-allow-app-token-in-cookie': 'true',
      'x-jike-access-token': creds.access_token,
    },
  });
  if (!resp.ok) return null;
  try {
    const parsed = (await resp.json()) as { data?: { uid?: string; nickname?: string } };
    const u = parsed?.data;
    if (!u || !u.uid) return null;
    return {
      uid: String(u.uid),
      nickname: String(u.nickname || ''),
    };
  } catch {
    return null;
  }
}

cli({
  site: 'xiaoyuzhou',
  name: 'whoami',
  access: 'read',
  description: 'Check local Xiaoyuzhou credential status (~/.opencli/xiaoyuzhou.json)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.LOCAL,
  browser: false,
  example: 'opencli xiaoyuzhou whoami -f json',
  args: [],
  columns: ['logged_in', 'uid', 'nickname', 'credentials_file'],
  func: async () => {
    const filePath = getCredentialFilePath();
    let creds = loadCredentialsOptional();
    if (!creds) {
      return {
        logged_in: false,
        uid: '',
        nickname: '',
        credentials_file: filePath,
        hint: 'Run `opencli xiaoyuzhou login` to sign in via QR code.',
      };
    }
    if (shouldRefreshCredentials(creds)) {
      try {
        creds = await refreshCredentials(creds);
      } catch {
        // Proceed to verify below
      }
    }
    let user = await verifyWebUser(creds);
    if (!user) {
      try {
        creds = await refreshCredentials(creds);
        user = await verifyWebUser(creds);
      } catch {
        user = null;
      }
    }
    if (!user) {
      throw new AuthRequiredError(
        'xiaoyuzhoufm.com',
        `Stored credentials in ${filePath} are expired or invalid.`,
        'Run `opencli xiaoyuzhou login` to re-authenticate via QR code.',
      );
    }
    return {
      logged_in: true,
      uid: user.uid,
      nickname: user.nickname,
      credentials_file: filePath,
    };
  },
});

cli({
  site: 'xiaoyuzhou',
  name: 'login',
  access: 'write',
  description:
    'Open Xiaoyuzhou Web SSO (QR code / SMS), wait for login, and sync tokens to ~/.opencli/xiaoyuzhou.json',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  defaultWindowMode: 'foreground',
  siteSession: 'persistent',
  example: 'opencli xiaoyuzhou login',
  args: [
    {
      name: 'timeout',
      type: 'int',
      default: DEFAULT_TIMEOUT_SEC,
      help: `Max seconds to wait for QR/SMS login (default: ${DEFAULT_TIMEOUT_SEC})`,
    },
    {
      name: 'force',
      type: 'boolean',
      default: false,
      help: 'Open login page even if browser cookies already contain an active session',
    },
  ],
  columns: ['status', 'logged_in', 'uid', 'nickname', 'credentials_file'],
  func: async (page, args) => {
    if (!page) {
      throw new CommandExecutionError('Browser bridge is required for `opencli xiaoyuzhou login`.');
    }
    const timeoutSec = Number(args.timeout ?? DEFAULT_TIMEOUT_SEC);
    if (!Number.isFinite(timeoutSec) || timeoutSec < 10) {
      throw new ArgumentError('--timeout must be at least 10 seconds.');
    }
    const force = args.force === true;

    const tryCaptureAndSave = async () => {
      const tokens = await readTokensFromPage(page);
      if (!tokens.access || !tokens.refresh) return null;
      const existing = loadCredentialsOptional();
      const creds = normalizeCredentials({
        access_token: tokens.access,
        refresh_token: tokens.refresh,
        expires_at: Date.now() + TOKEN_TTL_MS,
        device_id: existing?.device_id || DEFAULT_DEVICE_ID,
        device_properties: existing?.device_properties || '',
      });
      const user = await verifyWebUser(creds);
      if (!user) return null;
      const credentialsFile = saveCredentials(creds);
      return { user, credentialsFile };
    };

    if (!force) {
      const already = await tryCaptureAndSave();
      if (already) {
        return {
          status: 'already_logged_in',
          logged_in: true,
          uid: already.user.uid,
          nickname: already.user.nickname,
          credentials_file: already.credentialsFile,
        };
      }
    }

    await page.goto(XIAOYUZHOU_LOGIN_URL);
    await page.wait(1.5);
    // Best-effort switch to QR code tab so the user can scan immediately
    try {
      await page.evaluate(`(() => {
        for (const el of document.querySelectorAll('label, button, span, div')) {
          if ((el.textContent || '').trim() === '扫码登录') {
            el.click();
            return true;
          }
        }
        return false;
      })()`);
    } catch {}

    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      const remainingSec = Math.max(0.2, (deadline - Date.now()) / 1000);
      await page.wait(Math.min(POLL_INTERVAL_SEC, remainingSec));
      const captured = await tryCaptureAndSave();
      if (captured) {
        return {
          status: 'login_complete',
          logged_in: true,
          uid: captured.user.uid,
          nickname: captured.user.nickname,
          credentials_file: captured.credentialsFile,
        };
      }
    }

    throw new TimeoutError(
      'xiaoyuzhou login',
      timeoutSec,
      'Scan the QR code with the Xiaoyuzhou App (or complete SMS login) and retry `opencli xiaoyuzhou login`.',
    );
  },
});
