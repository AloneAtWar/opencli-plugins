# opencli-plugins

Public plugin monorepo for [@jackwener/opencli](https://github.com/jackwener/opencli).

You can install a **single plugin** from this repository without enabling other plugins.

## Available Plugins

| Plugin | Commands | Description |
| --- | --- | --- |
| `youtube-panel` | `youtube transcript` | Extracts YouTube transcripts directly via InnerTube `get_panel` (`PAmodern_transcript_view`), bypassing `/api/timedtext` HTTP 429 rate limits and browser/PO-token requirements. Drop-in replacement for built-in `opencli youtube transcript`. |
| `xiaoyuzhou-web` | `xiaoyuzhou episode`, `download`, `comments`, `transcript`, `podcast`, `podcast-episodes`, `login`, `whoami` | Public-first Xiaoyuzhou (小宇宙) adapter via Next.js SSR `__NEXT_DATA__` (no login required for episode metadata, shownotes, audio download, top-20 hot comments, and latest-15 podcast episodes), plus Web-SSO QR `login` to sync `~/.opencli/xiaoyuzhou.json` for official AI transcripts and full pagination. |

## Installation

Install `opencli` first if you haven't already:

```bash
npm i -g @jackwener/opencli
```

Install a specific plugin (recommended):

```bash
opencli plugin install github:AloneAtWar/opencli-plugins/youtube-panel
opencli plugin install github:AloneAtWar/opencli-plugins/xiaoyuzhou-web
```

Or install all enabled plugins in this repository:

```bash
opencli plugin install github:AloneAtWar/opencli-plugins
```

## Usage (`youtube-panel`)

Once installed, `opencli youtube transcript` automatically uses `youtube-panel` (no browser extension required):

```bash
# Readable grouped blocks (default)
opencli youtube transcript "https://www.youtube.com/watch?v=VIDEO_ID" --lang zh

# Raw timestamped segments in JSON
opencli youtube transcript "https://www.youtube.com/watch?v=VIDEO_ID" --lang zh --mode raw -f json
```

## Usage (`xiaoyuzhou-web`)

Once installed, `opencli xiaoyuzhou` commands work **without login** for public episodes/podcasts, and support optional QR login for official AI transcripts and deep pagination:

```bash
# Public episode metadata, shownotes, audio URL & pay/trial status (no login)
opencli xiaoyuzhou episode "https://www.xiaoyuzhoufm.com/episode/EPISODE_ID" -f json

# Top-20 hot comments without login (full pagination after login)
opencli xiaoyuzhou comments "https://www.xiaoyuzhoufm.com/episode/EPISODE_ID" --limit 20 -f json

# Stream-download audio (trial/paid safe, no login for free episodes)
opencli xiaoyuzhou download "https://www.xiaoyuzhoufm.com/episode/EPISODE_ID" --output ./audio

# Latest 15 podcast episodes without login (full pagination after login)
opencli xiaoyuzhou podcast-episodes "https://www.xiaoyuzhoufm.com/podcast/PODCAST_ID" --limit 15 -f json

# Optional: QR login via Web SSO -> syncs ~/.opencli/xiaoyuzhou.json
opencli xiaoyuzhou login
opencli xiaoyuzhou whoami

# Official AI transcript normalized into timestamped cues (after login)
opencli xiaoyuzhou transcript "https://www.xiaoyuzhoufm.com/episode/EPISODE_ID" --mode raw -f json
```

## Update & Uninstall

```bash
opencli plugin update youtube-panel
opencli plugin update xiaoyuzhou-web
opencli plugin uninstall youtube-panel
opencli plugin uninstall xiaoyuzhou-web
```

## License

[MIT](./LICENSE)
