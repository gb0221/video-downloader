# Video Downloader

A local desktop app for downloading videos from YouTube, Instagram, Twitter/X, TikTok and other sites supported by [yt-dlp](https://github.com/yt-dlp/yt-dlp). Runs as either a small Express web app or a packaged Electron app for macOS.

Files are auto-named `Source_DD-MM-YYYY_Title.ext`, re-encoded to H.264/AAC only when needed for QuickTime compatibility, and cleaned up from temp storage after delivery.

## Requirements

- Node.js 18+
- [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) on your `PATH`, or placed at `bin/yt-dlp`
- ffmpeg is bundled via `ffmpeg-static` (no separate install needed)
- Chrome installed (cookies are read from your Chrome profile for sites that require login)

## Run as a web app

```sh
npm install
npm start
```

Then open <http://localhost:3000>.

## Run as an Electron desktop app

```sh
npm install
npm run electron
```

## Build a macOS `.dmg`

Place a `yt-dlp` binary at `bin/yt-dlp` (download from [yt-dlp releases](https://github.com/yt-dlp/yt-dlp/releases) — the `yt-dlp_macos` build), then:

```sh
npm run build
```

The DMG is written to `dist/`.

## Environment variables

| Variable      | Purpose                                                   |
| ------------- | --------------------------------------------------------- |
| `YTDLP_PATH`  | Override the auto-detected `yt-dlp` binary path.          |
| `FFMPEG_BIN`  | Override the bundled `ffmpeg-static` binary path.         |

## License

ISC
