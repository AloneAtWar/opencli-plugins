/**
 * Xiaoyuzhou episode audio downloader (public-first streaming, trial-aware).
 *
 * Overrides built-in `opencli xiaoyuzhou download`:
 * - Works without login for free / public episodes via SSR `media.xyzcdn.net` direct URL
 * - Streams to disk via `.part` temp file with long timeout (default 1800s)
 * - Detects `PARTIAL_ALLOWED` trial clips and paid-locked episodes so callers never
 *   mistake a 3-minute preview for a full episode (falls back to local credentials if present)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  TimeoutError,
  getErrorMessage,
} from '@jackwener/opencli/errors';
import {
  WEB_UA,
  classifyPayStatus,
  fetchEpisodePageProps,
  inferAudioExt,
  loadCredentialsOptional,
  requestXiaoyuzhouApi,
  resolveEpisodeId,
  sanitizeFilename,
} from './shared.js';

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

async function streamDownload(url: string, destPath: string, timeoutSec: number): Promise<{ size: number; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  const tmpPath = `${destPath}.part`;
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': WEB_UA,
        Accept: '*/*',
      },
      signal: controller.signal,
    });
    if (!resp.ok || !resp.body) {
      throw new CommandExecutionError(`Audio download failed with HTTP ${resp.status} for ${url}`);
    }
    const contentType = resp.headers.get('content-type') || '';
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const out = fs.createWriteStream(tmpPath);
    await pipeline(Readable.fromWeb(resp.body as any), out);
    const stat = fs.statSync(tmpPath);
    if (stat.size <= 0) {
      fs.rmSync(tmpPath, { force: true });
      throw new CommandExecutionError('Downloaded audio file was empty (0 bytes).');
    }
    fs.renameSync(tmpPath, destPath);
    return { size: stat.size, contentType };
  } catch (err: unknown) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new TimeoutError('Xiaoyuzhou audio download', timeoutSec);
    }
    if (err instanceof CommandExecutionError) throw err;
    throw new CommandExecutionError(`Audio download failed: ${getErrorMessage(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

cli({
  site: 'xiaoyuzhou',
  name: 'download',
  access: 'read',
  description: 'Download Xiaoyuzhou episode audio (public-first streaming, trial/paid aware)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.PUBLIC,
  browser: false,
  example: 'opencli xiaoyuzhou download https://www.xiaoyuzhoufm.com/episode/69dd0c98e2c8be31551f6a33 --output ./audio',
  args: [
    {
      name: 'id',
      type: 'string',
      required: true,
      positional: true,
      help: 'Episode URL, xyzfm.link short link, or 24-character hex eid',
    },
    {
      name: 'output',
      type: 'string',
      default: './xiaoyuzhou-downloads',
      help: 'Output directory',
    },
    {
      name: 'allow-trial',
      type: 'boolean',
      default: false,
      help: 'Allow downloading a paid episode trial preview clip',
    },
    {
      name: 'timeout',
      type: 'int',
      default: 1800,
      help: 'Download timeout in seconds (default: 1800)',
    },
  ],
  columns: ['title', 'podcast', 'status', 'size', 'file'],
  func: async (args) => {
    const eid = await resolveEpisodeId(String(args.id ?? ''));
    const timeoutSec = Number(args.timeout ?? 1800);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new ArgumentError('--timeout must be a positive number of seconds.');
    }
    const allowTrial = args['allow-trial'] === true;

    const { episode } = await fetchEpisodePageProps(eid);
    let effectiveEpisode = episode;
    let pay = classifyPayStatus(effectiveEpisode);

    // If paid/locked on public SSR and user has local credentials, check purchased access
    if ((pay.isTrialOnly || pay.isPaidLocked || !pay.audioUrl) && loadCredentialsOptional()) {
      try {
        const authed = await requestXiaoyuzhouApi('/v1/episode/get', { query: { eid } });
        if (authed.data && typeof authed.data === 'object') {
          effectiveEpisode = authed.data;
          pay = classifyPayStatus(effectiveEpisode);
        }
      } catch {
        // Fall through to structured error below
      }
    }

    if (pay.isPaidLocked) {
      throw new AuthRequiredError(
        'xiaoyuzhoufm.com',
        `Episode ${eid} is paid/locked (${pay.payType}) and has no public audio stream.`,
        'Purchase the episode and run `opencli xiaoyuzhou login` to authenticate before downloading.',
      );
    }
    if (pay.isTrialOnly && !allowTrial) {
      throw new AuthRequiredError(
        'xiaoyuzhoufm.com',
        `Episode ${eid} is a paid episode with only a trial preview clip (${pay.trialType}). Refusing to download partial preview as full audio.`,
        'Run `opencli xiaoyuzhou login` with an account that owns this episode, or pass `--allow-trial` to download the preview clip explicitly.',
      );
    }
    if (!pay.audioUrl) {
      throw new CommandExecutionError(
        `No audio URL exposed for episode ${eid}.`,
        'Verify the episode is playable on xiaoyuzhoufm.com.',
      );
    }

    const title = String(effectiveEpisode.title || eid).trim();
    const podcast = String(effectiveEpisode.podcast?.title || '').trim();
    const ext = inferAudioExt(pay.audioUrl, String(effectiveEpisode.media?.mimeType || ''));
    const filename = `${eid}_${sanitizeFilename(title, 80)}${ext}`;
    const outRoot = path.resolve(String(args.output || './xiaoyuzhou-downloads'));
    const destPath = path.join(outRoot, filename);

    const { size } = await streamDownload(pay.audioUrl, destPath, timeoutSec);
    return {
      eid,
      title,
      podcast,
      status: 'success',
      is_trial: pay.isTrialOnly,
      size_bytes: size,
      size: formatBytes(size),
      duration_sec: pay.fullDurationSec,
      file: destPath,
    };
  },
});
