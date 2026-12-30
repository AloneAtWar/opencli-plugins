/**
 * Xiaoyuzhou episode metadata (public-first via Next.js SSR `__NEXT_DATA__`).
 *
 * Overrides built-in `opencli xiaoyuzhou episode` so it works with zero login
 * and zero browser dependency, returning rich structured fields (podcast, author,
 * podcasters, duration_sec, UTC+8 publish_date, stats, pay/trial classification,
 * audio_url, shownotes).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  fetchEpisodePageProps,
  normalizeEpisodeRecord,
  resolveEpisodeId,
} from './shared.js';

cli({
  site: 'xiaoyuzhou',
  name: 'episode',
  access: 'read',
  description:
    'Get Xiaoyuzhou episode metadata, audio URL, pay/trial status, and shownotes (public-first, no login required)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.PUBLIC,
  browser: false,
  example: 'opencli xiaoyuzhou episode https://www.xiaoyuzhoufm.com/episode/69dd0c98e2c8be31551f6a33 -f json',
  args: [
    {
      name: 'id',
      type: 'string',
      required: true,
      positional: true,
      help: 'Episode URL, xyzfm.link short link, or 24-character hex eid',
    },
    {
      name: 'no-shownotes',
      type: 'boolean',
      default: false,
      help: 'Omit shownotes_text from output for smaller payloads',
    },
  ],
  columns: ['title', 'podcast', 'duration', 'plays', 'comments', 'likes', 'publish_date', 'pay_type'],
  func: async (args) => {
    const eid = await resolveEpisodeId(String(args.id ?? ''));
    const includeShownotes = args['no-shownotes'] !== true;
    const { episode } = await fetchEpisodePageProps(eid);
    return normalizeEpisodeRecord(episode, eid, { includeShownotes });
  },
});
