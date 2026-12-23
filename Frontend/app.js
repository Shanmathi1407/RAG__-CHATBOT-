const state = { documents: [], selectedDocIds: new Set(), busy: false };

const els = Object.fromEntries(
  [
    "dropzone", "fileInput", "uploadStatus", "documentList", "docStats",
    "clearDocsBtn", "chatMessages", "chatForm", "questionInput", "sendBtn", "clearChatBtn",
  ].map((id) => [id, document.getElementById(id)])
);

const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => HTML_ESC[c]);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function showBanner(target, message, isError = false) {
  target.textContent = message;
  target.classList.remove("hidden", "ok", "err");
  target.classList.add(isError ? "err" : "ok");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fetchDocuments() {
  const data = await (await fetch("/api/documents")).json();
  state.documents = data.documents || [];
  const existingIds = new Set(state.documents.map((d) => d.doc_id));
  for (const id of state.selectedDocIds) {
    if (!existingIds.has(id)) state.selectedDocIds.delete(id);
  }
  if (!state.selectedDocIds.size) state.documents.forEach((d) => state.selectedDocIds.add(d.doc_id));
  els.docStats.textContent = `${data.total_documents} docs · ${data.total_chunks} chunks`;
  els.clearDocsBtn.classList.toggle("hidden", !state.documents.length);
  renderDocuments();
}

function renderDocuments() {
  els.documentList.innerHTML = "";
  if (!state.documents.length) {
    els.documentList.appendChild(el("li", "empty-docs", "No documents uploaded yet."));
    return;
  }
  for (const doc of state.documents) {
    const li = el("li", "document-item");
    const label = el("label", "doc-check-label");
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.checked = state.selectedDocIds.has(doc.doc_id);
    checkbox.addEventListener("change", () =>
      checkbox.checked ? state.selectedDocIds.add(doc.doc_id) : state.selectedDocIds.delete(doc.doc_id)
    );
    const meta = el("div", "doc-meta");
    const name = el("div", "doc-name", doc.filename);
    name.title = doc.filename;
    meta.append(name, el("div", "doc-sub", `${formatBytes(doc.file_size)} · ${doc.chunk_count} chunks`));
    label.append(checkbox, meta);

    const delBtn = el("button", "delete-doc-btn", "✕");
    delBtn.type = "button";
    delBtn.title = "Delete document";
    delBtn.addEventListener("click", () => deleteDocument(doc.doc_id));

    li.append(label, delBtn);
    els.documentList.appendChild(li);
  }
}

async function uploadFiles(fileList) {
  if (!fileList || !fileList.length) return;
  const formData = new FormData();
  for (const file of fileList) formData.append("files", file);
  showBanner(els.uploadStatus, `Uploading ${fileList.length} file(s)...`);

  try {
    const res = await fetch("/api/documents/upload", { method: "POST", body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Upload failed");
    data.uploaded.forEach((doc) => state.selectedDocIds.add(doc.doc_id));
    const errSummary = data.errors?.length ? ` (${data.errors.length} skipped: ${data.errors[0].error})` : "";
    showBanner(els.uploadStatus, `Uploaded ${data.uploaded.length} document(s) successfully.${errSummary}`);
    await fetchDocuments();
  } catch (err) {
    showBanner(els.uploadStatus, err.message, true);
  } finally {
    els.fileInput.value = "";
  }
}

async function deleteDocument(docId) {
  if ((await fetch(`/api/documents/${docId}`, { method: "DELETE" })).ok) {
    state.selectedDocIds.delete(docId);
    await fetchDocuments();
  }
}

async function clearAllDocuments() {
  if ((await fetch("/api/documents", { method: "DELETE" })).ok) {
    state.selectedDocIds.clear();
    showBanner(els.uploadStatus, "Cleared all documents.");
    await fetchDocuments();
  }
}

function formatInlineMarkdown(escapedText) {
  const codeSpans = [];
  const text = escapedText
    .replace(/`([^`]+)`/g, (_, code) => {
      codeSpans.push(`<code class="inline-code">${code}</code>`);
      return `@@CODESPAN_${codeSpans.length - 1}@@`;
    })
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return text.replace(/@@CODESPAN_(\d+)@@/g, (_, idx) => codeSpans[Number(idx)]);
}

const inline = (s) => formatInlineMarkdown(escapeHtml(s));
const isTableStart = (lines, i) =>
  i + 1 < lines.length && lines[i].trim().startsWith("|") && /^\|?[\s:-]+\|/.test(lines[i + 1].trim());

function collectList(lines, idx, pattern, tag) {
  const items = [];
  while (idx < lines.length && pattern.test(lines[idx].trim())) {
    items.push(`<li>${inline(lines[idx++].trim().replace(pattern, ""))}</li>`);
  }
  return { html: `<${tag}>${items.join("")}</${tag}>`, nextIdx: idx };
}

function renderFormattedMarkdown(markdown) {
  const codeBlocks = [];
  const lines = (markdown || "")
    .replace(/\r\n?/g, "\n")
    .replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const langLabel = lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : "";
      codeBlocks.push(`<pre class="code-block">${langLabel}<code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
      return `\n@@CODEBLOCK_${codeBlocks.length - 1}@@\n`;
    })
    .split("\n");

  const html = [];
  for (let i = 0; i < lines.length; ) {
    const trimmed = lines[i].trim();
    if (!trimmed) { i++; continue; }

    const codeMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (codeMatch) { html.push(codeBlocks[Number(codeMatch[1])]); i++; continue; }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length + 1, 5);
      html.push(`<h${level}>${inline(headingMatch[2])}</h${level}>`);
      i++; continue;
    }

    if (/^---+$/.test(trimmed)) { html.push("<hr />"); i++; continue; }

    if (isTableStart(lines, i)) {
      const parseRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      const headers = parseRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) rows.push(parseRow(lines[i++]));
      const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody>`;
      html.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(inline(lines[i++].trim().replace(/^>\s?/, "")));
      }
      html.push(`<blockquote>${quoteLines.join("<br />")}</blockquote>`);
      continue;
    }

    const listMatch = /^[-*•]\s+/.test(trimmed)
      ? collectList(lines, i, /^[-*•]\s+/, "ul")
      : /^\d+\.\s+/.test(trimmed)
        ? collectList(lines, i, /^\d+\.\s+/, "ol")
        : null;
    if (listMatch) { html.push(listMatch.html); i = listMatch.nextIdx; continue; }

    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !isTableStart(lines, i) &&
      !/^(#{1,4}\s+|[-*•]\s+|\d+\.\s+|>\s?|@@CODEBLOCK_\d+@@|---+$)/.test(lines[i].trim())
    ) {
      paraLines.push(inline(lines[i++].trim()));
    }
    if (paraLines.length) html.push(`<p>${paraLines.join("<br />")}</p>`);
  }
  return html.join("");
}

function appendMessage(role, content, extra = {}) {
  els.chatMessages.querySelector(".welcome-card")?.remove();
  const bubble = el("div", `msg msg-${role}${extra.isError ? " msg-error" : ""}`);
  if (role === "assistant" && !extra.isError) {
    const body = el("div", "msg-formatted");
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
  state.busy = els.sendBtn.disabled = true;
  appendMessage("user", question);
  els.questionInput.value = "";
  const thinkingBubble = appendMessage("assistant", "Thinking...");

  try {
    const selectedIds = Array.from(state.selectedDocIds);
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, doc_ids: selectedIds.length ? selectedIds : null }),
    });
    const data = await res.json();
    thinkingBubble.remove();
    if (!res.ok) throw new Error(data.detail || "Failed to get answer.");
    appendMessage("assistant", data.answer);
  } catch (err) {
    thinkingBubble.remove();
    appendMessage("assistant", `Error: ${err.message}`, { isError: true });
  } finally {
    state.busy = els.sendBtn.disabled = false;
    els.questionInput.focus();
  }
}

els.fileInput.addEventListener("change", (e) => uploadFiles(e.target.files));
els.dropzone.addEventListener("dragover", (e) => { e.preventDefault(); els.dropzone.classList.add("dragover"); });
els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("dragover"));
els.dropzone.addEventListener("drop", (e) => { e.preventDefault(); els.dropzone.classList.remove("dragover"); uploadFiles(e.dataTransfer.files); });
els.clearDocsBtn.addEventListener("click", clearAllDocuments);
els.chatForm.addEventListener("submit", (e) => { e.preventDefault(); sendMessage(els.questionInput.value); });
els.questionInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(els.questionInput.value); }
});
els.clearChatBtn.addEventListener("click", async () => {
  await fetch("/api/chat/history", { method: "DELETE" });
  els.chatMessages.innerHTML = "";
  appendMessage("assistant", "Started a fresh conversation. Ask anything about your uploaded documents!");
});

async function init() {
  await fetchDocuments();
  const res = await fetch("/api/chat/history");
  if (!res.ok) return;
  for (const msg of (await res.json()).messages || []) appendMessage(msg.role, msg.content);
}

init();
