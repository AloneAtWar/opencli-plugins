/**
 * Xiaoyuzhou podcast episode listing (public-first SSR latest-15, paginated API when logged in).
 *
 * Overrides built-in `opencli xiaoyuzhou podcast-episodes`:
 * - Works without login for latest 15 episodes via SSR `pageProps.podcast.episodes`
 * - Supports `--find` keyword filtering and `--limit > 15` pagination via
 *   `/v1/episode/list` when local credentials exist
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import {
  XIAOYUZHOU_WEB_ORIGIN,
  classifyPayStatus,
  fetchPodcastPageProps,
  formatDateUtc8,
  formatDuration,
  loadCredentialsOptional,
  requestXiaoyuzhouApi,
  resolvePodcastId,
} from './shared.js';

const MAX_LIMIT = 200;
const MAX_PAGES = 20;

function formatEpisodeRow(ep: any, index: number): Record<string, unknown> {
  const eid = String(ep?.eid || '').trim();
  const pay = classifyPayStatus(ep);
  return {
    index,
    eid,
    title: String(ep?.title || eid).trim(),
    duration_sec: pay.fullDurationSec,
    duration: formatDuration(pay.fullDurationSec),
    plays: Number(ep?.playCount ?? 0) || 0,
    comments: Number(ep?.commentCount ?? 0) || 0,
    likes: Number(ep?.clapCount ?? 0) || 0,
    publish_date: formatDateUtc8(ep?.pubDate),
    pay_type: pay.payType,
    is_trial: pay.isTrialOnly,
    url: `${XIAOYUZHOU_WEB_ORIGIN}/episode/${eid}`,
  };
}

cli({
  site: 'xiaoyuzhou',
  name: 'podcast-episodes',
  access: 'read',
  description:
    'List episodes of a Xiaoyuzhou podcast (latest 15 without login; full pagination with `opencli xiaoyuzhou login`)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.PUBLIC,
  browser: false,
  example: 'opencli xiaoyuzhou podcast-episodes https://www.xiaoyuzhoufm.com/podcast/67891a429407dcd1bfbfcfcb --limit 15 -f json',
  args: [
    {
      name: 'id',
      type: 'string',
      required: true,
      positional: true,
      help: 'Podcast URL, xyzfm.link short link, or 24-character hex pid',
    },
    {
      name: 'limit',
      type: 'int',
      default: 15,
      help: `Max episodes to return (1-${MAX_LIMIT}, default: 15)`,
    },
    {
      name: 'find',
      type: 'string',
      required: false,
      help: 'Optional case-insensitive substring filter on episode title',
    },
  ],
  columns: ['index', 'eid', 'title', 'duration', 'plays', 'publish_date', 'pay_type'],
  func: async (args) => {
    const pid = await resolvePodcastId(String(args.id ?? ''));
    const limit = Number(args.limit ?? 15);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ArgumentError(`--limit must be an integer between 1 and ${MAX_LIMIT}.`);
    }
    const keyword = String(args.find ?? '').trim().toLowerCase();
    const matchesKeyword = (ep: any) =>
      !keyword || String(ep?.title ?? '').toLowerCase().includes(keyword);

    const creds = loadCredentialsOptional();
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();

    if ((limit > 15 || keyword) && creds) {
      let curCreds = creds;
      let loadMoreKey: unknown = undefined;

      for (let pageIdx = 0; pageIdx < MAX_PAGES && rows.length < limit; pageIdx += 1) {
        const body: Record<string, unknown> = {
          pid,
          order: 'desc',
          limit: Math.min(20, Math.max(15, limit - rows.length)),
        };
        if (loadMoreKey !== undefined) {
          body.loadMoreKey = loadMoreKey;
        }
        const resp = await requestXiaoyuzhouApi('/v1/episode/list', {
          method: 'POST',
          body,
          credentials: curCreds,
        });
        curCreds = resp.credentials;
        const eps = Array.isArray(resp.data) ? resp.data : [];
        for (const ep of eps) {
          const eid = String(ep?.eid || '').trim();
          if (!eid || seen.has(eid)) continue;
          seen.add(eid);
          if (!matchesKeyword(ep)) continue;
          rows.push(formatEpisodeRow(ep, rows.length + 1));
          if (rows.length >= limit) break;
        }
        const nextKey = resp.raw?.loadMoreKey;
        if (!nextKey || eps.length === 0) break;
        loadMoreKey = nextKey;
      }
    } else {
      const { episodes } = await fetchPodcastPageProps(pid);
      if (limit > 15 && !creds) {
        console.error(
          'Note: Returning up to 15 public SSR episodes. Run `opencli xiaoyuzhou login` to paginate further.',
        );
      }
      for (const ep of episodes) {
        const eid = String(ep?.eid || '').trim();
        if (!eid || seen.has(eid)) continue;
        seen.add(eid);
        if (!matchesKeyword(ep)) continue;
        rows.push(formatEpisodeRow(ep, rows.length + 1));
        if (rows.length >= limit) break;
      }
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        `xiaoyuzhou podcast-episodes (${pid})`,
        keyword ? `No episodes matched filter "${args.find}".` : 'Podcast returned 0 episodes.',
      );
    }
    return rows;
  },
});
