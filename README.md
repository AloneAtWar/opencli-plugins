# opencli-plugins

Public plugin monorepo for [@jackwener/opencli](https://github.com/jackwener/opencli).

You can install a **single plugin** from this repository without enabling other plugins.

## Available Plugins

| Plugin | Commands | Description |
| --- | --- | --- |
| `youtube-panel` | `youtube transcript` | Extracts YouTube transcripts directly via InnerTube `get_panel` (`PAmodern_transcript_view`), bypassing `/api/timedtext` HTTP 429 rate limits and browser/PO-token requirements. Drop-in replacement for built-in `opencli youtube transcript`. |

## Installation

Install `opencli` first if you haven't already:

```bash
npm i -g @jackwener/opencli
```

Install a specific plugin (recommended):

```bash
opencli plugin install github:AloneAtWar/opencli-plugins/youtube-panel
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

## Update & Uninstall

```bash
opencli plugin update youtube-panel
opencli plugin uninstall youtube-panel
```

## License

[MIT](./LICENSE)
