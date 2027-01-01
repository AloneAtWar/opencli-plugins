# opencli-plugins

Public plugin monorepo for [@jackwener/opencli](https://github.com/jackwener/opencli).

You can install a **single plugin** from this repository without enabling other plugins.

## Available Plugins

| Plugin | Commands | Description |
| --- | --- | --- |
| `youtube-panel` | `youtube transcript`, `download` | Extracts YouTube transcripts directly via InnerTube `get_panel` (`PAmodern_transcript_view`, browserless, bypassing `/api/timedtext` HTTP 429), and downloads YouTube audio/video via `yt-dlp` using **live browser cookies** (ephemeral `0o600` cookie file auto-cleaned on exit; bypasses Windows Chrome cookie locks and bot checks). |
| `xiaoyuzhou-web` | `xiaoyuzhou episode`, `download`, `comments`, `transcript`, `podcast`, `podcast-episodes`, `whoami` | Public-first Xiaoyuzhou (小宇宙) adapter via Next.js SSR `__NEXT_DATA__` (no login or browser required for episode metadata, shownotes, audio download, top-20 hot comments, and latest-15 podcast episodes), plus **in-memory browser-cookie** official AI transcripts (reuses your logged-in `xiaoyuzhoufm.com` browser session directly; never writes `~/.opencli/xiaoyuzhou.json` to disk). |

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

Once installed, `opencli youtube transcript` automatically uses `youtube-panel` (no browser extension required), and `opencli youtube download` reuses your live browser cookies via OpenCLI Browser Bridge:

```bash
# Readable grouped blocks (default, no browser required)
opencli youtube transcript "https://www.youtube.com/watch?v=VIDEO_ID" --lang zh

# Raw timestamped segments in JSON
opencli youtube transcript "https://www.youtube.com/watch?v=VIDEO_ID" --lang zh --mode raw -f json

# Download audio only for ASR transcription using live browser cookies (auto-cleaned temp jar)
opencli youtube download "https://www.youtube.com/watch?v=VIDEO_ID" --output ./media --quality audio -f json

# Download video (presets: audio, 480p, 720p, 1080p, best, or any raw yt-dlp -f selector)
opencli youtube download "https://www.youtube.com/watch?v=VIDEO_ID" --output ./media --quality 720p
```

## Usage (`xiaoyuzhou-web`)

Once installed, public `opencli xiaoyuzhou` commands work **without login or browser**, and `transcript` / `whoami` reuse your logged-in `xiaoyuzhoufm.com` browser cookies directly in memory (zero plaintext token files written to disk):

```bash
# Public episode metadata, shownotes, audio URL & pay/trial status (no login)
opencli xiaoyuzhou episode "https://www.xiaoyuzhoufm.com/episode/EPISODE_ID" -f json

# Top-20 hot comments without login
opencli xiaoyuzhou comments "https://www.xiaoyuzhoufm.com/episode/EPISODE_ID" --limit 20 -f json

# Stream-download audio (trial/paid safe, no login for free episodes)
opencli xiaoyuzhou download "https://www.xiaoyuzhoufm.com/episode/EPISODE_ID" --output ./audio

# Latest 15 podcast episodes without login
opencli xiaoyuzhou podcast-episodes "https://www.xiaoyuzhoufm.com/podcast/PODCAST_ID" --limit 15 -f json

# Check live browser login status (sign in at xiaoyuzhoufm.com in your browser; never writes to disk)
opencli xiaoyuzhou whoami

# Official AI transcript normalized into timestamped cues (uses live browser cookies in memory)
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
