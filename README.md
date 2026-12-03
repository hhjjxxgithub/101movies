# 101Movies

Lightweight movie and TV browser with an HLS player built in Vanilla TypeScript and CSS, no UI frameworks. Works on phones, desktops, and older Smart TV browsers.

![101Movies Preview](docs/preview.png)

## What it does

* Browse trending titles, yearly rankings, and search via TMDB
* Play HLS streams with keyboard and TV remote navigation (Samsung Tizen 4.0 / Chromium 56 compatible)
* Sync watch history and saved lists across devices with a temporary 4 digit code, no account needed
* Optional fullscreen AI upscaling on desktop (WebGPU / WebGL2)
* No ads, no analytics, no tracking

![101Movies Social Preview](public/og-image.png)

## Run locally

Requires Node.js 20+ and a free [TMDB API key](https://www.themoviedb.org/settings/api).

```bash
npm install
```

Add a `.env` file with your own TMDB key and VOD source JSON:

```env
TMDB_API_KEY=your_tmdb_api_key
VOD_SITES_JSON='[{"id":"example","name":"Server 1","api":"https://example.com/api.php/provide/vod","enabled":true,"tier":3}]'
```

```bash
npm run dev
```

## Disclaimer

This repository contains only the frontend interface and metadata or playback utilities. It does not host, store, or bundle any video files or third party streaming sources. You must provide your own API keys and endpoints to self host.

## License

[MIT](LICENSE)
