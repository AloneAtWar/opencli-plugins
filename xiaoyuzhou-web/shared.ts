/**
 * Shared helpers for the `xiaoyuzhou-web` OpenCLI plugin.
 *
 * Design:
 * - Public-first via Next.js SSR (`__NEXT_DATA__`) on `www.xiaoyuzhoufm.com`
 *   (zero login for episode metadata, shownotes, audio download, top-20 hot
 *   comments, and latest-15 podcast episodes).
 * - Optional authenticated enhancement via `~/.opencli/xiaoyuzhou.json`
 *   (populated by `opencli xiaoyuzhou login` via Web SSO QR scan, compatible
 *   with built-in `opencli xiaoyuzhou` commands).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ArgumentError,
  AuthRequiredError,
  CliError,
  CommandExecutionError,
  EXIT_CODES,
  TimeoutError,
  getErrorMessage,
} from '@jackwener/opencli/errors';

export const PLUGIN_PROVIDER = 'xiaoyuzhou-web';
export const XIAOYUZHOU_WEB_ORIGIN = 'https://www.xiaoyuzhoufm.com';
export const XIAOYUZHOU_API_BASE = 'https://api.xiaoyuzhoufm.com';
export const XIAOYUZHOU_WEB_API_BASE = 'https://web-api.xiaoyuzhoufm.com';
export const XIAOYUZHOU_LOGIN_URL =
  'https://accounts.xiaoyuzhoufm.com/login?clientId=xyz-web&redirectURL=https%3A%2F%2Fwww.xiaoyuzhoufm.com';

export const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const APP_UA = 'Xiaoyuzhou/2.98.0 (build:2908; iOS 26.2.1)';
export const DEFAULT_DEVICE_ID = '81ADBFD6-6921-482B-9AB9-A29E7CC7BB55';
export const TOKEN_TTL_MS = 20 * 60 * 1000;
export const REFRESH_SKEW_MS = 60 * 1000;
export const REQUEST_TIMEOUT_SEC = 25;

const HEX24_RE = /^[0-9a-f]{24}$/i;
const EPISODE_URL_RE = /xiaoyuzhoufm\.com\/episodes?\/([0-9a-f]{24})/i;
const PODCAST_URL_RE = /xiaoyuzhoufm\.com\/podcasts?\/([0-9a-f]{24})/i;
const SHORT_LINK_RE = /https?:\/\/(?:www\.)?xyzfm\.link\/[^\s"'<>]+/i;
const ANY_XYZ_URL_RE = /https?:\/\/(?:[a-z0-9-]+\.)?(?:xiaoyuzhoufm\.com|xyzfm\.link)\/[^\s"'<>]+/i;
const NEXT_DATA_RE = /<script\s+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i;

export interface XiaoyuzhouCredentials {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  device_id: string;
  device_properties: string;
}

export interface PayClassification {
  payType: string;
  podcastPayType: string;
  trialType: string | null;
  isPayContent: boolean;
  isFreeAccess: boolean;
  isTrialOnly: boolean;
  isPaidLocked: boolean;
  audioUrl: string;
  fullDurationSec: number | null;
  trialFromSec: number | null;
  trialToSec: number | null;
}

export function getCredentialFilePath(): string {
  return path.join(os.homedir(), '.opencli', 'xiaoyuzhou.json');
}

function coerceFiniteNumber(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeCredentials(raw: Record<string, unknown> = {}): XiaoyuzhouCredentials {
  const lastUpdatedTs = coerceFiniteNumber(raw.last_updated_ts ?? raw.lastUpdatedTs);
  let expiresAt = coerceFiniteNumber(raw.expires_at ?? raw.expiresAt);
  if (expiresAt > 0 && expiresAt < 10_000_000_000) {
    expiresAt *= 1000;
  }
  if (!expiresAt && lastUpdatedTs > 0) {
    expiresAt = lastUpdatedTs * 1000 + TOKEN_TTL_MS;
  }
  return {
    access_token: String(raw.access_token ?? raw.accessToken ?? '').trim(),
    refresh_token: String(raw.refresh_token ?? raw.refreshToken ?? '').trim(),
    expires_at: expiresAt,
    device_id: String(raw.device_id ?? raw.deviceId ?? DEFAULT_DEVICE_ID).trim() || DEFAULT_DEVICE_ID,
    device_properties: String(raw.device_properties ?? raw.deviceProperties ?? ''),
  };
}

export function loadCredentialsOptional(): XiaoyuzhouCredentials | null {
  const filePath = getCredentialFilePath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const creds = normalizeCredentials(parsed as Record<string, unknown>);
    if (!creds.access_token || !creds.refresh_token) return null;
    return creds;
  } catch {
    return null;
  }
}

export function requireCredentials(): XiaoyuzhouCredentials {
  const creds = loadCredentialsOptional();
  if (!creds) {
    throw new AuthRequiredError(
      'xiaoyuzhoufm.com',
      `Missing Xiaoyuzhou credentials at ${getCredentialFilePath()}`,
      'Run `opencli xiaoyuzhou login` to sign in via QR code, or fall back to audio download + ASR.',
    );
  }
  return creds;
}

export function saveCredentials(creds: XiaoyuzhouCredentials): string {
  const filePath = getCredentialFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = `${JSON.stringify(
    {
      access_token: creds.access_token,
      refresh_token: creds.refresh_token,
      expires_at: creds.expires_at,
      device_id: creds.device_id || DEFAULT_DEVICE_ID,
      device_properties: creds.device_properties ?? '',
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(filePath, body, { encoding: 'utf-8', mode: 0o600 });
  return filePath;
}

export function shouldRefreshCredentials(creds: XiaoyuzhouCredentials, now = Date.now()): boolean {
  return Number.isFinite(creds.expires_at) && creds.expires_at > 0 && now >= creds.expires_at - REFRESH_SKEW_MS;
}

export function buildAppHeaders(
  creds: XiaoyuzhouCredentials,
  options: { contentType?: string; includeLocalTime?: boolean; includeRefreshToken?: boolean } = {},
): Record<string, string> {
  const { contentType = 'application/json', includeLocalTime = false, includeRefreshToken = false } = options;
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'User-Agent': APP_UA,
    Market: 'AppStore',
    'App-BuildNo': '2908',
    OS: 'ios',
    Manufacturer: 'Apple',
    BundleID: 'app.podcast.cosmos',
    'abtest-info': '{"old_user_discovery_feed":"enable"}',
    'Accept-Language': 'zh-Hans-CN;q=1.0, en-US;q=0.9',
    Model: 'iPhone18,1',
    'app-permissions': '100000',
    Accept: '*/*',
    'App-Version': '2.98.0',
    WifiConnected: 'true',
    'OS-Version': '26.2.1',
    'x-custom-xiaoyuzhou-app-dev': '',
    'x-jike-device-id': creds.device_id || DEFAULT_DEVICE_ID,
    'x-jike-device-properties': creds.device_properties ?? '',
  };
  if (creds.access_token) {
    headers['x-jike-access-token'] = creds.access_token;
  }
  if (includeRefreshToken && creds.refresh_token) {
    headers['x-jike-refresh-token'] = creds.refresh_token;
  }
  if (includeLocalTime) {
    headers['Local-Time'] = new Date().toISOString();
    headers.Timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  }
  return headers;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutSec = REQUEST_TIMEOUT_SEC): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: unknown) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new TimeoutError(`Request to ${url}`, timeoutSec);
    }
    throw new CommandExecutionError(`Network request failed for ${url}: ${getErrorMessage(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshCredentials(creds: XiaoyuzhouCredentials): Promise<XiaoyuzhouCredentials> {
  if (!creds.refresh_token) {
    throw new AuthRequiredError(
      'xiaoyuzhoufm.com',
      'Xiaoyuzhou refresh_token is missing.',
      'Run `opencli xiaoyuzhou login` to re-authenticate via QR code.',
    );
  }
  const endpoints = [
    `${XIAOYUZHOU_API_BASE}/app_auth_tokens.refresh`,
    `${XIAOYUZHOU_WEB_API_BASE}/app_auth_tokens.refresh`,
  ];
  let lastError = 'unknown error';
  for (const url of endpoints) {
    const headers = buildAppHeaders(creds, {
      contentType: 'application/x-www-form-urlencoded; charset=utf-8',
      includeLocalTime: true,
      includeRefreshToken: true,
    });
    if (url.startsWith(XIAOYUZHOU_WEB_API_BASE)) {
      headers['x-jike-allow-app-token-in-cookie'] = 'true';
    }
    let resp: Response;
    try {
      resp = await fetchWithTimeout(url, { method: 'POST', headers }, 20);
    } catch (err) {
      lastError = getErrorMessage(err);
      continue;
    }
    const text = await resp.text();
    if (!resp.ok) {
      lastError = `HTTP ${resp.status}${text ? `: ${text.slice(0, 120)}` : ''}`;
      continue;
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const nextAccess = String(parsed['x-jike-access-token'] ?? '').trim();
      const nextRefresh = String(parsed['x-jike-refresh-token'] ?? '').trim();
      if (nextAccess && nextRefresh) {
        const nextCreds = normalizeCredentials({
          ...creds,
          access_token: nextAccess,
          refresh_token: nextRefresh,
          expires_at: Date.now() + TOKEN_TTL_MS,
        });
        saveCredentials(nextCreds);
        return nextCreds;
      }
      lastError = 'Refresh response did not include refreshed tokens';
    } catch (err) {
      lastError = `Invalid JSON from refresh endpoint: ${getErrorMessage(err)}`;
    }
  }
  throw new AuthRequiredError(
    'xiaoyuzhoufm.com',
    `Xiaoyuzhou token refresh failed (${lastError}).`,
    'Run `opencli xiaoyuzhou login` to re-authenticate via QR code.',
  );
}

export async function requestXiaoyuzhouApi(
  endpoint: string,
  options: {
    method?: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
    credentials?: XiaoyuzhouCredentials;
  } = {},
): Promise<{ credentials: XiaoyuzhouCredentials; raw: any; data: any }> {
  let creds = options.credentials ?? requireCredentials();
  if (shouldRefreshCredentials(creds)) {
    creds = await refreshCredentials(creds);
  }
  const url = new URL(endpoint, XIAOYUZHOU_API_BASE);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const doReq = (c: XiaoyuzhouCredentials) =>
    fetchWithTimeout(
      url.toString(),
      {
        method: options.method ?? 'GET',
        headers: buildAppHeaders(c, { contentType: 'application/json', includeLocalTime: true }),
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      },
      REQUEST_TIMEOUT_SEC,
    );

  let resp = await doReq(creds);
  if (resp.status === 401) {
    creds = await refreshCredentials(creds);
    resp = await doReq(creds);
  }
  const text = await resp.text();
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      throw new AuthRequiredError(
        'xiaoyuzhoufm.com',
        `Xiaoyuzhou API rejected credentials with HTTP ${resp.status}.`,
        'Run `opencli xiaoyuzhou login` to refresh credentials.',
      );
    }
    throw new CommandExecutionError(
      `Xiaoyuzhou API ${endpoint} failed with HTTP ${resp.status}${text ? `: ${text.slice(0, 180)}` : ''}`,
    );
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new CommandExecutionError(`Xiaoyuzhou API ${endpoint} returned non-JSON: ${getErrorMessage(err)}`);
  }
  const code = parsed?.code;
  if (code !== undefined && code !== null) {
    const num = Number(code);
    if (num === 401 || num === 403) {
      throw new AuthRequiredError(
        'xiaoyuzhoufm.com',
        `Xiaoyuzhou API rejected credentials (service code ${num}).`,
        'Run `opencli xiaoyuzhou login` to refresh credentials.',
      );
    }
    if (Number.isFinite(num) && num !== 0 && num !== 200) {
      throw new CommandExecutionError(parsed?.message || parsed?.msg || `Xiaoyuzhou API service error ${num}`);
    }
  }
  if (parsed?.success === false) {
    throw new CommandExecutionError(parsed?.message || parsed?.msg || 'Xiaoyuzhou API returned success=false');
  }
  return { credentials: creds, raw: parsed, data: parsed?.data };
}

async function resolveShortLink(shortUrl: string): Promise<string> {
  const resp = await fetchWithTimeout(
    shortUrl,
    { method: 'GET', redirect: 'follow', headers: { 'User-Agent': WEB_UA } },
    15,
  );
  // Drain/cancel body to avoid leaking sockets
  try {
    await resp.body?.cancel();
  } catch {}
  return resp.url || shortUrl;
}

export async function resolveEpisodeId(rawInput: string): Promise<string> {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    throw new ArgumentError('Episode ID or URL must not be empty.');
  }
  if (HEX24_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const directEp = trimmed.match(EPISODE_URL_RE);
  if (directEp) {
    return directEp[1].toLowerCase();
  }
  const shortMatch = trimmed.match(SHORT_LINK_RE);
  if (shortMatch) {
    const finalUrl = await resolveShortLink(shortMatch[0]);
    const redirectedEp = finalUrl.match(EPISODE_URL_RE);
    if (redirectedEp) return redirectedEp[1].toLowerCase();
    const redirectedPod = finalUrl.match(PODCAST_URL_RE);
    if (redirectedPod) {
      throw new ArgumentError(
        `Short link resolved to a podcast page (${redirectedPod[1]}), not an episode.`,
        `Run \`opencli xiaoyuzhou podcast-episodes ${redirectedPod[1]}\` to list its episodes.`,
      );
    }
    throw new ArgumentError(`Short link did not resolve to a Xiaoyuzhou episode URL: ${finalUrl}`);
  }
  const directPod = trimmed.match(PODCAST_URL_RE);
  if (directPod) {
    throw new ArgumentError(
      `Expected an episode URL/ID, but got a podcast URL (${directPod[1]}).`,
      `Run \`opencli xiaoyuzhou podcast-episodes ${directPod[1]}\` to list episodes first.`,
    );
  }
  const urlInText = trimmed.match(ANY_XYZ_URL_RE);
  if (urlInText && urlInText[0] !== trimmed) {
    return resolveEpisodeId(urlInText[0]);
  }
  throw new ArgumentError(
    `Cannot extract a Xiaoyuzhou episode ID from: "${trimmed}"`,
    'Pass a Xiaoyuzhou episode URL (https://www.xiaoyuzhoufm.com/episode/<24-hex-id>), xyzfm.link short link, or 24-character hex eid.',
  );
}

export async function resolvePodcastId(rawInput: string): Promise<string> {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    throw new ArgumentError('Podcast ID or URL must not be empty.');
  }
  if (HEX24_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const directPod = trimmed.match(PODCAST_URL_RE);
  if (directPod) {
    return directPod[1].toLowerCase();
  }
  const shortMatch = trimmed.match(SHORT_LINK_RE);
  if (shortMatch) {
    const finalUrl = await resolveShortLink(shortMatch[0]);
    const redirectedPod = finalUrl.match(PODCAST_URL_RE);
    if (redirectedPod) return redirectedPod[1].toLowerCase();
    throw new ArgumentError(`Short link did not resolve to a Xiaoyuzhou podcast URL: ${finalUrl}`);
  }
  const urlInText = trimmed.match(ANY_XYZ_URL_RE);
  if (urlInText && urlInText[0] !== trimmed) {
    return resolvePodcastId(urlInText[0]);
  }
  throw new ArgumentError(
    `Cannot extract a Xiaoyuzhou podcast ID from: "${trimmed}"`,
    'Pass a Xiaoyuzhou podcast URL (https://www.xiaoyuzhoufm.com/podcast/<24-hex-id>) or 24-character hex pid.',
  );
}

async function fetchNextDataPageProps(url: string): Promise<Record<string, any>> {
  const resp = await fetchWithTimeout(
    url,
    {
      method: 'GET',
      headers: {
        'User-Agent': WEB_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    },
    REQUEST_TIMEOUT_SEC,
  );
  const html = await resp.text();
  if (resp.status === 404) {
    throw new CliError('NOT_FOUND', `Xiaoyuzhou page not found: ${url}`, 'Verify that the episode/podcast ID exists and is public.', EXIT_CODES.EMPTY_RESULT);
  }
  if (!resp.ok) {
    throw new CommandExecutionError(`Failed to fetch ${url}: HTTP ${resp.status}`);
  }
  const m = html.match(NEXT_DATA_RE);
  if (!m) {
    throw new CommandExecutionError(
      `Could not locate __NEXT_DATA__ payload in ${url}.`,
      'Xiaoyuzhou web page structure may have changed or returned an interstitial page.',
    );
  }
  let parsed: any;
  try {
    parsed = JSON.parse(m[1]);
  } catch (err) {
    throw new CommandExecutionError(`Failed to parse __NEXT_DATA__ JSON from ${url}: ${getErrorMessage(err)}`);
  }
  const pageProps = parsed?.props?.pageProps;
  if (!pageProps || typeof pageProps !== 'object') {
    throw new CommandExecutionError(`Missing props.pageProps in __NEXT_DATA__ from ${url}.`);
  }
  if (Number(pageProps.statusCode) === 404) {
    throw new CliError('NOT_FOUND', `Xiaoyuzhou resource not found: ${url}`, 'Check the episode or podcast ID.', EXIT_CODES.EMPTY_RESULT);
  }
  return pageProps;
}

export async function fetchEpisodePageProps(eid: string): Promise<{ episode: any; comments: any[] }> {
  const pageProps = await fetchNextDataPageProps(`${XIAOYUZHOU_WEB_ORIGIN}/episode/${eid}`);
  const episode = pageProps.episode;
  if (!episode || typeof episode !== 'object') {
    throw new CliError('NOT_FOUND', `Episode ${eid} not found in page payload.`, 'Check the episode ID or URL.', EXIT_CODES.EMPTY_RESULT);
  }
  const comments = Array.isArray(pageProps.comments) ? pageProps.comments : [];
  return { episode, comments };
}

export async function fetchPodcastPageProps(pid: string): Promise<{ podcast: any; episodes: any[] }> {
  const pageProps = await fetchNextDataPageProps(`${XIAOYUZHOU_WEB_ORIGIN}/podcast/${pid}`);
  const podcast = pageProps.podcast;
  if (!podcast || typeof podcast !== 'object') {
    throw new CliError('NOT_FOUND', `Podcast ${pid} not found in page payload.`, 'Check the podcast ID or URL.', EXIT_CODES.EMPTY_RESULT);
  }
  const episodes = Array.isArray(podcast.episodes)
    ? podcast.episodes
    : Array.isArray(pageProps.episodes)
      ? pageProps.episodes
      : [];
  return { podcast, episodes };
}

/** Format an ISO UTC timestamp as UTC+8 `YYYY-MM-DD` (matches Xiaoyuzhou display date). */
export function formatDateUtc8(iso: string | undefined | null): string {
  if (!iso) return '';
  const ts = Date.parse(String(iso));
  if (!Number.isFinite(ts)) {
    const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  }
  const shifted = new Date(ts + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Format an ISO UTC timestamp as UTC+8 `YYYY-MM-DD HH:MM`. */
export function formatDateTimeUtc8(iso: string | undefined | null): string {
  if (!iso) return '';
  const ts = Date.parse(String(iso));
  if (!Number.isFinite(ts)) return String(iso);
  const shifted = new Date(ts + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const mo = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const h = String(shifted.getUTCHours()).padStart(2, '0');
  const mi = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${y}-${mo}-${d} ${h}:${mi}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return '-';
  }
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, ent: string) => {
    const lower = ent.toLowerCase();
    if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const cp = parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    if (lower.startsWith('#')) {
      const cp = parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

export function htmlToPlainText(html: string | undefined | null): string {
  const raw = String(html ?? '').trim();
  if (!raw) return '';
  const withBreaks = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|blockquote|section|article|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(withBreaks)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function classifyPayStatus(ep: any): PayClassification {
  const payType = String(ep?.payType ?? 'FREE').trim() || 'FREE';
  const podcastPayType = String(ep?.podcast?.payType ?? 'FREE').trim() || 'FREE';
  const trial = ep?.trial && typeof ep.trial === 'object' ? ep.trial : null;
  const trialType = trial?.type ? String(trial.type).trim() : null;

  const isPayContent = payType === 'PAY_EPISODE' || payType === 'PAY_PODCAST_EPISODE' || podcastPayType === 'PAY_PODCAST';
  const isFreeAccess =
    !isPayContent ||
    trialType === 'ALL_ALLOWED' ||
    (payType === 'PAY_PODCAST_EPISODE' && Boolean(trialType && trialType !== 'NOT_ALLOWED'));
  const isTrialOnly = isPayContent && !isFreeAccess && trialType === 'PARTIAL_ALLOWED';
  const isPaidLocked = isPayContent && !isFreeAccess && !isTrialOnly;

  const directUrl = String(ep?.media?.source?.url || ep?.enclosure?.url || '').trim();
  const trialUrl = String(trial?.segment || '').trim();
  const audioUrl = isTrialOnly ? trialUrl || directUrl : directUrl || trialUrl;

  const rawDuration = Number(trial?.fullDuration ?? ep?.duration ?? 0);
  const fullDurationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : null;
  const trialFromSec = trial?.from !== undefined && Number.isFinite(Number(trial.from)) ? Number(trial.from) : null;
  const trialToSec = trial?.to !== undefined && Number.isFinite(Number(trial.to)) ? Number(trial.to) : null;

  return {
    payType,
    podcastPayType,
    trialType,
    isPayContent,
    isFreeAccess,
    isTrialOnly,
    isPaidLocked,
    audioUrl,
    fullDurationSec,
    trialFromSec,
    trialToSec,
  };
}

export function extractPodcasterNames(epOrPod: any): string[] {
  const pod = epOrPod?.podcast ?? epOrPod;
  const list = Array.isArray(pod?.podcasters) ? pod.podcasters : [];
  const names: string[] = [];
  for (const item of list) {
    const nick = String(item?.nickname ?? item?.name ?? '').trim();
    if (nick && !names.includes(nick)) names.push(nick);
  }
  return names;
}

export function normalizeEpisodeRecord(
  ep: any,
  eidFallback: string,
  options: { includeShownotes?: boolean } = {},
): Record<string, unknown> {
  const eid = String(ep?.eid || eidFallback).trim();
  const pid = String(ep?.pid || ep?.podcast?.pid || '').trim();
  const pay = classifyPayStatus(ep);
  const podcastTitle = String(ep?.podcast?.title || '').trim();
  const podcastAuthor = String(ep?.podcast?.author || '').trim();
  const podcasters = extractPodcasterNames(ep);
  const pubDateIso = String(ep?.pubDate || '').trim();
  const shownotesPlain = String(ep?.description || '').trim() || htmlToPlainText(ep?.shownotes);
  const mediaId = String(ep?.transcript?.mediaId || ep?.media?.id || ep?.transcriptMediaId || '').trim();

  const record: Record<string, unknown> = {
    eid,
    pid,
    title: String(ep?.title || eid).trim(),
    podcast: podcastTitle,
    author: podcastTitle || podcastAuthor,
    podcast_author: podcastAuthor,
    podcasters,
    duration_sec: pay.fullDurationSec,
    duration: formatDuration(pay.fullDurationSec),
    publish_date: formatDateUtc8(pubDateIso),
    pub_date_iso: pubDateIso,
    plays: Number(ep?.playCount ?? 0) || 0,
    comments: Number(ep?.commentCount ?? 0) || 0,
    likes: Number(ep?.clapCount ?? 0) || 0,
    favorites: Number(ep?.favoriteCount ?? 0) || 0,
    podcast_subscribers: Number(ep?.podcast?.subscriptionCount ?? 0) || 0,
    podcast_episodes: Number(ep?.podcast?.episodeCount ?? 0) || 0,
    pay_type: pay.payType,
    podcast_pay_type: pay.podcastPayType,
    trial_type: pay.trialType,
    is_trial: pay.isTrialOnly,
    is_paid_locked: pay.isPaidLocked,
    is_private_media: Boolean(ep?.isPrivateMedia),
    has_video: Boolean(ep?.video?.available),
    is_transcript_enabled: Boolean(ep?.isTranscriptEnabled || ep?.transcript?.mediaId),
    transcript_media_id: mediaId,
    audio_url: pay.audioUrl,
    audio_mime_type: String(ep?.media?.mimeType || ''),
    audio_size_bytes: Number(ep?.media?.size ?? 0) || null,
    url: `${XIAOYUZHOU_WEB_ORIGIN}/episode/${eid}`,
    podcast_url: pid ? `${XIAOYUZHOU_WEB_ORIGIN}/podcast/${pid}` : '',
    plugin_provider: PLUGIN_PROVIDER,
  };
  if (options.includeShownotes !== false) {
    record.shownotes_text = shownotesPlain;
  }
  return record;
}

export function normalizeCommentRecord(item: any, rank: number): Record<string, unknown> | null {
  if (!item || typeof item !== 'object') return null;
  const text = String(item.text ?? item.content ?? '').trim();
  if (!text) return null;
  const rpid = String(item.id ?? item.rpid ?? rank).trim();
  const author = String(item.author?.nickname ?? item.author?.name ?? item.author ?? '').trim();
  const likes = Number(item.likeCount ?? item.likes ?? 0) || 0;
  const replies = Number(item.threadReplyCount ?? item.replyCount ?? item.replies ?? 0) || 0;
  const createdAt = formatDateTimeUtc8(item.createdAt ?? item.created_at ?? '');
  return {
    rank,
    rpid,
    author,
    text,
    likes,
    replies,
    created_at: createdAt,
    pinned: Boolean(item.pinned),
  };
}

export function sanitizeFilename(raw: string, maxLen = 80): string {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  return cleaned.slice(0, maxLen).trim() || 'episode';
}

export function inferAudioExt(audioUrl: string, contentType = ''): string {
  try {
    const pathname = new URL(audioUrl).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (ext && ['.m4a', '.mp3', '.aac', '.wav', '.flac', '.ogg', '.opus', '.mp4'].includes(ext)) {
      return ext;
    }
  } catch {}
  const ct = contentType.toLowerCase();
  if (ct.includes('mpeg') || ct.includes('mp3')) return '.mp3';
  if (ct.includes('aac')) return '.aac';
  if (ct.includes('ogg')) return '.ogg';
  if (ct.includes('opus')) return '.opus';
  if (ct.includes('wav')) return '.wav';
  if (ct.includes('flac')) return '.flac';
  return '.m4a';
}
