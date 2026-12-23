"""Document extraction, per-session storage, search, and Groq LLM helper."""

from __future__ import annotations

import io
import json
import math
import os
import re
import secrets
import tempfile
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from docx import Document as DocxDocument
from dotenv import load_dotenv
from groq import Groq
from pypdf import PdfReader

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(tempfile.gettempdir()) / "rag_data" if os.getenv("VERCEL") else BASE_DIR / "data"
SESSIONS_DIR = DATA_DIR / "sessions"

load_dotenv(BASE_DIR / ".env", override=False)

GROQ_API_KEY = os.getenv("GROQ_API_KEY", "").strip()
GROQ_MODEL = (os.getenv("GROQ_MODEL") or "openai/gpt-oss-120b").strip()
CHUNK_SIZE = int(os.getenv("CHUNK_SIZE") or "800")
CHUNK_OVERLAP = int(os.getenv("CHUNK_OVERLAP") or "150")
TOP_K = int(os.getenv("TOP_K") or "5")
SUPPORTED_EXTENSIONS = {".pdf", ".txt", ".md", ".docx", ".csv", ".json"}
MAX_HISTORY_MESSAGES = 50

SYSTEM_PROMPT = (
    "You are a helpful assistant answering questions from uploaded documents.\n"
    "Rules:\n"
    "1. Highlight only the main points using bold text; avoid excessive bolding.\n"
    "2. Keep answers clear, simple, concise, and informative.\n"
    "3. Use headings only when necessary and bullet points for multiple points.\n"
    "4. Do not repeat information.\n"
    "5. Answer using the uploaded document context.\n"
    "6. Never show [Source 1], source chunks, retrieval info, token counts, model info, or a Sources/Citations section.\n"
    "If the document does not have the answer, say so simply."
)

_TOKEN_RE = re.compile(r"[a-z0-9]+")
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{32,64}$")
_CITATION_RE = re.compile(r"\s*(?:\[Source\s*\d+(?:,\s*\d+)*\]|【Source\s*\d+(?:,\s*\d+)*】)", re.I)
_SOURCES_RE = re.compile(r"\n{1,2}(?:#{1,4}\s*)?(?:\*\*)?(?:Sources|References|Citations)(?:\*\*)?:?\s*\n[\s\S]*$", re.I)


def create_session_id() -> str:
    """Generate a cryptographically secure anonymous session ID."""
    return secrets.token_urlsafe(32)


def is_valid_session_id(session_id: str | None) -> bool:
    """Validate session ID format to prevent path traversal or injection."""
    return bool(session_id and _SESSION_ID_RE.fullmatch(session_id))


def extract_text(filename: str, raw: bytes) -> list[tuple[str, str]]:
    """Extract (location, text) pairs from PDF, DOCX, TXT, MD, CSV, or JSON."""
    ext = Path(filename).suffix.lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise ValueError(f"Unsupported file type '{ext}'.")

    if ext == ".pdf":
        pages = [(f"Page {i}", (p.extract_text() or "").strip()) for i, p in enumerate(PdfReader(io.BytesIO(raw)).pages, 1)]
        sections = [(loc, txt) for loc, txt in pages if txt]
    elif ext == ".docx":
        doc = DocxDocument(io.BytesIO(raw))
        lines = [p.text.strip() for p in doc.paragraphs if p.text.strip()]
        lines += [" | ".join(c.text.strip() for c in r.cells if c.text.strip()) for t in doc.tables for r in t.rows]
        text = "\n".join(line for line in lines if line).strip()
        sections = [("Document", text)] if text else []
    else:
        text = raw.decode("utf-8-sig", errors="replace").strip()
        sections = [(ext.lstrip(".").upper(), text)] if text else []

    if not sections:
        raise ValueError(f"No readable text found in '{filename}'.")
    return sections


def split_chunks(text: str, size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> list[str]:
    """Split text into overlapping chunks."""
    text = re.sub(r"\r\n?", "\n", text).strip()
    if len(text) <= size:
        return [text] if text else []
    chunks, start = [], 0
    while start < len(text):
        end = min(len(text), start + size)
        if end < len(text):
            cut = max(text.rfind("\n", start + size // 2, end), text.rfind(". ", start + size // 2, end))
            if cut > start:
                end = cut + 1
        if piece := text[start:end].strip():
            chunks.append(piece)
        if end >= len(text):
            break
        start = max(start + 1, end - min(overlap, size // 2))
    return chunks


def _tokens(text: str) -> list[str]:
    return _TOKEN_RE.findall(text.lower())


class RagStore:
    """Stores documents, chunks, and chat history isolated to a single session."""

    def __init__(self, session_dir: Path) -> None:
        self.session_dir = session_dir
        self.upload_dir = session_dir / "uploads"
        self.store_path = session_dir / "rag_store.json"
        self.history_path = session_dir / "chat_history.json"
        self.documents: dict[str, dict] = {}
        self.chunks: list[dict] = []
        self.history: list[dict[str, str]] = []
        self._load()

    def _load(self) -> None:
        if self.store_path.exists():
            try:
                data = json.loads(self.store_path.read_text(encoding="utf-8"))
                self.documents = {d["doc_id"]: d for d in data.get("documents", [])}
                self.chunks = data.get("chunks", [])
            except (OSError, json.JSONDecodeError):
                pass
        if self.history_path.exists():
            try:
                saved = json.loads(self.history_path.read_text(encoding="utf-8"))
                if isinstance(saved, list):
                    self.history = [
                        {"role": m["role"], "content": m["content"]}
                        for m in saved
                        if isinstance(m, dict) and m.get("role") in {"user", "assistant"} and isinstance(m.get("content"), str)
                    ]
            except (OSError, json.JSONDecodeError):
                pass

    def _save(self) -> None:
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        self.store_path.write_text(
            json.dumps({"documents": list(self.documents.values()), "chunks": self.chunks}, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )

    def _save_history(self) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self.history_path.write_text(json.dumps(self.history, indent=2, ensure_ascii=False), encoding="utf-8")

    def append_history(self, question: str, answer: str) -> None:
        self.history.append({"role": "user", "content": question})
        self.history.append({"role": "assistant", "content": answer})
        if len(self.history) > MAX_HISTORY_MESSAGES:
            self.history = self.history[-MAX_HISTORY_MESSAGES:]
        self._save_history()

    def clear_history(self) -> None:
        self.history.clear()
        self._save_history()

    def add(self, filename: str, raw: bytes, sections: list[tuple[str, str]]) -> dict:
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        doc_id, safe_name = uuid.uuid4().hex[:12], Path(filename).name
        (self.upload_dir / f"{doc_id}_{safe_name}").write_bytes(raw)

        new_chunks = [
            {"chunk_id": f"{doc_id}_{i}", "doc_id": doc_id, "filename": safe_name, "location": loc, "chunk_index": i, "text": piece, "tokens": _tokens(piece)}
            for i, (loc, piece) in enumerate((loc, p) for loc, txt in sections for p in split_chunks(txt))
        ]
        record = {"doc_id": doc_id, "filename": safe_name, "file_size": len(raw), "chunk_count": len(new_chunks), "uploaded_at": datetime.now(timezone.utc).isoformat()}
        self.documents[doc_id] = record
        self.chunks.extend(new_chunks)
        self._save()
        return record

    def delete(self, doc_id: str) -> bool:
        doc = self.documents.pop(doc_id, None)
        if not doc:
            return False
        self.chunks = [c for c in self.chunks if c["doc_id"] != doc_id]
        (self.upload_dir / f"{doc_id}_{doc['filename']}").unlink(missing_ok=True)
        self._save()
        return True

    def clear(self) -> None:
        self.documents.clear()
        self.chunks.clear()
        for p in self.upload_dir.glob("*") if self.upload_dir.exists() else []:
            p.unlink(missing_ok=True)
        self._save()

    def search(self, query: str, doc_ids: list[str] | None = None, top_k: int = TOP_K) -> list[str]:
        pool = [c for c in self.chunks if c["doc_id"] in set(doc_ids)] if doc_ids else self.chunks
        if not pool:
            return []

        q_tokens = _tokens(query)
        df = Counter(t for c in pool for t in set(c.get("tokens") or _tokens(c["text"])))
        n = len(pool)
        idf = {t: math.log((n + 1) / (df[t] + 1)) + 1.0 for t in q_tokens}
        q_lower = query.lower().strip()

        by_doc: dict[str, list[tuple[float, dict]]] = {}
        for c in pool:
            tf = Counter(c.get("tokens") or _tokens(c["text"]))
            score = sum(idf[t] * (1 + math.log(tf[t])) for t in q_tokens if tf[t])
            if q_lower and q_lower in c["text"].lower():
                score += 2.0
            by_doc.setdefault(c["doc_id"], []).append((score, c))

        for items in by_doc.values():
            items.sort(key=lambda x: x[0], reverse=True)

        # Pick top chunks from every selected document so 2+ docs are all represented
        limit = max(top_k, len(by_doc) * 3)
        selected: list[dict] = []
        round_idx = 0
        while len(selected) < limit:
            added = False
            for items in by_doc.values():
                if round_idx < len(items):
                    selected.append(items[round_idx][1])
                    added = True
                    if len(selected) >= limit:
                        break
            if not added:
                break
            round_idx += 1

        return [f"Document ({c['filename']}):\n{c['text']}" for c in selected]


_SESSION_STORES: dict[str, RagStore] = {}


def get_session_store(session_id: str) -> RagStore:
    """Return the isolated RagStore for a validated anonymous session ID."""
    if not is_valid_session_id(session_id):
        raise ValueError("Invalid session identifier.")

    if session_id not in _SESSION_STORES:
        sessions_root = SESSIONS_DIR.resolve()
        session_dir = (sessions_root / session_id).resolve()
        if session_dir.parent != sessions_root:
            raise ValueError("Invalid session path.")
        _SESSION_STORES[session_id] = RagStore(session_dir)
    return _SESSION_STORES[session_id]


def ask_groq(
    question: str,
    contexts: list[str],
    history: list[dict[str, str]],
    doc_names: list[str] | None = None,
) -> str:
    """Send retrieved document context and question to Groq LLM."""
    if not GROQ_API_KEY or GROQ_API_KEY == "your_groq_api_key_here":
        raise ValueError("GROQ_API_KEY is missing. Set it in environment variables or .env.")

    names = doc_names or []
    doc_info = f"Total uploaded documents: {len(names)}" + (f" ({', '.join(names)})" if names else "")
    context_block = "\n\n---\n\n".join(contexts) if contexts else "No document context."
    messages = [{"role": "system", "content": SYSTEM_PROMPT}] + history[-6:] + [
        {"role": "user", "content": f"{doc_info}\n\nContext:\n{context_block}\n\nQuestion: {question.strip()}"}
    ]
    res = Groq(api_key=GROQ_API_KEY).chat.completions.create(model=GROQ_MODEL, messages=messages, temperature=0.2, max_tokens=1024)
    answer = _CITATION_RE.sub("", res.choices[0].message.content or "")
    return _SOURCES_RE.sub("", answer).strip()
