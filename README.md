# BookReader

A small, private PDF reading room built with React, PDF.js, FastAPI, and Docker Compose. PDFs remain in `./books` on your machine. The PDF.js viewer uses 256 KiB HTTP range requests and asks the browser not to stream or prefetch the complete document; it renders only the current page. Uploads are copied to disk in 1 MiB chunks. Nothing requires an account or sends your books to a hosted service.

## Start

From this folder, run:

```sh
docker compose up --build
```

Open <http://localhost:4173>. By default the app is bound to `127.0.0.1` only. To use another local port, set `BOOKREADER_PORT` (for example, `BOOKREADER_PORT=8080 docker compose up --build`). To expose it on a trusted LAN, explicitly set `BOOKREADER_BIND=0.0.0.0`. Add PDFs with **Choose a PDF**; alternatively, copy them into `./books` and reload the library. Data and model directories are mounted from the host.

If Docker Hub is blocked on your network, make sure Docker Engine is configured to use your VPN/proxy for image pulls. The `BookReader` launcher also detects common host HTTP proxies (including `127.0.0.1:8118`) and passes the working one into image build steps such as npm and apt. When using `docker compose up --build` directly, set `BOOKREADER_BUILD_HTTP_PROXY` in `.env` (see `.env.example`), for example `BOOKREADER_BUILD_HTTP_PROXY=http://127.0.0.1:8118`. A SOCKS-only tunnel is not an HTTP proxy: use its local HTTP/Privoxy endpoint for build steps. The Compose build network is set to host so these build steps can reach a proxy bound to the host's loopback interface.

Run `./scripts/install-command.sh` once to install the `BookReader` command in `~/.local/bin`. After that, `BookReader` starts Compose in the project directory, even if called from elsewhere. Use `BookReader down` to stop it; Compose output stays attached so `Ctrl+C` stops the stack. If `~/.local/bin` is not on `PATH`, add it to your shell's PATH.

## Read aloud

**Browser voice** uses the browser's built-in speech synthesis and highlights the active word as speech reports word boundaries. Select text in the PDF to open a **Play** action that starts reading from the selected passage. It reads the rest of the current page. Available voices depend on the browser and operating system.

**Kokoro voice** is optional. The FastAPI service does not load a model until a speech request is made. Download compatible Kokoro ONNX files from the [kokoro-onnx releases](https://github.com/thewh1teagle/kokoro-onnx) and place `kokoro-v1.0.onnx` and `voices-v1.0.bin` in `./models`. This performs inference locally. Kokoro audio is generated in sentence groups and cached by book, page, voice, speed, and text in `./speech-cache`; later reads reuse the saved WAV files. Removing a book in the library removes its cache, and replacing an uploaded PDF invalidates its prior audio. Models that report durations (including the installed Kokoro v1.0 ONNX model) provide phoneme times, which the API combines into word intervals for playback highlighting. Models without duration outputs use an estimated progress indicator. Browser speech continues to use the browser's reported word boundaries.

The reader checks whether both Kokoro files exist and reports when the voice is unavailable. After adding the files, reload the app; the models are loaded on the first Kokoro request.

The browser voice is the lightweight default. Kokoro uses CPU and memory while generating audio; choose browser voice to avoid that additional load. Image-only PDFs need OCR before their text can be read aloud. The active-word overlay follows the rendered PDF text at different zoom levels and stays translucent so the page text remains legible.

## Included

- On-demand PDF byte ranges, current-page rendering and up to 3× reader zoom (with a capped device-pixel canvas scale).
- Page navigation, zoom, focus mode, responsive layout, and per-book reading position saved in local browser storage.
- Light/dark theme selection and text-selection highlights/notes saved locally in the browser. Annotations are reader overlays and do not modify or export changes into the original PDF.
- Disk-streamed PDF uploads and range-serving FastAPI endpoint.
- Optional local Kokoro TTS with duration-based word highlighting where model timings are available, initialized only on demand, generated in sequential sentence groups, and persisted in a reusable local audio cache.
- No persistent database, external AI service, or authentication. Keep the app bound to a trusted local network; it is intended for personal use.

## Troubleshooting

- Confirm Docker is running, then inspect logs with `docker compose logs -f`.
- `docker compose down` stops and removes containers; it does not delete `./books` or `./models`.
- Only `.pdf` uploads with a `%PDF-` signature are accepted. Password-protected PDFs need their password entered via additional UI support, which is not included yet.
- The browser voice speech boundary event varies by browser/voice. Kokoro audio highlighting is approximate rather than word-aligned.