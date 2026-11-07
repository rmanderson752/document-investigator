"use client";

import { upload } from "@vercel/blob/client";
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { AccessGate } from "./access-gate";
import { AskPanel } from "./ask-panel";
import { DocumentStatus } from "./document-status";
import { ACTIVE_STATES, readError, type DocumentView } from "./types";

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const POLL_MS = 2000;
const MULTIPART_ABOVE_BYTES = 10 * 1024 * 1024;

export function Investigator() {
  const [ownerId, setOwnerId] = useState<string | null | undefined>(undefined);
  const [documents, setDocuments] = useState<DocumentView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch("/api/access")
      .then((r) => r.json())
      .then((body) => setOwnerId(body.ownerId))
      .catch(() => setOwnerId(null));
  }, []);

  const refresh = useCallback(async () => {
    const response = await fetch("/api/documents");
    if (response.status === 401) {
      setOwnerId(null);
      return;
    }
    if (!response.ok) return;
    const body = await response.json();
    setDocuments(body.documents);
  }, []);

  useEffect(() => {
    if (ownerId) void refresh();
  }, [ownerId, refresh]);

  const hasActive = documents.some((d) => ACTIVE_STATES.includes(d.state));
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [hasActive, refresh]);

  const selected = documents.find((d) => d.id === selectedId) ?? documents[0] ?? null;

  async function handleFile(file: File) {
    setError(null);
    if (file.type !== "application/pdf") {
      setError("Choose a PDF file.");
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      setError("PDFs can be up to 50 MB. Choose a smaller file.");
      return;
    }
    const id = crypto.randomUUID();
    const pathname = `${ownerId}/${id}.pdf`;
    try {
      setUploadPercent(0);
      await upload(pathname, file, {
        access: "private",
        handleUploadUrl: "/api/blob/upload",
        contentType: "application/pdf",
        multipart: file.size > MULTIPART_ABOVE_BYTES,
        onUploadProgress: ({ percentage }) => setUploadPercent(Math.round(percentage)),
      });
      const response = await fetch("/api/documents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, pathname, title: file.name }),
      });
      if (!response.ok) {
        setError(await readError(response, "The upload couldn't be saved. Try again."));
        return;
      }
      setSelectedId(id);
      await refresh();
    } catch (cause) {
      setError((cause as Error).message || "The upload failed. Try again.");
    } finally {
      setUploadPercent(null);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file && uploadPercent === null) void handleFile(file);
  }

  async function handleResume(id: string) {
    setError(null);
    const response = await fetch(`/api/documents/${id}/resume`, { method: "POST" });
    if (!response.ok) setError(await readError(response, "Resume didn't start. Try again."));
    await refresh();
  }

  async function handleDelete(document: DocumentView) {
    if (!window.confirm(`Delete "${document.title}"? This removes the PDF and everything made from it.`)) return;
    setError(null);
    const response = await fetch(`/api/documents/${document.id}`, { method: "DELETE" });
    if (!response.ok) setError(await readError(response, "The document couldn't be deleted. Try again."));
    if (selectedId === document.id) setSelectedId(null);
    await refresh();
  }

  if (ownerId === undefined) return <main className="loading">Loading</main>;
  if (ownerId === null) return <AccessGate onEntered={setOwnerId} />;

  return (
    <div className="shell">
      <aside className="library">
        <h1 className="brand">Document Investigator</h1>

        <label
          className={`dropzone${dragging ? " is-dragging" : ""}${uploadPercent !== null ? " is-busy" : ""}`}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          <input
            ref={fileInput}
            type="file"
            accept="application/pdf"
            disabled={uploadPercent !== null}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handleFile(file);
            }}
          />
          <span className="dropzone-title">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 16V4M6.5 9.5 12 4l5.5 5.5M4 20h16" />
            </svg>
            {uploadPercent === null ? "Upload a PDF" : `Uploading ${uploadPercent}%`}
          </span>
          <span className="dropzone-hint">Drop it here, up to 50 MB and 1,000 pages</span>
        </label>

        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <ul className="documents">
          {documents.map((document) => (
            <li key={document.id}>
              <button type="button" className={document.id === selected?.id ? "document is-selected" : "document"} aria-current={document.id === selected?.id} onClick={() => setSelectedId(document.id)}>
                <span className="document-title" title={document.title}>
                  {document.title}
                </span>
                <span className={`dot dot-${document.state}`} aria-hidden="true" />
                <span className="document-state">{stateLabel(document)}</span>
              </button>
            </li>
          ))}
        </ul>

        <p className="library-note">Only this browser can see your documents. This is a demo, so avoid uploading anything confidential.</p>
      </aside>

      <main className="workspace">
        {selected ? (
          <>
            <header className="workspace-header">
              <div>
                <h2>{selected.title}</h2>
                <p className="hint">{documentDetails(selected)}</p>
              </div>
              <button type="button" className="button-ghost" onClick={() => void handleDelete(selected)}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
                </svg>
                Delete
              </button>
            </header>
            {selected.state === "ready" ? <AskPanel key={selected.id} documentId={selected.id} /> : <DocumentStatus document={selected} onResume={handleResume} />}
          </>
        ) : (
          <div className="empty">
            <h2>Upload a technical PDF to start</h2>
            <p>Then ask it a question. Every answer shows the passages it came from, so you can check it yourself.</p>
          </div>
        )}
      </main>
    </div>
  );
}

function documentDetails(document: DocumentView): string {
  const size = `${(document.sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
  return document.pageCount === null ? size : `${document.pageCount.toLocaleString()} pages, ${size}`;
}

function stateLabel(document: DocumentView): string {
  switch (document.state) {
    case "uploaded":
      return "Waiting to start";
    case "extracting":
      return "Reading";
    case "chunking":
      return "Splitting";
    case "embedding":
      return "Indexing";
    case "ready":
      return "Ready";
    case "failed":
      return "Stopped";
    case "stalled":
      return "Stopped responding";
  }
}
