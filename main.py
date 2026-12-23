"""FastAPI entry point for the Document Assistant RAG chatbot with anonymous sessions."""

from __future__ import annotations

import os
from pathlib import Path

import uvicorn
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from groq import GroqError
from pydantic import BaseModel, Field

from rag import BASE_DIR, ask_groq, create_session_id, extract_text, get_session_store, is_valid_session_id

FRONTEND_DIR = next((p for p in (BASE_DIR / "Frontend", BASE_DIR / "frontend") if p.exists()), BASE_DIR / "Frontend")
SESSION_COOKIE_NAME = "rag_session"
SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 30  # 30 days

app = FastAPI(title="Document Assistant")
if FRONTEND_DIR.exists():
    app.mount("/Frontend", StaticFiles(directory=str(FRONTEND_DIR)), name="Frontend")


@app.middleware("http")
async def session_middleware(request: Request, call_next):
    cookie_sid = request.cookies.get(SESSION_COOKIE_NAME)
    is_new = not is_valid_session_id(cookie_sid)
    request.state.session_id = create_session_id() if is_new else cookie_sid
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store, private"
    if is_new:
        is_https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto", "").lower() == "https"
        response.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=request.state.session_id,
            max_age=SESSION_COOKIE_MAX_AGE,
            httponly=True,
            samesite="lax",
            secure=is_https,
            path="/",
        )
    return response


def _session_store(request: Request):
    return get_session_store(request.state.session_id)


class ChatRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=4000)
    doc_ids: list[str] | None = None


@app.get("/")
def home() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/documents")
def list_documents(request: Request) -> dict[str, object]:
    store = _session_store(request)
    docs = sorted(store.documents.values(), key=lambda d: d["uploaded_at"], reverse=True)
    return {"documents": docs, "total_documents": len(docs), "total_chunks": len(store.chunks)}


@app.post("/api/documents/upload")
async def upload_documents(request: Request, files: list[UploadFile] = File(...)) -> dict[str, object]:
    store = _session_store(request)
    uploaded, errors = [], []
    for file in files:
        name, raw = Path(file.filename or "untitled").name, await file.read()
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
def delete_document(request: Request, doc_id: str) -> dict[str, str]:
    if not _session_store(request).delete(doc_id):
        raise HTTPException(status_code=404, detail="Document not found.")
    return {"deleted": doc_id}


@app.delete("/api/documents")
def clear_documents(request: Request) -> dict[str, bool]:
    _session_store(request).clear()
    return {"cleared": True}


@app.get("/api/chat/history")
def get_chat_history(request: Request) -> dict[str, list[dict[str, str]]]:
    return {"messages": _session_store(request).history}


@app.delete("/api/chat/history")
def clear_chat_history(request: Request) -> dict[str, bool]:
    _session_store(request).clear_history()
    return {"cleared": True}


@app.post("/api/chat")
def chat(request: Request, payload: ChatRequest) -> dict[str, str]:
    store = _session_store(request)
    if not store.chunks:
        raise HTTPException(status_code=400, detail="Please upload at least one document first.")
    valid_ids = [doc_id for doc_id in (payload.doc_ids or []) if doc_id in store.documents]
    if payload.doc_ids and not valid_ids:
        raise HTTPException(status_code=404, detail="Document not found.")
    search_ids = valid_ids or None
    active_ids = set(search_ids or ())
    doc_names = [d["filename"] for doc_id, d in store.documents.items() if not active_ids or doc_id in active_ids]
    try:
        answer = ask_groq(payload.question, store.search(payload.question, doc_ids=search_ids), store.history, doc_names)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GroqError as exc:
        raise HTTPException(status_code=502, detail=f"Groq API error: {exc}") from exc
    store.append_history(payload.question, answer)
    return {"answer": answer}


if __name__ == "__main__":
    uvicorn.run("main:app", host="0.0.0.0", port=int(os.getenv("PORT") or "8000"))
