"""Document upload parsing + chunking for knowledge bases (Phase 4 RAG).

``parse_document`` extracts plain text from an uploaded file; ``chunk_text``
splits that text into overlapping spans whose char offsets into the *original*
parsed text are recorded on each ``knowledge_documents`` row for citations.
"""

from __future__ import annotations

from dataclasses import dataclass
import io
import mimetypes
from typing import Any


@dataclass(frozen=True)
class ParsedDocument:
    text: str
    truncated: bool = False
    media_kind: str | None = None
    source_mime: str | None = None
    processing: str | None = None
    processing_model: str | None = None
    def __getitem__(self, index: int):
        return (self.text, self.truncated)[index]

    def __iter__(self):
        # Preserve the original ``text, truncated = parse_document(...)`` API.
        yield self.text
        yield self.truncated

    def __eq__(self, other):
        if isinstance(other, tuple):
            return (self.text, self.truncated) == other
        if isinstance(other, ParsedDocument):
            return (
                self.text == other.text
                and self.truncated == other.truncated
                and self.media_kind == other.media_kind
                and self.source_mime == other.source_mime
                and self.processing == other.processing
                and self.processing_model == other.processing_model
            )
        return NotImplemented


class MediaProcessingError(ValueError):
    """Gemini could not produce searchable text; no local content substitute exists."""


class MediaConfigurationError(MediaProcessingError):
    """The configured deployment cannot process media at all."""


@dataclass(frozen=True)
class _MediaProfile:
    kind: str
    mime: str


_MEDIA_BY_EXTENSION = {
    ".png": _MediaProfile("image", "image/png"),
    ".jpg": _MediaProfile("image", "image/jpeg"),
    ".jpeg": _MediaProfile("image", "image/jpeg"),
    ".webp": _MediaProfile("image", "image/webp"),
    ".heic": _MediaProfile("image", "image/heic"),
    ".heif": _MediaProfile("image", "image/heif"),
    ".wav": _MediaProfile("audio", "audio/wav"),
    ".wave": _MediaProfile("audio", "audio/wav"),
    ".mp3": _MediaProfile("audio", "audio/mpeg"),
    ".aif": _MediaProfile("audio", "audio/aiff"),
    ".aiff": _MediaProfile("audio", "audio/aiff"),
    ".aifc": _MediaProfile("audio", "audio/aiff"),
    ".aac": _MediaProfile("audio", "audio/aac"),
    ".ogg": _MediaProfile("audio", "audio/ogg"),
    ".oga": _MediaProfile("audio", "audio/ogg"),
    ".opus": _MediaProfile("audio", "audio/ogg"),
    ".flac": _MediaProfile("audio", "audio/flac"),
    ".mp4": _MediaProfile("video", "video/mp4"),
    ".m4v": _MediaProfile("video", "video/mp4"),
    ".mpeg": _MediaProfile("video", "video/mpeg"),
    ".mov": _MediaProfile("video", "video/mov"),
    ".qt": _MediaProfile("video", "video/mov"),
    ".avi": _MediaProfile("video", "video/avi"),
    ".flv": _MediaProfile("video", "video/x-flv"),
    ".mpg": _MediaProfile("video", "video/mpg"),
    ".webm": _MediaProfile("video", "video/webm"),
    ".wmv": _MediaProfile("video", "video/wmv"),
    ".3gp": _MediaProfile("video", "video/3gpp"),
}
_MEDIA_MIME_ALIASES = {
    "image/jpg": "image/jpeg",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/mp3": "audio/mpeg",
    "audio/x-aiff": "audio/aiff",
    "audio/x-aac": "audio/aac",
    "audio/x-flac": "audio/flac",
    "video/quicktime": "video/mov",
    "video/x-msvideo": "video/avi",
    "video/x-m4v": "video/mp4",
}
_MEDIA_BY_MIME = {}
for _profile in _MEDIA_BY_EXTENSION.values():
    _MEDIA_BY_MIME.setdefault(_profile.mime, _profile)
_GENERIC_UPLOAD_MIMES = {"", "application/octet-stream", "binary/octet-stream"}
MAX_MEDIA_OUTPUT_TOKENS = 8192
MAX_MEDIA_GENERATED_CHARS = 32768
_MEDIA_PROMPTS = {
    "image": (
        "Create an accurate text representation of this image for knowledge retrieval. "
        "Use the headings 'Description' and 'Visible text'. Describe meaningful objects, "
        "relationships, charts, and context. Transcribe readable text verbatim under Visible "
        "text, preserving its order. If there is no readable text, write 'None'. State "
        "uncertainty and never invent details."
    ),
    "audio": (
        "Create an accurate text representation of this audio for knowledge retrieval. "
        "Use the headings 'Transcript' and 'Description'. Transcribe audible speech in "
        "chronological order with MM:SS timestamps and Speaker 1, Speaker 2 labels when "
        "multiple speakers can be distinguished. Mark unintelligible passages instead of "
        "guessing. Describe meaningful non-speech audio concisely under Description."
    ),
    "video": (
        "Create an accurate text representation of this video for knowledge retrieval. "
        "Use the headings 'Overview', 'Transcript', 'Visual events', and 'On-screen text'. "
        "Use MM:SS timestamps. Transcribe audible speech chronologically, describe meaningful "
        "visual actions and scenes, and transcribe readable on-screen text. Mark unintelligible "
        "passages and write 'None' for empty categories. Never invent missing content."
    ),
}

DEFAULT_CHUNK_SIZE = 800
DEFAULT_CHUNK_OVERLAP = 120
MAX_UPLOAD_BYTES = 8 * 1024 * 1024  # 8MB upload cap

_TEXT_EXTENSIONS = {".md", ".markdown", ".txt"}
_DOCX_MIMES = {
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}


def _decode_text(content: bytes) -> str:
    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        return content.decode("utf-8", errors="replace")


MAX_PARSE_PAGES = 200
MAX_PARSED_CHARS = 2 * 1024 * 1024  # 2MB extracted text per upload


def _parse_pdf(content: bytes) -> tuple[str, bool]:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(content))
    parts: list[str] = []
    total = 0
    truncated = len(reader.pages) > MAX_PARSE_PAGES
    for page in reader.pages[:MAX_PARSE_PAGES]:
        text = page.extract_text() or ""
        if total + len(text) > MAX_PARSED_CHARS:
            text = text[: max(0, MAX_PARSED_CHARS - total)]
            parts.append(text)
            truncated = True
            break
        parts.append(text)
        total += len(text)
    return "\n".join(parts), truncated


def _parse_docx(content: bytes) -> tuple[str, bool]:
    import docx

    # Zip-bomb guard: compressed bytes already passed the 8MB upload cap, but
    # the XML inside can expand orders of magnitude beyond it.
    if len(content) > 0 and _expand_ratio(content) > 100:
        raise ValueError("Document expands beyond the allowed decompression ratio")
    document = docx.Document(io.BytesIO(content))
    parts: list[str] = []
    total = 0
    for para in document.paragraphs:
        text = para.text
        if total + len(text) + 1 > MAX_PARSED_CHARS:
            parts.append(text[: max(0, MAX_PARSED_CHARS - total)])
            return "\n".join(parts), True
        parts.append(text)
        total += len(text) + 1
    return "\n".join(parts), False


def _expand_ratio(content: bytes) -> float:
    """Rough zip expansion ratio for zip-based formats (docx/pdf)."""
    import zipfile

    try:
        with zipfile.ZipFile(io.BytesIO(content)) as zf:
            nominal = sum(info.file_size for info in zf.infolist())
            return nominal / max(1, len(content))
    except Exception:
        return 0.0


def profile_label(mime: str) -> str:
    return mime.split("/", 1)[0] if "/" in mime else "media"


def _media_profile(ext: str, declared_mime: str) -> _MediaProfile | None:
    by_extension = _MEDIA_BY_EXTENSION.get(ext)
    if by_extension:
        # An extension identifies the container when browsers omit its MIME or
        # use a generic upload MIME. Other mismatches are rejected instead of
        # sending bytes under the wrong Gemini media profile.
        normalized = _MEDIA_MIME_ALIASES.get(declared_mime, declared_mime)
        if normalized not in _GENERIC_UPLOAD_MIMES and normalized != by_extension.mime:
            # Browser/container aliases have no universally registered MIME;
            # require a matching family and otherwise use the explicit profile.
            if normalized.split("/", 1)[0] != by_extension.kind:
                raise ValueError(
                    f"File extension {ext} does not match declared MIME {declared_mime}"
                )
        return by_extension
    normalized = _MEDIA_MIME_ALIASES.get(declared_mime, declared_mime)
    profile = _MEDIA_BY_MIME.get(normalized)
    if profile is not None:
        return profile
    if normalized.split("/", 1)[0] in {"image", "audio", "video"}:
        raise ValueError(
            f"Unsupported {profile_label(normalized)} MIME {normalized}. Supported images: "
            "PNG, JPEG, WEBP, HEIC, HEIF; audio: WAV, MP3, AIFF, AAC, OGG, FLAC; "
            "video: MP4, MPEG, MOV, AVI, FLV, MPG, WEBM, WMV, 3GPP."
        )
    return None


def _gemini_media(profile: _MediaProfile, filename: str, content: bytes) -> ParsedDocument:
    from app.config import settings

    model = settings.gemini_model.strip()
    if not settings.google_api_key.strip() or not model:
        raise MediaConfigurationError(
            f"{profile.kind.title()} ingestion requires GOOGLE_API_KEY and a configured "
            "GEMINI_MODEL. No description or transcript was generated."
        )
    if not content:
        raise MediaProcessingError("The uploaded media file is empty")

    from google import genai
    from google.genai import types

    from app.services.tracing import model_call_span

    client = genai.Client(api_key=settings.google_api_key)
    prompt = _MEDIA_PROMPTS[profile.kind]
    media_part = types.Part.from_bytes(data=content, mime_type=profile.mime)
    try:
        with model_call_span("google", model) as call:
            call.set_io(prompt=prompt)
            response = client.models.generate_content(
                model=model,
                contents=[prompt, media_part],
                config=types.GenerateContentConfig(
                    temperature=0,
                    max_output_tokens=MAX_MEDIA_OUTPUT_TOKENS,
                    # Long recordings need the output budget for transcription,
                    # not hidden reasoning tokens.
                    thinking_config=types.ThinkingConfig(thinking_budget=0)
                    if model.startswith("gemini-2.5")
                    else None,
                ),
            )
            call.set_usage_from(response)
            text = (response.text or "").strip()
            call.set_io(completion=text)
    except Exception as exc:
        raise MediaProcessingError(
            f"Gemini could not process {filename or 'media upload'} ({profile.mime}) "
            f"with {model}: {exc}"
        ) from exc

    finish_reasons = [
        getattr(candidate, "finish_reason", None)
        for candidate in (getattr(response, "candidates", None) or [])
    ]
    truncated = any(
        "MAX_TOKENS" in str(getattr(reason, "name", reason)).upper()
        for reason in finish_reasons
    )
    if text and len(text) > MAX_MEDIA_GENERATED_CHARS:
        text = text[:MAX_MEDIA_GENERATED_CHARS].rstrip()
        truncated = True
    if not text:
        # Do not index a caption invented from metadata or an empty response.
        # A blocked/safety response is still an explicit failed ingestion.
        raise MediaProcessingError(
            f"Gemini returned no searchable text for {filename or 'media upload'}; "
            "the file may be unsupported or the response may have been blocked."
        )
    return ParsedDocument(
        text=text,
        truncated=truncated,
        media_kind=profile.kind,
        source_mime=profile.mime,
        processing=f"gemini_{profile.kind}_{'description' if profile.kind == 'image' else 'transcription'}",
        processing_model=model,
    )


def parse_document(
    filename: str,
    content: bytes,
    mime: str | None = None,
) -> ParsedDocument:
    """Extract text from PDF/DOCX/text or produce text through Gemini media.

    Media descriptions/transcriptions include their processing provenance. A
    missing key, unsupported profile, blocked response, or provider failure is
    an error: a hash/placeholder is never represented as extracted content.
    """
    name = (filename or "").lower()
    ext = name.rsplit(".", 1)[-1] if "." in name else ""
    ext = f".{ext}" if ext else ""
    declared_mime = (mime or "").split(";")[0].strip().lower()
    if not ext:
        ext = mimetypes.guess_extension(declared_mime) if declared_mime else ""
        ext = ext or ""

    try:
        profile = _media_profile(ext, declared_mime)
        if profile is not None:
            return _gemini_media(profile, filename, content)
        if ext == ".pdf" or (not ext and declared_mime == "application/pdf"):
            text, truncated = _parse_pdf(content)
            return ParsedDocument(text=text, truncated=truncated)
        if ext == ".docx" or (not ext and declared_mime in _DOCX_MIMES):
            text, truncated = _parse_docx(content)
            return ParsedDocument(text=text, truncated=truncated)
        if ext in _TEXT_EXTENSIONS or (not ext and declared_mime.startswith("text/")):
            text = _decode_text(content)
            return ParsedDocument(text=text)
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"Could not parse {filename or 'upload'}: {exc}") from exc

    raise ValueError(
        f"Unsupported document type for {filename or 'upload'} "
        "(supported: PDF, DOCX, Markdown, text, PNG/JPEG/WEBP/HEIC/HEIF images, "
        "WAV/MP3/AIFF/AAC/OGG/FLAC audio, and MP4/MPEG/MOV/AVI/FLV/MPG/WEBM/WMV/3GPP video)"
    )


def _split_point(text: str, start: int, limit: int) -> int:
    """Choose where chunk [start..limit) should end.

    Prefer the last sentence boundary anywhere in the window; else the last
    word boundary in the back half, then any word boundary earlier; hard-split
    at ``limit`` only when no boundary exists at all (an overlong word).
    """

    def _sentence_end(at: int) -> bool:
        if text[at] not in ".!?":
            return False
        nxt = at + 1
        return nxt >= len(text) or text[nxt].isspace()

    floor = start + (limit - start) // 2
    for i in range(limit - 1, start, -1):
        if _sentence_end(i):
            return i + 1
    for i in range(limit - 1, floor - 1, -1):
        if text[i].isspace():
            return i
    for i in range(floor - 1, start, -1):
        if text[i].isspace():
            return i
    return limit


def chunk_text(
    text: str,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    overlap: int = DEFAULT_CHUNK_OVERLAP,
) -> list[dict[str, Any]]:
    """Split text into overlapping chunks on sentence/word boundaries.

    Returns ``[{text, start, end}]`` where start/end are char offsets into the
    input (chunk text is stripped of surrounding whitespace; offsets cover the
    stripped span). A single word longer than ``chunk_size`` is hard-split.
    Empty/whitespace-only input returns ``[]``.
    """
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    if overlap < 0 or overlap >= chunk_size:
        raise ValueError("overlap must be >= 0 and < chunk_size")
    if not text or not text.strip():
        return []

    chunks: list[dict[str, Any]] = []
    n = len(text)
    start = 0
    while text[start].isspace():
        start += 1

    while start < n:
        end = min(start + chunk_size, n)
        if end < n:
            end = _split_point(text, start, end)
            while end > start and text[end - 1].isspace():
                end -= 1
        piece = text[start:end].strip()
        if piece:
            first = start
            while first < end and text[first].isspace():
                first += 1
            last = end
            while last > first and text[last - 1].isspace():
                last -= 1
            chunks.append({"text": piece, "start": first, "end": last})
        if end >= n:
            break
        prev = start
        start = max(end - overlap, prev + 1)
        # Prefer word-aligned starts, but never create a coverage gap:
        # mid-word continuation (hard splits) must resume at `start` itself.
        if not text[start].isspace() and not text[start - 1].isspace():
            boundary = start
            while boundary < n and not text[boundary].isspace():
                boundary += 1
            if boundary <= end:
                start = boundary
        while start < n and text[start].isspace():
            start += 1
    return chunks


def chunk_by_strategy(
    text: str,
    strategy: str,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    overlap: int = DEFAULT_CHUNK_OVERLAP,
) -> list[dict[str, Any]]:
    """Split text with the library's chunk strategy.

    ``sentence`` is the Phase 4 splitter. ``fixed`` cuts hard windows.
    ``paragraph`` keeps blank-line blocks, and falls back to the sentence
    splitter when a block is longer than ``chunk_size``.
    """
    if strategy == "fixed":
        return _chunk_fixed(text, chunk_size, overlap)
    if strategy == "paragraph":
        return _chunk_paragraphs(text, chunk_size, overlap)
    return chunk_text(text, chunk_size, overlap)


def _chunk_fixed(text: str, chunk_size: int, overlap: int) -> list[dict[str, Any]]:
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    if overlap < 0 or overlap >= chunk_size:
        raise ValueError("overlap must be >= 0 and < chunk_size")
    if not text or not text.strip():
        return []
    chunks: list[dict[str, Any]] = []
    n = len(text)
    start = 0
    while start < n and text[start].isspace():
        start += 1
    while start < n:
        end = min(start + chunk_size, n)
        piece = text[start:end].strip()
        if piece:
            first = start
            while first < end and text[first].isspace():
                first += 1
            last = end
            while last > first and text[last - 1].isspace():
                last -= 1
            chunks.append({"text": piece, "start": first, "end": last})
        if end >= n:
            break
        start = max(end - overlap, start + 1)
        while start < n and text[start].isspace():
            start += 1
    return chunks


def _chunk_paragraphs(text: str, chunk_size: int, overlap: int) -> list[dict[str, Any]]:
    if not text or not text.strip():
        return []
    chunks: list[dict[str, Any]] = []
    start = 0
    n = len(text)
    while start < n:
        gap = text.find("\n\n", start)
        end = gap if gap != -1 else n
        block = text[start:end]
        if block.strip():
            if len(block.strip()) > chunk_size:
                for piece in chunk_text(block, chunk_size, overlap):
                    chunks.append(
                        {
                            "text": piece["text"],
                            "start": start + piece["start"],
                            "end": start + piece["end"],
                        }
                    )
            else:
                first = start
                while first < end and text[first].isspace():
                    first += 1
                last = end
                while last > first and text[last - 1].isspace():
                    last -= 1
                chunks.append({"text": text[first:last], "start": first, "end": last})
        if gap == -1:
            break
        start = gap + 2
    return chunks
