/**
 * Xiaoyuzhou episode comments fetcher (public-first SSR top-20, paginated API when logged in).
 *
 * Adds `opencli xiaoyuzhou comments`:
 * - Default `--order HOT --limit 20`: zero login via SSR `pageProps.comments`
 * - `--limit > 20` or `--order TIME|TIMESTAMP`: uses `/v1/comment/list-primary`
 *   with local credentials (`~/.opencli/xiaoyuzhou.json`), gracefully falling back
 *   to SSR top-20 on HOT when unauthenticated
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  AuthRequiredError,
  EmptyResultError,
} from '@jackwener/opencli/errors';
import {
  fetchEpisodePageProps,
  loadCredentialsOptional,
  normalizeCommentRecord,
  requestXiaoyuzhouApi,
  resolveEpisodeId,
} from './shared.js';

const VALID_ORDERS = new Set(['HOT', 'TIME', 'TIMESTAMP']);
const MAX_LIMIT = 200;
const MAX_PAGES = 20;

cli({
  site: 'xiaoyuzhou',
  name: 'comments',
  access: 'read',
  description:
    'Get Xiaoyuzhou episode comments (top-20 hot comments without login; full pagination & sort orders with `opencli xiaoyuzhou login`)',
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
      help: `Max number of comments to return (1-${MAX_LIMIT}, default: 20)`,
    },
    {
      name: 'order',
      type: 'string',
      default: 'HOT',
      help: 'Sort order: HOT (default), TIME, or TIMESTAMP',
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
    if (!VALID_ORDERS.has(order)) {
      throw new ArgumentError(`Invalid --order "${order}". Expected HOT, TIME, or TIMESTAMP.`);
    }

    const creds = loadCredentialsOptional();
    const needsApi = order !== 'HOT' || limit > 20;

    if (needsApi && creds) {
      let curCreds = creds;
      let loadMoreKey: unknown = undefined;
      const collected: Record<string, unknown>[] = [];
      const seenIds = new Set<string>();

      for (let pageIdx = 0; pageIdx < MAX_PAGES && collected.length < limit; pageIdx += 1) {
        const body: Record<string, unknown> = {
          owner: { type: 'EPISODE', id: eid },
          order,
        };
        if (loadMoreKey !== undefined) {
          body.loadMoreKey = loadMoreKey;
        }
        const resp = await requestXiaoyuzhouApi('/v1/comment/list-primary', {
          method: 'POST',
          body,
          credentials: curCreds,
        });
        curCreds = resp.credentials;
        const items = Array.isArray(resp.data) ? resp.data : [];
        for (const item of items) {
          const normalized = normalizeCommentRecord(item, collected.length + 1);
          if (!normalized) continue;
          const rpid = String(normalized.rpid);
          if (seenIds.has(rpid)) continue;
          seenIds.add(rpid);
          collected.push(normalized);
          if (collected.length >= limit) break;
        }
        const nextKey = resp.raw?.loadMoreKey;
        if (!nextKey || items.length === 0) break;
        loadMoreKey = nextKey;
      }

      if (collected.length === 0) {
        throw new EmptyResultError(`xiaoyuzhou comments (${eid})`, 'This episode currently has no comments.');
      }
      return collected;
    }

    if (order !== 'HOT' && !creds) {
      throw new AuthRequiredError(
        'xiaoyuzhoufm.com',
        `Sorting comments by ${order} requires Xiaoyuzhou credentials.`,
        'Run `opencli xiaoyuzhou login` first, or use `--order HOT` for public top-20 comments.',
      );
    }

    // Public SSR top-20 hot comments path
    const { comments } = await fetchEpisodePageProps(eid);
    if (limit > 20 && !creds) {
      console.error(
        'Note: Returning top 20 public SSR hot comments. Run `opencli xiaoyuzhou login` to paginate beyond 20 comments.',
      );
    }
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
