# BookReader

A small, private PDF reading room built with React, PDF.js, FastAPI, and Docker Compose. PDFs remain in `./books` on your machine. The PDF.js viewer uses 256 KiB HTTP range requests and asks the browser not to stream or prefetch the complete document; it renders only the current page. Uploads are copied to disk in 1 MiB chunks. Nothing requires an account or sends your books to a hosted service.

## Start

From this folder, run:

```sh
docker compose up --build
```

Open <http://localhost:4173>. By default the app is bound to `127.0.0.1` only. To use another local port, set `BOOKREADER_PORT` (for example, `BOOKREADER_PORT=8080 docker compose up --build`). To expose it on a trusted LAN, explicitly set `BOOKREADER_BIND=0.0.0.0`. Add PDFs with **Choose a PDF**; alternatively, copy them into `./books` and reload the library. Data and model directories are mounted from the host.

Run `./scripts/install-command.sh` once to install the `BookReader` command in `~/.local/bin`. After that, `BookReader` starts Compose in the project directory, even if called from elsewhere. Use `BookReader down` to stop it; Compose output stays attached so `Ctrl+C` stops the stack. If `~/.local/bin` is not on `PATH`, add it to your shell's PATH.

## Read aloud

**Browser voice** uses the browser's built-in speech synthesis and highlights the active text in blue as speech reports word boundaries. It reads the current page only. Available voices depend on the browser and operating system.

**Kokoro voice** is optional. The FastAPI service does not load a model until a speech request is made. Download compatible Kokoro ONNX files from the [kokoro-onnx releases](https://github.com/thewh1teagle/kokoro-onnx) and place `kokoro-v1.0.onnx` and `voices-v1.0.bin` in `./models`. This performs inference locally. Kokoro returns page audio rather than word timestamps, so its blue highlight is a best-effort progress indicator—not true word alignment. For genuine word-level synchronization with Kokoro, a timestamp/alignment source is needed.

The browser voice is the lightweight default. Kokoro uses CPU and memory while generating audio; choose browser voice to avoid that additional load. Image-only PDFs need OCR before their text can be read aloud.

## Included

- On-demand PDF byte ranges, current-page rendering and 1.5× maximum device-pixel canvas scale.
- Page navigation, zoom, focus mode, responsive layout, and per-book reading position saved in local browser storage.
- Disk-streamed PDF uploads and range-serving FastAPI endpoint.
- Optional local Kokoro TTS, initialized only on demand and run with one API worker.
- No persistent database, external AI service, or authentication. Keep the app bound to a trusted local network; it is intended for personal use.

## Troubleshooting

- Confirm Docker is running, then inspect logs with `docker compose logs -f`.
- `docker compose down` stops and removes containers; it does not delete `./books` or `./models`.
- Only `.pdf` uploads with a `%PDF-` signature are accepted. Password-protected PDFs need their password entered via additional UI support, which is not included yet.
- The browser voice speech boundary event varies by browser/voice. Kokoro audio highlighting is approximate rather than word-aligned.