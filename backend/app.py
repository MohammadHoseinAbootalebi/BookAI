import asyncio
import os
import re
from pathlib import Path
from typing import Annotated
from urllib.parse import quote

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

BOOKS_DIR = Path(os.getenv("BOOKS_DIR", "./books")).resolve()
MODELS_DIR = Path(os.getenv("MODELS_DIR", "./models")).resolve()
BOOKS_DIR.mkdir(parents=True, exist_ok=True)
MODELS_DIR.mkdir(parents=True, exist_ok=True)
CHUNK_BYTES = 1024 * 1024
_kokoro = None
_kokoro_lock = asyncio.Lock()
_kokoro_inference_lock = asyncio.Lock()

app = FastAPI(title="BookReader API", version="1.0.0")


def safe_book_path(filename: str) -> Path:
    if not filename or Path(filename).name != filename or filename in {".", ".."}:
        raise HTTPException(status_code=400, detail="Invalid book filename.")
    path = (BOOKS_DIR / filename).resolve()
    if path.parent != BOOKS_DIR or path.suffix.lower() != ".pdf":
        raise HTTPException(status_code=404, detail="PDF not found.")
    if not path.is_file():
        raise HTTPException(status_code=404, detail="PDF not found.")
    return path


@app.get("/api/health")
async def health():
    models_available = (MODELS_DIR / "kokoro-v1.0.onnx").is_file() and (MODELS_DIR / "voices-v1.0.bin").is_file()
    return {"status": "ok", "kokoro_loaded": _kokoro is not None, "kokoro_available": models_available}


@app.get("/api/books")
async def list_books():
    books = [
        {"name": path.name, "size": path.stat().st_size}
        for path in BOOKS_DIR.iterdir()
        if path.is_file() and path.suffix.lower() == ".pdf"
    ]
    return sorted(books, key=lambda book: book["name"].lower())


@app.post("/api/books")
async def upload_book(file: Annotated[UploadFile, File()]):
    filename = Path(file.filename or "").name
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=415, detail="Please choose a PDF file.")
    if not re.fullmatch(r"[\w .()\[\]-]+\.pdf", filename, flags=re.IGNORECASE):
        raise HTTPException(status_code=400, detail="Use a simple filename (letters, numbers, spaces, . _ -).")
    destination = (BOOKS_DIR / filename).resolve()
    if destination.parent != BOOKS_DIR:
        raise HTTPException(status_code=400, detail="Invalid filename.")
    temporary = destination.with_name(destination.name + ".uploading")
    try:
        with temporary.open("wb") as output:
            while chunk := await file.read(CHUNK_BYTES):
                output.write(chunk)
        with temporary.open("rb") as uploaded:
            if uploaded.read(5) != b"%PDF-":
                raise HTTPException(status_code=415, detail="This file does not appear to be a PDF.")
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)
        await file.close()
    return {"name": filename, "size": destination.stat().st_size}


async def _file_response(path: Path, size: int, range_header: str | None):
    if range_header is None:
        return StreamingResponse(_stream(path, 0, size), media_type="application/pdf", headers={
            "Accept-Ranges": "bytes", "Content-Length": str(size),
            "Content-Disposition": f"inline; filename*=UTF-8''{quote(path.name)}",
            "Cache-Control": "no-store",
        })
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
    if not match:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    start_s, end_s = match.groups()
    if not start_s and not end_s:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    if start_s:
        start = int(start_s)
        end = min(int(end_s), size - 1) if end_s else size - 1
    else:
        suffix_length = int(end_s)
        start, end = max(0, size - suffix_length), size - 1
    if start >= size or end < start:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    length = end - start + 1
    return StreamingResponse(
        _stream(path, start, length), status_code=206, media_type="application/pdf",
        headers={"Accept-Ranges": "bytes", "Content-Range": f"bytes {start}-{end}/{size}",
                 "Content-Length": str(length), "Cache-Control": "no-store"},
    )


async def _stream(path: Path, start: int, length: int):
    remaining = length
    with path.open("rb") as book:
        book.seek(start)
        while remaining:
            chunk = book.read(min(CHUNK_BYTES, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


@app.get("/books/{filename:path}")
async def ranged_book(filename: str, request: Request):
    path = safe_book_path(filename)
    return await _file_response(path, path.stat().st_size, request.headers.get("range"))


class SpeechRequest(BaseModel):
    text: str = Field(min_length=1, max_length=12000)
    voice: str = Field(default="af_sarah", pattern=r"^[a-zA-Z0-9_-]{1,40}$")
    speed: float = Field(default=1.0, ge=0.7, le=1.3)


@app.post("/api/speech")
async def synthesize_speech(payload: SpeechRequest):
    global _kokoro
    model_path = MODELS_DIR / "kokoro-v1.0.onnx"
    voices_path = MODELS_DIR / "voices-v1.0.bin"
    if not model_path.is_file() or not voices_path.is_file():
        raise HTTPException(
            status_code=503,
            detail="Kokoro models are not installed. Use the browser voice, or add kokoro-v1.0.onnx and voices-v1.0.bin to ./models.",
        )
    async with _kokoro_lock:
        if _kokoro is None:
            try:
                from kokoro_onnx import Kokoro
                _kokoro = Kokoro(str(model_path), str(voices_path))
            except Exception as error:
                raise HTTPException(status_code=500, detail=f"Could not load Kokoro: {error}") from error
        engine = _kokoro
    try:
        async with _kokoro_inference_lock:
            audio, sample_rate = await asyncio.to_thread(
                engine.create, payload.text, voice=payload.voice, speed=payload.speed, lang="en-us"
            )
        import io
        import soundfile as sf
        buffer = io.BytesIO()
        sf.write(buffer, audio, sample_rate, format="WAV", subtype="PCM_16")
        buffer.seek(0)
        return StreamingResponse(buffer, media_type="audio/wav", headers={"Cache-Control": "no-store"})
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"Speech generation failed: {error}") from error