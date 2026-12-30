/**
 * Xiaoyuzhou episode comments fetcher (public SSR top-20 hot comments; zero login / zero browser).
 *
 * Adds `opencli xiaoyuzhou comments`:
 * - Returns up to 20 public hot comments via SSR `pageProps.comments`
 * - Supports `--order HOT` without browser dependency or local token files
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  EmptyResultError,
} from '@jackwener/opencli/errors';
import {
  fetchEpisodePageProps,
  normalizeCommentRecord,
  resolveEpisodeId,
} from './shared.js';

const MAX_LIMIT = 200;

cli({
  site: 'xiaoyuzhou',
  name: 'comments',
  access: 'read',
  description: 'Get Xiaoyuzhou episode top-20 hot comments (public SSR, no login required)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.PUBLIC,
  browser: false,
  example: 'opencli xiaoyuzhou comments https://www.xiaoyuzhoufm.com/episode/69dd0c98e2c8be31551f6a33 --limit 20 -f json',
  args: [
    {
      name: 'id',
      type: 'string',
      required: true,
      positional: true,
      help: 'Episode URL, xyzfm.link short link, or 24-character hex eid',
    },
    {
      name: 'limit',
      type: 'int',
      default: 20,
      help: `Max number of comments to return (public SSR exposes up to 20; 1-${MAX_LIMIT}, default: 20)`,
    },
    {
      name: 'order',
      type: 'string',
      default: 'HOT',
      help: 'Sort order (public SSR supports HOT)',
    },
  ],
  columns: ['rank', 'rpid', 'author', 'likes', 'replies', 'created_at', 'text'],
  func: async (args) => {
    const eid = await resolveEpisodeId(String(args.id ?? ''));
    const limit = Number(args.limit ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ArgumentError(`--limit must be an integer between 1 and ${MAX_LIMIT}.`);
    }
    const order = String(args.order ?? 'HOT').trim().toUpperCase();
    if (order !== 'HOT') {
      throw new ArgumentError(`Unsupported --order "${order}" for public SSR comments. Expected "HOT".`);
    }

    const { comments } = await fetchEpisodePageProps(eid);
    const normalized: Record<string, unknown>[] = [];
    for (const item of comments) {
      const rec = normalizeCommentRecord(item, normalized.length + 1);
      if (rec) {
        normalized.push(rec);
        if (normalized.length >= limit) break;
      }
    }
    if (normalized.length === 0) {
      throw new EmptyResultError(`xiaoyuzhou comments (${eid})`, 'This episode currently has no public comments.');
    }
    return normalized;
  },
});
