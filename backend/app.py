import asyncio
import hashlib
import io
import json
import os
import re
import shutil
from pathlib import Path
from typing import Annotated
from urllib.parse import quote

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

BOOKS_DIR = Path(os.getenv("BOOKS_DIR", "./books")).resolve()
MODELS_DIR = Path(os.getenv("MODELS_DIR", "./models")).resolve()
SPEECH_CACHE_DIR = Path(os.getenv("SPEECH_CACHE_DIR", "./speech-cache")).resolve()
BOOKS_DIR.mkdir(parents=True, exist_ok=True)
MODELS_DIR.mkdir(parents=True, exist_ok=True)
SPEECH_CACHE_DIR.mkdir(parents=True, exist_ok=True)
CHUNK_BYTES = 1024 * 1024
_kokoro = None
_kokoro_lock = asyncio.Lock()
_kokoro_inference_lock = asyncio.Lock()
_speech_cache_locks: dict[str, asyncio.Lock] = {}
_speech_cache_locks_lock = asyncio.Lock()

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
        shutil.rmtree(_book_cache_path(filename), ignore_errors=True)
    finally:
        temporary.unlink(missing_ok=True)
        await file.close()
    return {"name": filename, "size": destination.stat().st_size}


def _book_cache_path(filename: str) -> Path:
    book_id = hashlib.sha256(filename.encode("utf-8")).hexdigest()
    return SPEECH_CACHE_DIR / book_id


@app.delete("/api/books/{filename:path}")
async def delete_book(filename: str):
    path = safe_book_path(filename)
    path.unlink()
    shutil.rmtree(_book_cache_path(filename), ignore_errors=True)
    return {"name": filename, "deleted": True}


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
    book: str | None = Field(default=None, max_length=255)
    page: int = Field(default=1, ge=1)
    chunk: int = Field(default=0, ge=0)


async def _speech_cache_lock(key: str) -> asyncio.Lock:
    async with _speech_cache_locks_lock:
        return _speech_cache_locks.setdefault(key, asyncio.Lock())


@app.post("/api/speech")
async def synthesize_speech(payload: SpeechRequest):
    global _kokoro
    cache_file = None
    timing_file = None
    if payload.book:
        safe_book_path(payload.book)
        cache_identity = "\0".join((payload.book, str(payload.page), payload.voice,
                                      str(payload.speed), str(payload.chunk), payload.text))
        cache_key = hashlib.sha256(cache_identity.encode("utf-8")).hexdigest()
        cache_file = _book_cache_path(payload.book) / f"{payload.page}-{cache_key}.wav"
        timing_file = cache_file.with_suffix(".json")
    try:
        if cache_file:
            cache_file.parent.mkdir(parents=True, exist_ok=True)
        cache_lock = await _speech_cache_lock(str(cache_file)) if cache_file else asyncio.Lock()
        async with cache_lock:
            if cache_file and cache_file.is_file():
                return StreamingResponse(cache_file.open("rb"), media_type="audio/wav", headers={
                    "Cache-Control": "private, max-age=31536000, immutable", "X-Speech-Cache": "hit",
                })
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
            async with _kokoro_inference_lock:
                if engine.has_timings:
                    audio, sample_rate, phoneme_timings = await asyncio.to_thread(
                        engine.create_timed, payload.text, voice=payload.voice,
                        speed=payload.speed, lang="en-us",
                    )
                else:
                    audio, sample_rate = await asyncio.to_thread(
                        engine.create, payload.text, voice=payload.voice, speed=payload.speed, lang="en-us"
                    )
                    phoneme_timings = []
            import soundfile as sf
            buffer = io.BytesIO()
            sf.write(buffer, audio, sample_rate, format="WAV", subtype="PCM_16")
            word_timings = []
            word_start = None
            word_end = None
            for timing in [*phoneme_timings, None]:
                if timing is not None and timing.phoneme != " ":
                    if word_start is None:
                        word_start = timing.start
                    word_end = timing.end
                    continue
                if word_start is not None:
                    word_timings.append({"start": word_start, "end": word_end})
                    word_start = word_end = None
            if cache_file:
                audio_temporary = cache_file.with_suffix(f".{os.getpid()}.tmp")
                audio_temporary.write_bytes(buffer.getvalue())
                audio_temporary.replace(cache_file)
                timing_temporary = timing_file.with_suffix(f".{os.getpid()}.tmp")
                timing_temporary.write_text(json.dumps(word_timings), encoding="utf-8")
                timing_temporary.replace(timing_file)
                source = cache_file.open("rb")
            else:
                buffer.seek(0)
                source = buffer
            return StreamingResponse(source, media_type="audio/wav", headers={
                "Cache-Control": "private, max-age=31536000, immutable" if cache_file else "no-store",
                "X-Speech-Cache": "miss" if cache_file else "disabled",
            })
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"Speech generation failed: {error}") from error


@app.post("/api/speech/timings")
async def speech_timings(payload: SpeechRequest):
    if not payload.book:
        raise HTTPException(status_code=400, detail="A book name is required for timing lookup.")
    safe_book_path(payload.book)
    cache_identity = "\0".join((payload.book, str(payload.page), payload.voice,
                                  str(payload.speed), str(payload.chunk), payload.text))
    cache_key = hashlib.sha256(cache_identity.encode("utf-8")).hexdigest()
    timing_file = _book_cache_path(payload.book) / f"{payload.page}-{cache_key}.json"
    if not timing_file.is_file():
        return JSONResponse(content=[], headers={"Cache-Control": "no-store"})
    return JSONResponse(content=json.loads(timing_file.read_text(encoding="utf-8")), headers={
        "Cache-Control": "private, max-age=31536000, immutable",
    })
