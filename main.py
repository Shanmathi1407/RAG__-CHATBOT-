"""FastAPI entry point for the Document Assistant RAG chatbot."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Literal

import uvicorn
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from groq import GroqError
from pydantic import BaseModel, Field

from rag import BASE_DIR, RagStore, ask_groq, extract_text

FRONTEND_DIR = next(
    (p for p in (BASE_DIR / "Frontend", BASE_DIR / "frontend") if p.exists()),
    BASE_DIR / "Frontend",
)

app = FastAPI(title="Document Assistant")
store = RagStore()
if FRONTEND_DIR.exists():
    app.mount("/Frontend", StaticFiles(directory=str(FRONTEND_DIR)), name="Frontend")


class HistoryMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class ChatRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=4000)
    history: list[HistoryMessage] = Field(default_factory=list)
    doc_ids: list[str] | None = None


@app.get("/")
def home() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/documents")
def list_documents() -> dict[str, object]:
    docs = sorted(store.documents.values(), key=lambda d: d["uploaded_at"], reverse=True)
    return {"documents": docs, "total_documents": len(docs), "total_chunks": len(store.chunks)}


@app.post("/api/documents/upload")
async def upload_documents(files: list[UploadFile] = File(...)) -> dict[str, object]:
    uploaded, errors = [], []
    for file in files:
        name = Path(file.filename or "untitled").name
        raw = await file.read()
        try:
            if not raw:
                raise ValueError("File is empty.")
            uploaded.append(store.add(name, raw, extract_text(name, raw)))
        except Exception as exc:
            errors.append({"filename": name, "error": str(exc)})

    if not uploaded and errors:
        raise HTTPException(status_code=400, detail=errors[0]["error"])
    return {"uploaded": uploaded, "errors": errors, "total_documents": len(store.documents), "total_chunks": len(store.chunks)}


@app.delete("/api/documents/{doc_id}")
def delete_document(doc_id: str) -> dict[str, str]:
    if not store.delete(doc_id):
        raise HTTPException(status_code=404, detail="Document not found.")
    return {"deleted": doc_id}


@app.delete("/api/documents")
def clear_documents() -> dict[str, bool]:
    store.clear()
    return {"cleared": True}


@app.post("/api/chat")
def chat(payload: ChatRequest) -> dict[str, str]:
    if not store.chunks:
        raise HTTPException(status_code=400, detail="Please upload at least one document first.")
    contexts = store.search(payload.question, doc_ids=payload.doc_ids)
    history = [{"role": m.role, "content": m.content} for m in payload.history]
    active_ids = set(payload.doc_ids) if payload.doc_ids else None
    doc_names = [d["filename"] for doc_id, d in store.documents.items() if not active_ids or doc_id in active_ids]
    try:
        return {"answer": ask_groq(payload.question, contexts, history, doc_names)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GroqError as exc:
        raise HTTPException(status_code=502, detail=f"Groq API error: {exc}") from exc


if __name__ == "__main__":
    uvicorn.run("main:app", host="0.0.0.0", port=int(os.getenv("PORT") or "8000"))
