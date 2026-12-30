/**
 * Xiaoyuzhou podcast profile (public-first via Next.js SSR `__NEXT_DATA__`).
 *
 * Overrides built-in `opencli xiaoyuzhou podcast` so it works without login and
 * accepts podcast URLs, xyzfm.link short links, or 24-character hex pids.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  XIAOYUZHOU_WEB_ORIGIN,
  extractPodcasterNames,
  fetchPodcastPageProps,
  formatDateUtc8,
  resolvePodcastId,
} from './shared.js';

cli({
  site: 'xiaoyuzhou',
  name: 'podcast',
  access: 'read',
  description: 'View a Xiaoyuzhou podcast profile (public-first, no login required)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.PUBLIC,
  browser: false,
  example: 'opencli xiaoyuzhou podcast https://www.xiaoyuzhoufm.com/podcast/67891a429407dcd1bfbfcfcb -f json',
  args: [
    {
      name: 'id',
      type: 'string',
      required: true,
      positional: true,
      help: 'Podcast URL, xyzfm.link short link, or 24-character hex pid',
    },
  ],
  columns: ['title', 'author', 'subscribers', 'episodes', 'updated', 'pay_type'],
  func: async (args) => {
    const pid = await resolvePodcastId(String(args.id ?? ''));
    const { podcast } = await fetchPodcastPageProps(pid);
    return {
      pid,
      title: String(podcast.title || '').trim(),
      author: String(podcast.author || '').trim(),
      podcasters: extractPodcasterNames(podcast),
      description: String(podcast.brief || podcast.description || '').trim(),
      subscribers: Number(podcast.subscriptionCount ?? 0) || 0,
      episodes: Number(podcast.episodeCount ?? 0) || 0,
      updated: formatDateUtc8(podcast.latestEpisodePubDate),
      pay_type: String(podcast.payType || 'FREE'),
      url: `${XIAOYUZHOU_WEB_ORIGIN}/podcast/${pid}`,
    };
  },
});
