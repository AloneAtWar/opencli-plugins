/**
 * Xiaoyuzhou official AI transcript extractor (browser-cookie-only, zero disk tokens).
 *
 * Overrides built-in `opencli xiaoyuzhou transcript`:
 * - Accepts episode URL, xyzfm.link short link, or 24-char eid
 * - Reads `x-jike-access-token` directly from Chrome cookies via OpenCLI Browser Bridge
 *   (strictly in memory — never writes `~/.opencli/xiaoyuzhou.json` and never rotates
 *   refresh tokens outside the browser)
 * - Normalizes millisecond `startMs` items into timestamped cues (`from`/`to`/`content`)
 *   with `track_type: "ai"` so downstream pipelines (e.g. learning-notes) can
 *   ingest directly without custom parsing
 * - Optionally writes `transcript.json` + `transcript.txt` when `--output` is passed
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  CommandExecutionError,
  EmptyResultError,
  TimeoutError,
  getErrorMessage,
} from '@jackwener/opencli/errors';
import {
  APP_UA,
  REQUEST_TIMEOUT_SEC,
  XIAOYUZHOU_WEB_ORIGIN,
  requestXiaoyuzhouApiWithBrowser,
  resolveEpisodeId,
} from './shared.js';

const MUSIC_CUE_RE = /^\[(?:music|音乐|bgm|背景音乐)\]$/i;

interface RawCue {
  startSec: number;
  endSec: number;
  text: string;
  speaker: string;
}

function parseRawTimestampSec(item: Record<string, unknown>): number | null {
  for (const msKey of ['startMs', 'start_ms', 'fromMs', 'beginMs']) {
    if (item[msKey] !== undefined && item[msKey] !== null && item[msKey] !== '') {
      const n = Number(item[msKey]);
      if (Number.isFinite(n) && n >= 0) return n / 1000;
    }
  }
  for (const secKey of ['startSec', 'start_sec', 'start', 'from']) {
    if (item[secKey] !== undefined && item[secKey] !== null && item[secKey] !== '') {
      const raw = String(item[secKey]).trim().replace(/s$/i, '');
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

function parseRawEndSec(item: Record<string, unknown>): number | null {
  for (const msKey of ['endMs', 'end_ms', 'toMs']) {
    if (item[msKey] !== undefined && item[msKey] !== null && item[msKey] !== '') {
      const n = Number(item[msKey]);
      if (Number.isFinite(n) && n >= 0) return n / 1000;
    }
  }
  for (const secKey of ['endSec', 'end_sec', 'end', 'to']) {
    if (item[secKey] !== undefined && item[secKey] !== null && item[secKey] !== '') {
      const raw = String(item[secKey]).trim().replace(/s$/i, '');
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

function extractItemsArray(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    for (const key of ['segments', 'utterances', 'data', 'transcript', 'items', 'body']) {
      if (Array.isArray(rec[key])) {
        return (rec[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'),
        );
      }
    }
    if (typeof rec.text === 'string' && rec.text.trim()) {
      return [{ text: rec.text.trim(), startMs: 0 }];
    }
  }
  return [];
}

function normalizeTranscriptItems(
  items: Record<string, unknown>[],
  episodeDurationSec: number | null,
  includeMusic: boolean,
): RawCue[] {
  const prelim = items
    .map((item) => {
      const text = String(item.text ?? item.content ?? item.sentence ?? '').trim();
      if (!text) return null;
      const startSec = parseRawTimestampSec(item) ?? 0;
      const explicitEndSec = parseRawEndSec(item);
      const speaker = String(item.speaker ?? item.speakerName ?? item.speakerId ?? '').trim();
      return { text, startSec, explicitEndSec, speaker };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const cues: RawCue[] = [];
  for (let i = 0; i < prelim.length; i += 1) {
    const cur = prelim[i];
    const nextStart = i + 1 < prelim.length ? prelim[i + 1].startSec : null;
    let endSec = cur.explicitEndSec;
    if (endSec === null || endSec < cur.startSec) {
      if (nextStart !== null && nextStart >= cur.startSec) {
        endSec = nextStart;
      } else if (episodeDurationSec && episodeDurationSec >= cur.startSec) {
        endSec = episodeDurationSec;
      } else {
        endSec = cur.startSec;
      }
    }
    if (!includeMusic && MUSIC_CUE_RE.test(cur.text)) {
      continue;
    }
    cues.push({
      startSec: cur.startSec,
      endSec,
      text: cur.text,
      speaker: cur.speaker,
    });
  }
  return cues;
}

function fmtClock(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function fetchTranscriptBody(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_SEC * 1000);
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': APP_UA,
        Accept: '*/*',
        Market: 'AppStore',
      },
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new TimeoutError('Xiaoyuzhou transcript download', REQUEST_TIMEOUT_SEC);
    }
    throw new CommandExecutionError(`Failed to download transcript body: ${getErrorMessage(err)}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await resp.text();
  if (!resp.ok) {
    throw new CommandExecutionError(`Transcript CDN returned HTTP ${resp.status}: ${text.slice(0, 160)}`);
  }
  return text;
}

cli({
  site: 'xiaoyuzhou',
  name: 'transcript',
  access: 'read',
  description:
    'Get Xiaoyuzhou official AI transcript as normalized timestamped JSON segments (uses browser cookies in memory; sign in at xiaoyuzhoufm.com)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  example: 'opencli xiaoyuzhou transcript https://www.xiaoyuzhoufm.com/episode/69dd0c98e2c8be31551f6a33 --mode raw -f json',
  args: [
    {
      name: 'id',
      type: 'string',
      required: true,
      positional: true,
      help: 'Episode URL, xyzfm.link short link, or 24-character hex eid',
    },
    {
      name: 'mode',
      type: 'string',
      default: 'raw',
      help: 'Output mode: raw (timestamped cues with from/to/content) or grouped (compact clock-labeled blocks)',
    },
    {
      name: 'include-music',
      type: 'boolean',
      default: false,
      help: 'Keep [Music] placeholder cues in output',
    },
    {
      name: 'output',
      type: 'string',
      required: false,
      help: 'Optional directory to also write raw transcript.json and transcript.txt files',
    },
  ],
  columns: ['index', 'from', 'to', 'content'],
  func: async (page, args) => {
    const eid = await resolveEpisodeId(String(args.id ?? ''));
    const mode = String(args.mode ?? 'raw').trim().toLowerCase();
    if (mode !== 'raw' && mode !== 'grouped') {
      throw new ArgumentError(`Invalid --mode "${mode}": expected "raw" or "grouped".`);
    }
    const includeMusic = args['include-music'] === true;
    const refreshUrl = `${XIAOYUZHOU_WEB_ORIGIN}/episode/${eid}`;

    const epResp = await requestXiaoyuzhouApiWithBrowser(page, '/v1/episode/get', {
      query: { eid },
      refreshUrl,
    });
    const ep = epResp.data;
    if (!ep || typeof ep !== 'object') {
      throw new EmptyResultError(`xiaoyuzhou transcript (${eid})`, 'Episode was not found.');
    }

    const mediaId = String(ep.transcript?.mediaId || ep.media?.id || ep.transcriptMediaId || '').trim();
    if (!mediaId) {
      throw new EmptyResultError(
        `xiaoyuzhou transcript (${eid})`,
        'Episode has no transcript mediaId; fall back to audio download + ASR.',
      );
    }

    const trResp = await requestXiaoyuzhouApiWithBrowser(page, '/v1/episode-transcript/get', {
      method: 'POST',
      body: { eid, mediaId },
      accessToken: epResp.accessToken,
      refreshUrl,
    });
    const trMeta = trResp.data;
    const transcriptUrl = String(trMeta?.transcriptUrl || trMeta?.url || '').trim();
    if (!transcriptUrl) {
      throw new EmptyResultError(
        `xiaoyuzhou transcript (${eid})`,
        'No official transcript available for this episode; fall back to audio download + ASR.',
      );
    }

    const rawBody = await fetchTranscriptBody(transcriptUrl);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new CommandExecutionError(
        'Xiaoyuzhou transcript payload was not valid JSON.',
        'CDN may have rejected the request or changed transcript format.',
      );
    }

    const durationSec = Number(ep.duration) > 0 ? Number(ep.duration) : null;
    const cues = normalizeTranscriptItems(extractItemsArray(parsed), durationSec, includeMusic);
    if (cues.length === 0) {
      throw new EmptyResultError(
        `xiaoyuzhou transcript (${eid})`,
        'Official transcript contained 0 usable segments; fall back to audio download + ASR.',
      );
    }

    if (args.output) {
      const outDir = path.join(String(args.output), eid);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'transcript.json'), rawBody, 'utf-8');
      fs.writeFileSync(
        path.join(outDir, 'transcript.txt'),
        cues.map((c) => c.text).join('\n') + '\n',
        'utf-8',
      );
    }

    const vendor = String(trMeta?.vendorDeclaration || '').trim();
    if (mode === 'grouped') {
      return cues.map((cue, idx) => ({
        index: idx + 1,
        timestamp: fmtClock(cue.startSec),
        ...(cue.speaker ? { speaker: cue.speaker } : {}),
        text: cue.text,
      }));
    }

    return cues.map((cue, idx) => ({
      index: idx + 1,
      from: `${cue.startSec.toFixed(2)}s`,
      to: `${cue.endSec.toFixed(2)}s`,
      content: cue.text,
      ...(cue.speaker ? { speaker: cue.speaker } : {}),
      language: 'zh-CN',
      track_type: 'ai',
      ...(vendor ? { vendor } : {}),
    }));
  },
});
