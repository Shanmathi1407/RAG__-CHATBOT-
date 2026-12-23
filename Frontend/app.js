const state = {
  documents: [],
  selectedDocIds: new Set(),
  busy: false,
};

const els = {
  dropzone: document.getElementById("dropzone"),
  fileInput: document.getElementById("fileInput"),
  uploadStatus: document.getElementById("uploadStatus"),
  documentList: document.getElementById("documentList"),
  docStats: document.getElementById("docStats"),
  clearDocsBtn: document.getElementById("clearDocsBtn"),
  chatMessages: document.getElementById("chatMessages"),
  chatForm: document.getElementById("chatForm"),
  questionInput: document.getElementById("questionInput"),
  sendBtn: document.getElementById("sendBtn"),
  clearChatBtn: document.getElementById("clearChatBtn"),
};

function showBanner(el, message, isError = false) {
  el.textContent = message;
  el.classList.remove("hidden", "ok", "err");
  el.classList.add(isError ? "err" : "ok");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fetchDocuments() {
  const res = await fetch("/api/documents");
  const data = await res.json();
  state.documents = data.documents || [];

  // Keep selected IDs synced with existing docs
  const existingIds = new Set(state.documents.map((d) => d.doc_id));
  for (const id of Array.from(state.selectedDocIds)) {
    if (!existingIds.has(id)) state.selectedDocIds.delete(id);
  }
  if (state.selectedDocIds.size === 0) {
    state.documents.forEach((d) => state.selectedDocIds.add(d.doc_id));
  }

  els.docStats.textContent = `${data.total_documents} docs · ${data.total_chunks} chunks`;
  els.clearDocsBtn.classList.toggle("hidden", state.documents.length === 0);
  renderDocuments();
}

function renderDocuments() {
  els.documentList.innerHTML = "";
  if (state.documents.length === 0) {
    const li = document.createElement("li");
    li.className = "empty-docs";
    li.textContent = "No documents uploaded yet.";
    els.documentList.appendChild(li);
    return;
  }

  for (const doc of state.documents) {
    const li = document.createElement("li");
    li.className = "document-item";

    const label = document.createElement("label");
    label.className = "doc-check-label";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = state.selectedDocIds.has(doc.doc_id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        state.selectedDocIds.add(doc.doc_id);
      } else {
        state.selectedDocIds.delete(doc.doc_id);
      }
    });

    const meta = document.createElement("div");
    meta.className = "doc-meta";

    const name = document.createElement("div");
    name.className = "doc-name";
    name.textContent = doc.filename;
    name.title = doc.filename;

    const sub = document.createElement("div");
    sub.className = "doc-sub";
    sub.textContent = `${formatBytes(doc.file_size)} · ${doc.chunk_count} chunks`;

    meta.append(name, sub);
    label.append(checkbox, meta);

    const delBtn = document.createElement("button");
    delBtn.className = "delete-doc-btn";
    delBtn.type = "button";
    delBtn.title = "Delete document";
    delBtn.textContent = "✕";
    delBtn.addEventListener("click", () => deleteDocument(doc.doc_id));

    li.append(label, delBtn);
    els.documentList.appendChild(li);
  }
}

async function uploadFiles(fileList) {
  if (!fileList || fileList.length === 0) return;

  const formData = new FormData();
  for (const file of fileList) {
    formData.append("files", file);
  }

  showBanner(els.uploadStatus, `Uploading ${fileList.length} file(s)...`);

  try {
    const res = await fetch("/api/documents/upload", {
      method: "POST",
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || "Upload failed");
    }

    const uploadedCount = data.uploaded.length;
    data.uploaded.forEach((doc) => state.selectedDocIds.add(doc.doc_id));

    const errSummary =
      data.errors && data.errors.length > 0
        ? ` (${data.errors.length} skipped: ${data.errors[0].error})`
        : "";
    showBanner(
      els.uploadStatus,
      `Uploaded ${uploadedCount} document(s) successfully.${errSummary}`
    );
    await fetchDocuments();
  } catch (err) {
    showBanner(els.uploadStatus, err.message, true);
  } finally {
    els.fileInput.value = "";
  }
}

async function deleteDocument(docId) {
  const res = await fetch(`/api/documents/${docId}`, { method: "DELETE" });
  if (res.ok) {
    state.selectedDocIds.delete(docId);
    await fetchDocuments();
  }
}

async function clearAllDocuments() {
  const res = await fetch("/api/documents", { method: "DELETE" });
  if (res.ok) {
    state.selectedDocIds.clear();
    showBanner(els.uploadStatus, "Cleared all documents.");
    await fetchDocuments();
  }
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatInlineMarkdown(escapedText) {
  const codeSpans = [];
  let text = escapedText.replace(/`([^`]+)`/g, (_, code) => {
    const token = `@@CODESPAN_${codeSpans.length}@@`;
    codeSpans.push(`<code class="inline-code">${code}</code>`);
    return token;
  });

  text = text
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");

  return text.replace(/@@CODESPAN_(\d+)@@/g, (_, idx) => codeSpans[Number(idx)]);
}

function isTableStart(lines, idx) {
  return (
    idx + 1 < lines.length &&
    lines[idx].trim().startsWith("|") &&
    /^\|?[\s:-]+\|/.test(lines[idx + 1].trim())
  );
}

function collectList(lines, startIdx, pattern, tag) {
  const items = [];
  let idx = startIdx;
  while (idx < lines.length && pattern.test(lines[idx].trim())) {
    const content = lines[idx].trim().replace(pattern, "");
    items.push(`<li>${formatInlineMarkdown(escapeHtml(content))}</li>`);
    idx++;
  }
  return { html: `<${tag}>${items.join("")}</${tag}>`, nextIdx: idx };
}

function renderFormattedMarkdown(markdown) {
  const normalized = (markdown || "").replace(/\r\n?/g, "\n");
  const codeBlocks = [];

  // Extract fenced code blocks before escaping/parsing blocks
  const withoutCode = normalized.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const token = `@@CODEBLOCK_${codeBlocks.length}@@`;
    const langLabel = lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : "";
    codeBlocks.push(
      `<pre class="code-block">${langLabel}<code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`
    );
    return `\n${token}\n`;
  });

  const lines = withoutCode.split("\n");
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const codeMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (codeMatch) {
      html.push(codeBlocks[Number(codeMatch[1])]);
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length + 1, 5);
      html.push(`<h${level}>${formatInlineMarkdown(escapeHtml(headingMatch[2]))}</h${level}>`);
      i++;
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      html.push("<hr />");
      i++;
      continue;
    }

    // Markdown table
    if (isTableStart(lines, i)) {
      const parseRow = (rowStr) =>
        rowStr
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((cell) => formatInlineMarkdown(escapeHtml(cell.trim())));

      const headers = parseRow(trimmed);
      i += 2; // Skip header + separator row
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
        .join("")}</tbody>`;
      html.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(formatInlineMarkdown(escapeHtml(lines[i].trim().replace(/^>\s?/, ""))));
        i++;
      }
      html.push(`<blockquote>${quoteLines.join("<br />")}</blockquote>`);
      continue;
    }

    // Unordered or ordered list
    const listMatch = /^[-*•]\s+/.test(trimmed)
      ? collectList(lines, i, /^[-*•]\s+/, "ul")
      : /^\d+\.\s+/.test(trimmed)
        ? collectList(lines, i, /^\d+\.\s+/, "ol")
        : null;
    if (listMatch) {
      html.push(listMatch.html);
      i = listMatch.nextIdx;
      continue;
    }

    // Paragraph (collect contiguous non-empty text lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !isTableStart(lines, i) &&
      !/^(#{1,4}\s+|[-*•]\s+|\d+\.\s+|>\s?|@@CODEBLOCK_\d+@@|---+$)/.test(lines[i].trim())
    ) {
      paraLines.push(formatInlineMarkdown(escapeHtml(lines[i].trim())));
      i++;
    }
    if (paraLines.length > 0) {
      html.push(`<p>${paraLines.join("<br />")}</p>`);
    }
  }

  return html.join("");
}

function appendMessage(role, content, extra = {}) {
  const welcome = els.chatMessages.querySelector(".welcome-card");
  if (welcome) welcome.remove();

  const bubble = document.createElement("div");
  bubble.className = `msg msg-${role}${extra.isError ? " msg-error" : ""}`;

  if (role === "assistant" && !extra.isError) {
    const body = document.createElement("div");
    body.className = "msg-formatted";
    body.innerHTML = renderFormattedMarkdown(content);
    bubble.appendChild(body);
  } else {
    bubble.textContent = content;
  }

  els.chatMessages.appendChild(bubble);
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
  return bubble;
}

async function sendMessage(question) {
  if (!question.trim() || state.busy) return;

  state.busy = true;
  els.sendBtn.disabled = true;
  appendMessage("user", question);
  els.questionInput.value = "";

  const thinkingBubble = appendMessage("assistant", "Thinking...");

  try {
    const selectedIds = Array.from(state.selectedDocIds);
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question,
        doc_ids: selectedIds.length > 0 ? selectedIds : null,
      }),
    });
    const data = await res.json();
    thinkingBubble.remove();

    if (!res.ok) {
      throw new Error(data.detail || "Failed to get answer.");
    }

    appendMessage("assistant", data.answer);
  } catch (err) {
    thinkingBubble.remove();
    appendMessage("assistant", `Error: ${err.message}`, { isError: true });
  } finally {
    state.busy = false;
    els.sendBtn.disabled = false;
    els.questionInput.focus();
  }
}

// Event Listeners
els.fileInput.addEventListener("change", (e) => uploadFiles(e.target.files));

els.dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  els.dropzone.classList.add("dragover");
});

els.dropzone.addEventListener("dragleave", () => {
  els.dropzone.classList.remove("dragover");
});

els.dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  els.dropzone.classList.remove("dragover");
  uploadFiles(e.dataTransfer.files);
});

els.clearDocsBtn.addEventListener("click", clearAllDocuments);

els.chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  sendMessage(els.questionInput.value);
});

els.questionInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage(els.questionInput.value);
  }
});

els.clearChatBtn.addEventListener("click", async () => {
  await fetch("/api/chat/history", { method: "DELETE" });
  els.chatMessages.innerHTML = "";
  appendMessage("assistant", "Started a fresh conversation. Ask anything about your uploaded documents!");
});

async function fetchHistory() {
  const res = await fetch("/api/chat/history");
  if (!res.ok) return;
  const data = await res.json();
  for (const msg of data.messages || []) {
    appendMessage(msg.role, msg.content);
  }
}

// Initialize
async function init() {
  await fetchDocuments();
  await fetchHistory();
}

init();
