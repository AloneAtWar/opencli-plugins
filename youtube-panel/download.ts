/**
 * YouTube video/audio downloader using live browser cookies via OpenCLI Browser Bridge.
 *
 * Reads active `youtube.com` cookies strictly in memory through the connected
 * OpenCLI browser extension (`page.getCookies`, `navigateBefore: false`),
 * writes an ephemeral `0o600` Netscape cookie file for `yt-dlp`, and deletes
 * it immediately in `finally`.
 *
 * Why this exists:
 * - Bypasses YouTube bot checks (`Sign in to confirm you're not a bot`)
 * - Avoids Windows Chrome SQLite cookie locks (`Could not copy Chrome cookie
 *   database`) and Chrome 127+ App-Bound Encryption (`v20` cookies)
 * - Avoids stale plaintext `cookies.txt` files on disk
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  AuthRequiredError,
  CliError,
  CommandExecutionError,
  EXIT_CODES,
  TimeoutError,
  getErrorMessage,
} from '@jackwener/opencli/errors';
import { checkYtdlp, exportCookiesToNetscape } from '@jackwener/opencli/download';
import type { BrowserCookie, IPage } from '@jackwener/opencli/types';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MEDIA_EXTS = new Set([
  '.mp4',
  '.mkv',
  '.webm',
  '.m4a',
  '.mp3',
  '.opus',
  '.ogg',
  '.aac',
  '.wav',
  '.flac',
]);

const QUALITY_PRESETS: Record<string, string> = {
  audio: 'bestaudio[ext=m4a]/bestaudio/best',
  '480p': 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480]/best',
  '720p': 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720]/best',
  '1080p': 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080]/best',
  best: 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
};

const AUTH_ERROR_RE =
  /sign in to confirm you['’]?re not a bot|sign in to confirm your age|members-only|join this channel to get access|private video|login required|cookies are no longer valid/i;

function parseVideoId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new ArgumentError('url must not be empty');
  }
  if (VIDEO_ID_RE.test(trimmed)) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ArgumentError(`Invalid YouTube URL or video ID: "${trimmed}"`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
    const id = parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
    if (VIDEO_ID_RE.test(id)) return id;
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    const v = parsed.searchParams.get('v') ?? '';
    if (VIDEO_ID_RE.test(v)) return v;
    const pathMatch = parsed.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
    if (pathMatch && VIDEO_ID_RE.test(pathMatch[1])) {
      return pathMatch[1];
    }
  }
  throw new ArgumentError(`Cannot extract a valid 11-character YouTube video ID from: "${trimmed}"`);
}

function hasExecutable(cmd: string): boolean {
  try {
    execFileSync(os.platform() === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function resolveJsRuntime(raw: string): string | null {
  const val = raw.trim();
  const lower = val.toLowerCase();
  if (!val || lower === 'none') return null;
  if (lower === 'auto') {
    if (hasExecutable('node')) return 'node';
    if (hasExecutable('deno')) return 'deno';
    return null;
  }
  return val;
}

function resolveFormat(rawQuality: string): string {
  const q = rawQuality.trim() || 'best';
  return QUALITY_PRESETS[q.toLowerCase()] ?? q;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  return u === 0 ? `${Math.round(val)}B` : `${val.toFixed(1)}${units[u]}`;
}

async function readYouTubeBrowserCookies(page: IPage): Promise<BrowserCookie[]> {
  const queries: Array<{ domain?: string; url?: string }> = [
    { domain: 'youtube.com' },
    { url: 'https://www.youtube.com/' },
  ];
  const seen = new Map<string, BrowserCookie>();
  for (const query of queries) {
    try {
      const list = await page.getCookies(query);
      for (const c of list || []) {
        if (!c || !c.name || !c.domain) continue;
        const key = `${c.domain}|${c.path || '/'}|${c.name}`;
        if (!seen.has(key)) {
          seen.set(key, c);
        }
      }
    } catch {
      // Try next query
    }
  }
  return [...seen.values()];
}

function findFallbackDownloadedFile(outRoot: string, videoId: string, startedAtMs: number): string | null {
  if (!fs.existsSync(outRoot)) return null;
  const entries = fs.readdirSync(outRoot, { withFileTypes: true });
  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!MEDIA_EXTS.has(ext)) continue;
    if (!entry.name.startsWith(`${videoId}_`)) continue;
    const full = path.join(outRoot, entry.name);
    try {
      const stat = fs.statSync(full);
      if (stat.size > 0 && stat.mtimeMs >= startedAtMs - 5000) {
        candidates.push({ filePath: full, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // Ignore transient files
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.filePath ?? null;
}

async function runYtdlp(
  args: string[],
  timeoutSec: number,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('yt-dlp', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGTERM');
      } catch {}
    }, timeoutSec * 1000);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

cli({
  site: 'youtube',
  name: 'download',
  access: 'read',
  description:
    'Download YouTube video or audio via yt-dlp using live browser cookies (ephemeral Netscape jar, auto-cleaned)',
  domain: 'www.youtube.com',
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  example: 'opencli youtube download https://www.youtube.com/watch?v=VIDEO_ID --output ./media --quality audio',
  args: [
    {
      name: 'url',
      type: 'string',
      required: true,
      positional: true,
      help: 'YouTube video URL or 11-char video ID',
    },
    {
      name: 'output',
      type: 'string',
      default: './youtube-downloads',
      help: 'Output directory',
    },
    {
      name: 'quality',
      type: 'string',
      default: 'best',
      help: 'Preset (audio, 480p, 720p, 1080p, best) or raw yt-dlp -f format selector',
    },
    {
      name: 'js-runtime',
      type: 'string',
      default: 'auto',
      help: 'JS runtime passed to yt-dlp --js-runtimes: auto, node, deno, or none',
    },
    {
      name: 'timeout',
      type: 'int',
      default: 1800,
      help: 'Download timeout in seconds (default: 1800)',
    },
  ],
  columns: ['video_id', 'title', 'status', 'quality', 'size', 'file'],
  func: async (page, kwargs) => {
    const videoId = parseVideoId(String(kwargs.url ?? ''));
    const quality = String(kwargs.quality ?? 'best').trim() || 'best';
    const jsRuntimeRaw = String(kwargs['js-runtime'] ?? 'auto');
    const timeoutSec = Number(kwargs.timeout ?? 1800);

    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new ArgumentError('--timeout must be a positive number of seconds.');
    }

    if (!checkYtdlp()) {
      throw new CliError(
        'CONFIG',
        'yt-dlp is not installed or not in PATH.',
        'Install yt-dlp (`pip install yt-dlp`) and retry.',
        EXIT_CODES.CONFIG,
      );
    }

    const browserCookies = await readYouTubeBrowserCookies(page);
    if (browserCookies.length === 0) {
      throw new AuthRequiredError(
        'youtube.com',
        'No YouTube cookies found in the connected browser session.',
        'Open https://www.youtube.com and sign in with your browser, then retry.',
      );
    }

    const outRoot = path.resolve(String(kwargs.output || './youtube-downloads'));
    fs.mkdirSync(outRoot, { recursive: true });

    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const format = resolveFormat(quality);
    const jsRuntime = resolveJsRuntime(jsRuntimeRaw);
    const outputTemplate = path.join(outRoot, `${videoId}_%(title).80B.%(ext)s`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-yt-cookies-'));
    const cookiesFile = path.join(tmpDir, 'cookies.txt');
    const startedAtMs = Date.now();

    try {
      exportCookiesToNetscape(browserCookies, cookiesFile);

      const ytdlpArgs: string[] = [
        '--no-playlist',
        '--no-simulate',
        '--no-progress',
        '--cookies',
        cookiesFile,
        '-f',
        format,
        '-o',
        outputTemplate,
        '--print',
        'after_move:filepath',
      ];
      if (jsRuntime) {
        ytdlpArgs.push('--js-runtimes', jsRuntime);
      }
      ytdlpArgs.push(watchUrl);

      let result: { code: number; stdout: string; stderr: string; timedOut: boolean };
      try {
        result = await runYtdlp(ytdlpArgs, timeoutSec);
      } catch (err: unknown) {
        throw new CommandExecutionError(`Failed to spawn yt-dlp: ${getErrorMessage(err)}`);
      }

      if (result.timedOut) {
        throw new TimeoutError('YouTube media download', timeoutSec);
      }

      if (result.code !== 0) {
        const errSnippet = (result.stderr || result.stdout).trim().slice(0, 400);
        if (AUTH_ERROR_RE.test(errSnippet)) {
          throw new AuthRequiredError(
            'youtube.com',
            `yt-dlp rejected browser cookies for ${videoId}: ${errSnippet}`,
            'Sign in to https://www.youtube.com in your connected browser (or refresh the YouTube tab) and retry.',
          );
        }
        throw new CommandExecutionError(`yt-dlp exited with code ${result.code}: ${errSnippet}`);
      }

      const printedLines = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      let finalPath = [...printedLines].reverse().find((p) => fs.existsSync(p)) ?? null;
      if (!finalPath) {
        finalPath = findFallbackDownloadedFile(outRoot, videoId, startedAtMs);
      }
      if (!finalPath || !fs.existsSync(finalPath)) {
        throw new CommandExecutionError(
          `yt-dlp completed for ${videoId} but no output media file was found in ${outRoot}.`,
        );
      }

      const stat = fs.statSync(finalPath);
      const baseName = path.basename(finalPath, path.extname(finalPath));
      const title = baseName.startsWith(`${videoId}_`) ? baseName.slice(videoId.length + 1) : baseName;

      return {
        video_id: videoId,
        title: title || videoId,
        status: 'success',
        quality,
        format,
        size_bytes: stat.size,
        size: formatBytes(stat.size),
        file: finalPath,
        auth_source: 'browser-cookie',
      };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of ephemeral cookies
      }
    }
  },
});
