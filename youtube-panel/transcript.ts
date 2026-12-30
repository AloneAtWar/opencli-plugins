/**
 * YouTube transcript via InnerTube `get_panel` (`PAmodern_transcript_view`).
 *
 * Bypasses `/api/timedtext` (which frequently returns HTTP 429 on shared/proxy
 * IPs and requires player-generated PO tokens) by querying YouTube's native
 * transcript panel endpoint directly.
 *
 * Modes (drop-in compatible with built-in `opencli youtube transcript`):
 *   --mode grouped (default): sentences merged into readable blocks
 *   --mode raw: every transcript segment with precise timestamps (`0.00s`)
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  CommandExecutionError,
  EmptyResultError,
  TimeoutError,
} from '@jackwener/opencli/errors';

const GET_PANEL_URL = 'https://www.youtube.com/youtubei/v1/get_panel?prettyPrint=false';
const PANEL_ID = 'PAmodern_transcript_view';
const CLIENT_VERSION = '2.20261222.00.00';
const REQUEST_TIMEOUT_SEC = 25;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const SENTENCE_END_RE = /[.!?\u3002\uFF01\uFF1F\uFF0E]["'\u2019\u201D)]*\s*$/;
const TRANSCRIPT_GROUP_GAP_SEC = 20;
const MAX_GROUP_SPAN_SEC = 30;

interface RawSegment {
  startSec: number;
  endSec: number;
  text: string;
}

interface ChapterMarker {
  startSec: number;
  title: string;
}

interface PanelFetchResult {
  segments: RawSegment[];
  chapters: ChapterMarker[];
  actualVss: string | null;
}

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

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return bytes;
}

function encodeStringField(fieldNumber: number, text: string): number[] {
  const utf8 = Array.from(new TextEncoder().encode(text));
  return [
    ...encodeVarint((fieldNumber << 3) | 2),
    ...encodeVarint(utf8.length),
    ...utf8,
  ];
}

/**
 * Encode `PAmodern_transcript_view` params protobuf:
 *   field 149 (0xaa 0x09) -> { field 1: videoId, field 3: 2, [field 6: vssId] }
 */
function buildTranscriptPanelParams(videoId: string, vssId: string | null): string {
  const inner: number[] = [
    ...encodeStringField(1, videoId),
    0x18,
    0x02,
    ...(vssId ? encodeStringField(6, vssId) : []),
  ];
  const outer: number[] = [0xaa, 0x09, ...encodeVarint(inner.length), ...inner];
  return Buffer.from(outer).toString('base64');
}

function readVarint(buf: Buffer, offset: number): { value: number; next: number } | null {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift < 35) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, next: pos };
    }
    shift += 7;
  }
  return null;
}

function parseProtobufFields(buf: Buffer): Array<{ field: number; wireType: number; bytes?: Buffer; varint?: number }> {
  const fields: Array<{ field: number; wireType: number; bytes?: Buffer; varint?: number }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) break;
    pos = tag.next;
    const field = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    if (wireType === 0) {
      const val = readVarint(buf, pos);
      if (!val) break;
      pos = val.next;
      fields.push({ field, wireType, varint: val.value });
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      if (!len || len.next + len.value > buf.length) break;
      const start = len.next;
      const end = start + len.value;
      pos = end;
      fields.push({ field, wireType, bytes: buf.subarray(start, end) });
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      pos += 4;
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
    } else {
      break;
    }
  }
  return fields;
}

/**
 * Decode the server-selected `vssId` (e.g. `.zh`, `.zh-Hant`, `.en`, `a.en`)
 * echoed inside `searchInputViewModel`'s continuation token.
 */
function decodeActualVssFromToken(token: string | undefined): string | null {
  if (!token) return null;
  try {
    const outerBuf = Buffer.from(decodeURIComponent(token), 'base64url');
    const marker = Buffer.from(PANEL_ID, 'utf8');
    const markerIdx = outerBuf.indexOf(marker);
    if (markerIdx === -1) return null;
    const afterMarker = outerBuf.subarray(markerIdx + marker.length);
    const tailFields = parseProtobufFields(afterMarker);
    const paramField = tailFields.find((f) => f.field === 3 && f.bytes);
    if (!paramField?.bytes) return null;
    const decodedParamB64 = decodeURIComponent(paramField.bytes.toString('utf8'));
    const paramBuf = Buffer.from(decodedParamB64, 'base64');
    const paramFields = parseProtobufFields(paramBuf);
    const wrapped = paramFields.find((f) => f.field === 149 && f.bytes);
    if (!wrapped?.bytes) return null;
    const innerFields = parseProtobufFields(wrapped.bytes);
    const vssField = innerFields.find((f) => f.field === 6 && f.bytes);
    return vssField?.bytes ? vssField.bytes.toString('utf8') : null;
  } catch {
    return null;
  }
}

function parseDisplayTimestampSec(ts: string): number {
  const parts = ts.trim().split(':').map(Number);
  if (parts.length === 2 && parts.every((n) => Number.isFinite(n))) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return 0;
}

function resolveClientHl(lang: string): string {
  if (!lang) return 'en';
  const stripped = lang.replace(/^(?:a\.|\.)/, '').toLowerCase();
  if (stripped === 'zh' || stripped === 'zh-hans' || stripped === 'zh-cn' || stripped === 'zh-sg') {
    return 'zh-CN';
  }
  if (stripped === 'zh-hant' || stripped === 'zh-tw') {
    return 'zh-TW';
  }
  if (stripped === 'zh-hk') {
    return 'zh-HK';
  }
  return lang.replace(/^(?:a\.|\.)/, '');
}

function buildVssCandidates(lang: string): string[] {
  const trimmed = lang.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('.') || trimmed.startsWith('a.')) {
    return [trimmed];
  }
  const lower = trimmed.toLowerCase();
  const base = lower.split('-')[0];
  let list: string[];
  if (lower === 'zh-hans' || lower === 'zh-cn' || lower === 'zh-sg') {
    list = [`.${trimmed}`, '.zh', '.zh-Hans', '.zh-CN', 'a.zh-Hans', 'a.zh'];
  } else if (lower === 'zh-hant' || lower === 'zh-tw' || lower === 'zh-hk') {
    list = [`.${trimmed}`, '.zh-Hant', '.zh-TW', '.zh-HK', '.zh', 'a.zh-Hant', 'a.zh'];
  } else if (lower === 'zh') {
    list = ['.zh', '.zh-Hans', '.zh-CN', '.zh-Hant', 'a.zh', 'a.zh-Hans'];
  } else {
    list = [
      `.${trimmed}`,
      ...(base !== lower ? [`.${base}`] : []),
      `a.${trimmed}`,
      ...(base !== lower ? [`a.${base}`] : []),
    ];
  }
  return [...new Set(list)];
}

function vssMatchesRequestedLang(actualVss: string | null, requestedLang: string): boolean {
  if (!actualVss || !requestedLang) return false;
  const req = requestedLang.trim().toLowerCase();
  const act = actualVss.trim().toLowerCase();
  if (req.startsWith('.') || req.startsWith('a.')) {
    return act === req;
  }
  const actLang = act.replace(/^(?:a\.|\.)/, '');
  if (actLang === req) return true;
  const reqBase = req.split('-')[0];
  const actBase = actLang.split('-')[0];
  if (req === 'zh-hans' || req === 'zh-cn') {
    return actLang === 'zh' || actLang === 'zh-hans' || actLang === 'zh-cn' || actLang === 'zh-sg';
  }
  if (req === 'zh-hant' || req === 'zh-tw' || req === 'zh-hk') {
    return actLang === 'zh-hant' || actLang === 'zh-tw' || actLang === 'zh-hk';
  }
  return actBase === reqBase;
}

function collectSectionsItems(
  sections: any[],
  rawStarts: Array<{ startSec: number; text: string }>,
  chapters: ChapterMarker[],
): string | null {
  let nextContinuation: string | null = null;
  for (const section of sections) {
    if (!section || typeof section !== 'object') continue;
    const directCont = section?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (typeof directCont === 'string' && directCont) {
      nextContinuation = directCont;
    }

    const itemSection = section?.itemSectionRenderer;
    if (!itemSection) {
      // Handle flat macroMarkersPanelItemViewModel directly in continuation payloads
      const directVm = section?.macroMarkersPanelItemViewModel;
      if (directVm) {
        appendTimelineItem(directVm, rawStarts);
      }
      continue;
    }

    // Optional chapter header per itemSectionRenderer (videos with YouTube chapters split transcript into N sections)
    const headerVm = itemSection?.header?.macroMarkersPanelItemViewModel;
    const chapterTitle: string | undefined = headerVm?.item?.timelineChapterViewModel?.title;
    const sectionItems: any[] = Array.isArray(itemSection.contents) ? itemSection.contents : [];
    const beforeCount = rawStarts.length;

    for (const item of sectionItems) {
      const subCont = item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (typeof subCont === 'string' && subCont) {
        nextContinuation = subCont;
      }
      const vm = item?.macroMarkersPanelItemViewModel;
      if (vm) {
        appendTimelineItem(vm, rawStarts);
      }
    }

    if (typeof chapterTitle === 'string' && chapterTitle.trim()) {
      const tapStart = headerVm?.onTap?.innertubeCommand?.watchEndpoint?.startTimeSeconds;
      const startSec =
        typeof tapStart === 'number' && Number.isFinite(tapStart)
          ? tapStart
          : rawStarts[beforeCount]?.startSec ?? 0;
      chapters.push({ startSec, title: chapterTitle.trim() });
    }
  }
  return nextContinuation;
}

function appendTimelineItem(
  vm: any,
  rawStarts: Array<{ startSec: number; text: string }>,
): void {
  const timeline = vm?.item?.timelineItemViewModel;
  if (!timeline) return;

  const contentItems: any[] = Array.isArray(timeline.contentItems) ? timeline.contentItems : [];
  const textParts: string[] = [];
  for (const ci of contentItems) {
    const seg = ci?.transcriptSegmentViewModel;
    if (typeof seg?.simpleText === 'string' && seg.simpleText.trim()) {
      textParts.push(seg.simpleText.trim());
    }
  }
  const text = textParts.join(' ').replace(/\s+/g, ' ').trim();
  if (!text) return;

  const tapStart = vm?.onTap?.innertubeCommand?.watchEndpoint?.startTimeSeconds;
  const startSec =
    typeof tapStart === 'number' && Number.isFinite(tapStart)
      ? tapStart
      : parseDisplayTimestampSec(String(timeline.timestamp ?? '0:00'));

  rawStarts.push({ startSec, text });
}

async function postGetPanel(videoId: string, hl: string, payload: Record<string, unknown>): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_SEC * 1000);
  let resp: Response;
  try {
    resp = await fetch(GET_PANEL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://www.youtube.com',
        'Referer': `https://www.youtube.com/watch?v=${videoId}`,
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: CLIENT_VERSION,
            hl,
            gl: 'US',
          },
        },
        ...payload,
      }),
      signal: controller.signal,
    });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new TimeoutError('YouTube get_panel request', REQUEST_TIMEOUT_SEC);
    }
    throw new CommandExecutionError(`YouTube get_panel request failed: ${err?.message || String(err)}`);
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    throw new CommandExecutionError(`YouTube get_panel returned HTTP ${resp.status}`);
  }

  try {
    return await resp.json();
  } catch (err: any) {
    throw new CommandExecutionError(`Malformed get_panel JSON response: ${err?.message || String(err)}`);
  }
}

async function fetchTranscriptPanel(
  videoId: string,
  vssId: string | null,
  hl: string,
): Promise<PanelFetchResult> {
  const data = await postGetPanel(videoId, hl, {
    panelId: PANEL_ID,
    params: buildTranscriptPanelParams(videoId, vssId),
  });

  const ep = data?.content?.engagementPanelSectionListRenderer;
  const sectionList = ep?.content?.sectionListRenderer;
  const searchTok: string | undefined =
    sectionList?.header?.searchInputViewModel?.onInputAction?.command?.innertubeCommand?.continuationCommand?.token;
  const actualVss = decodeActualVssFromToken(searchTok);

  const sections: any[] = Array.isArray(sectionList?.contents) ? sectionList.contents : [];
  const rawStarts: Array<{ startSec: number; text: string }> = [];
  const chapters: ChapterMarker[] = [];

  let continuation = collectSectionsItems(sections, rawStarts, chapters);
  let pageCount = 0;
  const MAX_CONTINUATION_PAGES = 20;

  while (continuation && pageCount < MAX_CONTINUATION_PAGES) {
    pageCount += 1;
    const contData = await postGetPanel(videoId, hl, { continuation });
    const endpoints: any[] = Array.isArray(contData?.onResponseReceivedEndpoints)
      ? contData.onResponseReceivedEndpoints
      : [];
    let nextTok: string | null = null;
    for (const action of endpoints) {
      const appended =
        action?.appendContinuationItemsAction?.continuationItems ??
        action?.reloadContinuationItemsCommand?.continuationItems;
      if (Array.isArray(appended) && appended.length > 0) {
        const tok = collectSectionsItems(appended, rawStarts, chapters);
        if (tok) nextTok = tok;
      }
    }
    const contSections: any[] =
      contData?.content?.engagementPanelSectionListRenderer?.content?.sectionListRenderer?.contents ?? [];
    if (Array.isArray(contSections) && contSections.length > 0) {
      const tok = collectSectionsItems(contSections, rawStarts, chapters);
      if (tok) nextTok = tok;
    }
    if (!nextTok || nextTok === continuation) break;
    continuation = nextTok;
  }

  const segments: RawSegment[] = rawStarts.map((seg, idx) => {
    const nextStart = idx + 1 < rawStarts.length ? rawStarts[idx + 1].startSec : seg.startSec;
    const endSec = nextStart >= seg.startSec ? nextStart : seg.startSec;
    return { startSec: seg.startSec, endSec, text: seg.text };
  });

  return { segments, chapters, actualVss };
}

function fmtTimestamp(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function groupSegments(
  segments: RawSegment[],
  chapters: ChapterMarker[] = [],
): Array<{ timestamp: string; speaker: string; text: string }> {
  const sortedChapters = [...chapters].sort((a, b) => a.startSec - b.startSec);
  let chapterIdx = 0;
  const grouped: Array<{ timestamp: string; speaker: string; text: string }> = [];
  let buf = '';
  let bufStart = 0;
  let lastStart = 0;

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed) {
      grouped.push({
        timestamp: fmtTimestamp(bufStart),
        speaker: '',
        text: trimmed,
      });
      buf = '';
    }
  };

  for (const seg of segments) {
    while (chapterIdx < sortedChapters.length && sortedChapters[chapterIdx].startSec <= seg.startSec) {
      flush();
      grouped.push({
        timestamp: fmtTimestamp(sortedChapters[chapterIdx].startSec),
        speaker: '',
        text: `[Chapter] ${sortedChapters[chapterIdx].title}`,
      });
      chapterIdx += 1;
    }
    if (buf && seg.startSec - lastStart > TRANSCRIPT_GROUP_GAP_SEC) {
      flush();
    }
    if (buf && seg.startSec - bufStart > MAX_GROUP_SPAN_SEC) {
      flush();
    }
    if (!buf) {
      bufStart = seg.startSec;
    }
    buf += (buf ? ' ' : '') + seg.text;
    lastStart = seg.startSec;
    if (SENTENCE_END_RE.test(seg.text)) {
      flush();
    }
  }
  flush();
  return grouped;
}

cli({
  site: 'youtube',
  name: 'transcript',
  access: 'read',
  description:
    'Get YouTube video transcript via InnerTube get_panel (overrides built-in timedtext adapter; bypasses HTTP 429 and browser requirement)',
  domain: 'www.youtube.com',
  strategy: Strategy.PUBLIC,
  browser: false,
  example: 'opencli youtube transcript https://www.youtube.com/watch?v=RY51azrBvXM --lang zh --mode raw',
  args: [
    { name: 'url', type: 'string', required: true, positional: true, help: 'YouTube video URL or 11-char video ID' },
    {
      name: 'lang',
      type: 'string',
      required: false,
      help: 'Language code (e.g. zh, zh-Hans, zh-Hant, en, ja) or explicit vssId (e.g. .zh, a.en). Omit to auto-select',
    },
    {
      name: 'mode',
      type: 'string',
      required: false,
      default: 'grouped',
      help: 'Output mode: grouped (readable blocks) or raw (every segment with timestamps)',
    },
  ],
  func: async (kwargs) => {
    const videoId = parseVideoId(String(kwargs.url ?? ''));
    const lang = String(kwargs.lang ?? '').trim();
    const mode = String(kwargs.mode ?? 'grouped').trim().toLowerCase();

    if (mode !== 'raw' && mode !== 'grouped') {
      throw new ArgumentError(`Invalid --mode "${mode}": must be "raw" or "grouped"`);
    }

    const hl = resolveClientHl(lang);
    let chosen: PanelFetchResult | null = null;
    let matchedRequestedLang = !lang;

    if (!lang) {
      chosen = await fetchTranscriptPanel(videoId, null, hl);
    } else {
      const candidates = buildVssCandidates(lang);
      let fallbackResult: PanelFetchResult | null = null;

      for (const candidateVss of candidates) {
        const res = await fetchTranscriptPanel(videoId, candidateVss, hl);
        if (res.segments.length === 0) continue;
        if (!fallbackResult) {
          fallbackResult = res;
        }
        if (vssMatchesRequestedLang(res.actualVss, lang)) {
          chosen = res;
          matchedRequestedLang = true;
          break;
        }
      }

      if (!chosen) {
        chosen = fallbackResult;
      }
    }

    if (!chosen || chosen.segments.length === 0) {
      throw new EmptyResultError(
        'youtube transcript',
        `No transcript available for video "${videoId}" (captions may be disabled or video does not exist).`,
      );
    }

    if (lang && !matchedRequestedLang) {
      const actualLabel = chosen.actualVss ? chosen.actualVss.replace(/^(?:a\.|\.)/, '') : 'default';
      console.error(
        `Warning: --lang "${lang}" not found for ${videoId}. Using "${actualLabel}" (${chosen.actualVss ?? 'unknown'}) instead.`,
      );
    }

    if (mode === 'raw') {
      return chosen.segments.map((seg, idx) => ({
        index: idx + 1,
        start: `${seg.startSec.toFixed(2)}s`,
        end: `${seg.endSec.toFixed(2)}s`,
        text: seg.text,
      }));
    }

    return groupSegments(chosen.segments, chosen.chapters);
  },
});
