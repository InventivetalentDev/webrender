# webrender

Screenshot API. `/render` opens a URL in headless Chromium, saves one image per requested size, and returns links to the images. A separate static web server serves the images from the renders directory at `PUBLIC_BASE_URL`. Images are deleted after one hour, or sooner (oldest first) when the directory grows past `RENDERS_MAX_MB`. Images over 20 MB are refused.

## API

`GET` or `POST /render`

| Parameter | Description |
|---|---|
| `url` | Page to render. `http` or `https` only. |
| `options` | JSON object (a JSON string in the query string). See below. |
| `redirect` | If set, respond with a redirect to the first image instead of JSON. |

| Option | Default | Limits |
|---|---|---|
| `sizes` | `"1280x800"` | 1 to 3 entries of `WIDTHxHEIGHT`, each side 100 to 2560, at most 16 megapixels including `scale` |
| `width`, `height` | | Used when `sizes` is not set |
| `delay` | `1` | Seconds to wait after the page loads, 0 to 5 |
| `crop` | `false` | `true` captures only the viewport; otherwise the full page, up to 8000 px or 16 megapixels |
| `selector` | `"html"` | Capture only this element |
| `hide` | `[]` | Up to 10 selectors to hide |
| `scale` | `1` | Device pixel ratio, 0.5 to 2 |
| `format` | `"png"` | `png`, `jpg` or `webp` |
| `transparent` | `false` | Transparent background (`png` and `webp`) |

Response:

```json
{"url": "https://example.com/", "image": "https://img.example/…png", "images": ["…"], "options": {…}}
```

Errors return `{"error": "…"}` with status 400 (bad input or blocked URL), 429 (too many renders in progress), 502 (the page failed to load) or 504 (the render passed its deadline).

## Running

```sh
cp .env.example .env   # then edit it
docker compose up -d --build
```

The app listens on `127.0.0.1:$PORT` for a reverse proxy in front of it. `RENDERS_DIR` must be writable by `WEBRENDER_UID` and readable by the static web server.

## Safety limits

- **One Chromium per container.** Each render gets its own browser context, which is always closed afterwards, including when the client disconnects or the deadline passes. If a render doesn't stop within 5 seconds of that, or Chromium stops responding, the app kills Chromium and starts a new one. Chromium is also replaced every 50 renders.
- **Bounded work.** At most `MAX_CONCURRENT` renders run at once and `MAX_QUEUED` wait; more requests get 429. Every request has a hard deadline (`RENDER_TIMEOUT_MS`), queue time included.
- **Container limits.** `compose.yaml` caps memory, CPU and process count, runs as a non-root user with a read-only root file system and no Linux capabilities, and uses `init` to reap exited Chromium processes.
- **No access to internal networks.** Chromium sends all traffic through a proxy inside the app. The proxy resolves every hostname itself and refuses private, loopback, link-local and other non-public addresses, plus anything in `BLOCKED_ADDRESSES`. This covers redirects, subresources, WebSockets and DNS rebinding. UDP can't go through the proxy, so QUIC (and with it WebTransport) is turned off, and a Chromium policy stops WebRTC from sending UDP.
- **Chromium runs with `--no-sandbox`.** Chromium's own sandbox needs user namespaces or a setuid helper, which the hardened container does not allow. A browser exploit would therefore get the app's (unprivileged) user inside the container, and could open network connections that skip the proxy. For a hard guarantee, also block the container's network from reaching private ranges and the host at the firewall.
