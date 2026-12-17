# Document Assistant (Groq RAG Chatbot)

A small, easy-to-understand RAG chatbot powered by **Groq** with document upload.

## Project Structure
```text
├── Frontend/
│   ├── index.html          # Chat & document upload UI
│   ├── styles.css          # Burgundy & Rose theme
│   └── app.js              # Upload, chat, and Markdown formatting
├── data/                   # Uploaded documents & rag_store.json index
├── main.py                 # FastAPI web server routes (~85 lines)
├── rag.py                  # Document extraction, search, and Groq helper (~165 lines)
├── requirements.txt        # Python dependencies
└── .env                    # GROQ_API_KEY and model settings
```

## Run
```powershell
.\.venv\Scripts\uvicorn.exe main:app --host 127.0.0.1 --port 8000
```
Open **http://127.0.0.1:8000** in your browser.
