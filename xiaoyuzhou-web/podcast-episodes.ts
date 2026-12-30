/**
 * Xiaoyuzhou podcast episode listing (public SSR latest-15; zero login / zero browser).
 *
 * Overrides built-in `opencli xiaoyuzhou podcast-episodes`:
 * - Works without login for latest 15 episodes via SSR `pageProps.podcast.episodes`
 * - Supports `--find` case-insensitive substring filtering on episode titles
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import {
  XIAOYUZHOU_WEB_ORIGIN,
  classifyPayStatus,
  fetchPodcastPageProps,
  formatDateUtc8,
  formatDuration,
  resolvePodcastId,
} from './shared.js';

const MAX_LIMIT = 200;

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
  description: 'List latest episodes of a Xiaoyuzhou podcast (public SSR, no login required)',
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
      help: `Max episodes to return (public SSR exposes up to 15; 1-${MAX_LIMIT}, default: 15)`,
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

    const { episodes } = await fetchPodcastPageProps(pid);
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const ep of episodes) {
      const eid = String(ep?.eid || '').trim();
      if (!eid || seen.has(eid)) continue;
      seen.add(eid);
      if (!matchesKeyword(ep)) continue;
      rows.push(formatEpisodeRow(ep, rows.length + 1));
      if (rows.length >= limit) break;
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
