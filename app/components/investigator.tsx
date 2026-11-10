"use client";

import { upload } from "@vercel/blob/client";
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { AccessGate } from "./access-gate";
import { AskPanel } from "./ask-panel";
import { BrandMark } from "./brand-mark";
import { ComparisonPanel, CompareForm, comparisonTitle } from "./comparison";
import { Credit } from "./credit";
import sampleJson from "./sample-data.json";
import { DocumentStatus } from "./document-status";
import { ACTIVE_STATES, readError, type ComparisonView, type DocumentView, type SampleData } from "./types";

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const POLL_MS = 2000;
const MULTIPART_ABOVE_BYTES = 10 * 1024 * 1024;
const MIN_DOCUMENTS_TO_COMPARE = 2;

type View = { kind: "document"; id: string } | { kind: "comparison"; id: string } | { kind: "compare" } | null;
type UploadProgress = { position: number; total: number; percent: number };

const SAMPLE = sampleJson as unknown as SampleData;

export function Investigator() {
  const [ownerId, setOwnerId] = useState<string | null | undefined>(undefined);
  const [liveDocuments, setDocuments] = useState<DocumentView[]>([]);
  const [liveComparisons, setComparisons] = useState<ComparisonView[]>([]);
  const [viewingSample, setViewingSample] = useState(false);
  const [view, setView] = useState<View>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [dragging, setDragging] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch("/api/access")
      .then((r) => r.json())
      .then((body) => setOwnerId(body.ownerId))
      .catch(() => setOwnerId(null));
  }, []);

  const refresh = useCallback(async () => {
    const [documentsResponse, comparisonsResponse] = await Promise.all([fetch("/api/documents"), fetch("/api/comparisons")]);
    if (documentsResponse.status === 401) {
      setOwnerId(null);
      return;
    }
    if (documentsResponse.ok) setDocuments((await documentsResponse.json()).documents);
    if (comparisonsResponse.ok) setComparisons((await comparisonsResponse.json()).comparisons);
  }, []);

  useEffect(() => {
    if (ownerId) void refresh();
  }, [ownerId, refresh]);

  const isSample = ownerId === null && viewingSample;
  const documents = isSample ? SAMPLE.documents : liveDocuments;
  const comparisons = isSample ? SAMPLE.comparisons : liveComparisons;
  const examplesFor = (subjectId: string) => (isSample ? SAMPLE.examples.filter((example) => example.subjectId === subjectId) : undefined);

  const hasActive = documents.some((d) => ACTIVE_STATES.includes(d.state)) || comparisons.some((c) => c.status === "aligning");
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [hasActive, refresh]);

  const selectedComparison = view?.kind === "comparison" ? (comparisons.find((c) => c.id === view.id) ?? null) : null;
  const selected = view?.kind === "compare" || selectedComparison ? null : (documents.find((d) => view?.kind === "document" && d.id === view.id) ?? documents[0] ?? null);
  const canCompare = documents.filter((d) => d.state === "ready").length >= MIN_DOCUMENTS_TO_COMPARE;

  async function uploadFile(file: File, position: number, total: number): Promise<string> {
    if (file.type !== "application/pdf") throw new Error("Choose a PDF file.");
    if (file.size > MAX_PDF_BYTES) throw new Error("PDFs can be up to 50 MB. Choose a smaller file.");
    const id = crypto.randomUUID();
    const pathname = `${ownerId}/${id}.pdf`;
    setProgress({ position, total, percent: 0 });
    await upload(pathname, file, {
      access: "private",
      handleUploadUrl: "/api/blob/upload",
      contentType: "application/pdf",
      multipart: file.size > MULTIPART_ABOVE_BYTES,
      onUploadProgress: ({ percentage }) => setProgress({ position, total, percent: Math.round(percentage) }),
    });
    const response = await fetch("/api/documents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, pathname, title: file.name }),
    });
    if (!response.ok) throw new Error(await readError(response, "The upload couldn't be saved. Try again."));
    return id;
  }

  async function handleFiles(files: File[]) {
    setErrors([]);
    let firstUploaded: string | null = null;
    for (const [index, file] of files.entries()) {
      try {
        const id = await uploadFile(file, index + 1, files.length);
        firstUploaded ??= id;
        await refresh();
      } catch (cause) {
        const message = (cause as Error).message || "The upload failed. Try again.";
        setErrors((current) => [...current, files.length > 1 ? `${file.name}: ${message}` : message]);
      }
    }
    if (firstUploaded) setView({ kind: "document", id: firstUploaded });
    setProgress(null);
    if (fileInput.current) fileInput.current.value = "";
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0 && progress === null) void handleFiles(files);
  }

  async function handleResume(id: string) {
    setErrors([]);
    const response = await fetch(`/api/documents/${id}/resume`, { method: "POST" });
    if (!response.ok) setErrors([await readError(response, "Resume didn't start. Try again.")]);
    await refresh();
  }

  async function handleDelete(document: DocumentView) {
    const linked = comparisons.filter((c) => c.base.id === document.id || c.target.id === document.id);
    const alsoRemoved = linked.length > 0 ? ` It also removes ${linked.length === 1 ? "this comparison" : "these comparisons"}: ${linked.map(comparisonTitle).join("; ")}.` : "";
    if (!window.confirm(`Delete "${document.title}"? This removes the PDF and everything made from it.${alsoRemoved}`)) return;
    setErrors([]);
    const response = await fetch(`/api/documents/${document.id}`, { method: "DELETE" });
    if (!response.ok) setErrors([await readError(response, "The document couldn't be deleted. Try again.")]);
    if (view?.kind === "document" && view.id === document.id) setView(null);
    await refresh();
  }

  async function handleDeleteComparison(comparison: ComparisonView) {
    if (!window.confirm(`Remove the comparison of ${comparisonTitle(comparison)}? Both documents stay.`)) return;
    setErrors([]);
    const response = await fetch(`/api/comparisons/${comparison.id}`, { method: "DELETE" });
    if (!response.ok) setErrors([await readError(response, "The comparison couldn't be removed. Try again.")]);
    setView(null);
    await refresh();
  }

  async function handleRetryComparison(comparison: ComparisonView) {
    setErrors([]);
    const response = await fetch(`/api/comparisons/${comparison.id}/retry`, { method: "POST" });
    if (!response.ok) setErrors([await readError(response, "The retry didn't start. Try again.")]);
    await refresh();
  }

  async function handleComparisonCreated(comparison: ComparisonView) {
    await refresh();
    setView({ kind: "comparison", id: comparison.id });
  }

  if (ownerId === undefined) return <main className="loading">Loading</main>;
  if (ownerId === null && !viewingSample) return <AccessGate onEntered={setOwnerId} onViewSample={() => setViewingSample(true)} />;

  return (
    <div className="shell">
      <aside className="library">
        <h1 className="brand">
          <BrandMark />
          Document Investigator
        </h1>

        {isSample ? (
          <div className="sample-banner">
            <p className="sample-banner-title">You&apos;re viewing a saved sample</p>
            <p className="hint">
              Real answers from the pipeline, recorded {SAMPLE.recordedAt} with {SAMPLE.model}. Asking and uploading need an access code.
            </p>
            <button type="button" className="button-primary" onClick={() => setViewingSample(false)}>
              Enter access code
            </button>
          </div>
        ) : (
        <label
          className={`dropzone${dragging ? " is-dragging" : ""}${progress !== null ? " is-busy" : ""}`}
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
            multiple
            disabled={progress !== null}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              if (files.length > 0) void handleFiles(files);
            }}
          />
          <span className="dropzone-title">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 16V4M6.5 9.5 12 4l5.5 5.5M4 20h16" />
            </svg>
            {progress === null ? "Upload PDFs" : progress.total > 1 ? `Uploading ${progress.position} of ${progress.total}, ${progress.percent}%` : `Uploading ${progress.percent}%`}
          </span>
          <span className="dropzone-hint">Drop them here, up to 50 MB and 1,000 pages each</span>
        </label>
        )}

        {errors.map((message) => (
          <p key={message} className="error" role="alert">
            {message}
          </p>
        ))}

        {documents.length > 0 && <h2 className="rail-heading">Documents</h2>}
        <ul className="documents">
          {documents.map((document) => (
            <li key={document.id}>
              <button type="button" className={document.id === selected?.id ? "document is-selected" : "document"} aria-current={document.id === selected?.id} onClick={() => setView({ kind: "document", id: document.id })}>
                <span className="document-title" title={document.title}>
                  {document.title}
                </span>
                <span className={`dot dot-${document.state}`} aria-hidden="true" />
                <span className="document-state">{stateLabel(document)}</span>
              </button>
            </li>
          ))}
        </ul>

        {documents.length > 0 && (
          <div className="comparisons">
            <h2 className="rail-heading">Comparisons</h2>
            {comparisons.length > 0 && (
              <ul className="documents">
                {comparisons.map((comparison) => (
                  <li key={comparison.id}>
                    <button
                      type="button"
                      className={comparison.id === selectedComparison?.id ? "document is-selected" : "document"}
                      aria-current={comparison.id === selectedComparison?.id}
                      onClick={() => setView({ kind: "comparison", id: comparison.id })}
                    >
                      <span className="document-title" title={comparisonTitle(comparison)}>
                        {comparisonTitle(comparison)}
                      </span>
                      <span className={`dot dot-${comparison.status}`} aria-hidden="true" />
                      <span className="document-state">{comparisonState(comparison)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {!isSample && (
              <>
                <button type="button" className="button-secondary" disabled={!canCompare} onClick={() => setView({ kind: "compare" })}>
                  Compare two documents
                </button>
                {!canCompare && <p className="hint">Needs two documents that are ready.</p>}
              </>
            )}
          </div>
        )}

        {!isSample && <p className="library-note">Only this browser can see your documents. This is a demo, so avoid uploading anything confidential.</p>}
        <Credit />
      </aside>

      <main className="workspace">
        {view?.kind === "compare" ? (
          <CompareForm documents={documents} onCreated={handleComparisonCreated} />
        ) : selectedComparison ? (
          <ComparisonPanel key={selectedComparison.id} comparison={selectedComparison} onDelete={handleDeleteComparison} onRetry={handleRetryComparison} examples={examplesFor(selectedComparison.id)} />
        ) : selected ? (
          <>
            <header className="workspace-header">
              <div>
                <h2>{selected.title}</h2>
                <p className="hint">{documentDetails(selected)}</p>
              </div>
              {!isSample && (
                <button type="button" className="button-ghost" onClick={() => void handleDelete(selected)}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
                  </svg>
                  Delete
                </button>
              )}
            </header>
            {selected.state === "ready" ? <AskPanel key={selected.id} endpoint={`/api/documents/${selected.id}/ask`} placeholder="Ask about this document" examples={examplesFor(selected.id)} /> : <DocumentStatus document={selected} onResume={handleResume} />}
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

function comparisonState(comparison: ComparisonView): string {
  if (comparison.status === "aligning") return "Matching sections";
  if (comparison.status === "failed") return "Stopped";
  const changed = comparison.sectionsChanged ?? 0;
  return changed === 1 ? "1 section differs" : `${changed.toLocaleString()} sections differ`;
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
