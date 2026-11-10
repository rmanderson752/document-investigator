"use client";

import { useState, type SyntheticEvent } from "react";
import { AskPanel } from "./ask-panel";
import { readError, type ComparisonRelationship, type ComparisonView, type DocumentView, type SampleExample } from "./types";

type Mode = "both" | "changes";

const SIDE_LABELS: Record<ComparisonRelationship, [string, string]> = {
  versions: ["Older version", "Newer version"],
  separate: ["First document", "Second document"],
};

export function CompareForm({ documents, onCreated }: { documents: DocumentView[]; onCreated: (comparison: ComparisonView) => Promise<void> }) {
  const ready = documents.filter((d) => d.state === "ready");
  const [relationship, setRelationship] = useState<ComparisonRelationship>("versions");
  const [chosenBase, setChosenBase] = useState<string | null>(null);
  const [chosenTarget, setChosenTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const available = (id: string | null) => (ready.some((d) => d.id === id) ? id : null);
  // The list is newest first, so the earlier upload is the likelier older version.
  const baseId = available(chosenBase) ?? ready[1]?.id ?? ready[0]?.id ?? "";
  const targetId = available(chosenTarget) ?? ready.find((d) => d.id !== baseId)?.id ?? "";
  const [baseLabel, targetLabel] = SIDE_LABELS[relationship];
  const sameDocument = baseId === targetId;

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    if (busy || sameDocument) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/comparisons", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseDocumentId: baseId, targetDocumentId: targetId, relationship }),
      });
      if (!response.ok) {
        setError(await readError(response, "The comparison couldn't be created. Try again."));
        return;
      }
      await onCreated(await response.json());
    } catch {
      setError("The comparison couldn't be created. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const options = ready.map((document) => (
    <option key={document.id} value={document.id}>
      {document.title}
    </option>
  ));

  return (
    <section>
      <header className="workspace-header">
        <div>
          <h2>Compare two documents</h2>
          <p className="hint">Ask about both of them together, or see which sections changed.</p>
        </div>
      </header>
      <form className="compare-form" onSubmit={submit}>
        <fieldset>
          <legend>How are they related?</legend>
          <label className="choice">
            <input type="radio" name="relationship" checked={relationship === "versions"} onChange={() => setRelationship("versions")} />
            <span>
              Two versions of one document
              <span className="hint">Answers use older and newer.</span>
            </span>
          </label>
          <label className="choice">
            <input type="radio" name="relationship" checked={relationship === "separate"} onChange={() => setRelationship("separate")} />
            <span>
              Two separate documents
              <span className="hint">Answers can point out where they disagree.</span>
            </span>
          </label>
        </fieldset>
        <label className="field">
          {baseLabel}
          <select value={baseId} onChange={(event) => setChosenBase(event.target.value)}>
            {options}
          </select>
        </label>
        <label className="field">
          {targetLabel}
          <select value={targetId} onChange={(event) => setChosenTarget(event.target.value)}>
            {options}
          </select>
        </label>
        {sameDocument && <p className="hint">Choose two different documents.</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="button-primary" disabled={busy || sameDocument || ready.length < 2}>
          {busy ? "Linking" : "Compare"}
        </button>
      </form>
    </section>
  );
}

export function ComparisonPanel({
  comparison,
  onDelete,
  onRetry,
  examples,
}: {
  comparison: ComparisonView;
  onDelete: (comparison: ComparisonView) => Promise<void>;
  onRetry: (comparison: ComparisonView) => Promise<void>;
  examples?: SampleExample[];
}) {
  const examplesFor = (mode: Mode) => examples?.filter((example) => example.mode === mode);
  const [mode, setMode] = useState<Mode>("both");
  const [retrying, setRetrying] = useState(false);
  const [baseLabel, targetLabel] = SIDE_LABELS[comparison.relationship];
  const documents = [comparison.base, comparison.target];

  return (
    <>
      <header className="workspace-header">
        <div>
          <h2>{comparisonTitle(comparison)}</h2>
          <p className="hint">
            {baseLabel}: {comparison.base.title}. {targetLabel}: {comparison.target.title}.
          </p>
        </div>
        {!examples && (
          <button type="button" className="button-ghost" onClick={() => void onDelete(comparison)}>
            Remove
          </button>
        )}
      </header>

      <div className="segmented" role="group" aria-label="How to compare">
        <button type="button" aria-pressed={mode === "both"} onClick={() => setMode("both")}>
          Ask about both
        </button>
        <button type="button" aria-pressed={mode === "changes"} onClick={() => setMode("changes")}>
          What changed?
        </button>
      </div>

      {mode === "both" ? (
        <AskPanel key={`${comparison.id}:both`} endpoint={`/api/comparisons/${comparison.id}/ask`} documents={documents} examples={examplesFor("both")} body={{ mode: "both" }} placeholder="Ask how these documents handle a topic" searching="Searching both documents" />
      ) : comparison.status === "ready" ? (
        <>
          <p className="hint compare-summary">{changeSummary(comparison)}</p>
          <AskPanel
            key={`${comparison.id}:changes`}
            endpoint={`/api/comparisons/${comparison.id}/ask`} documents={documents}
            examples={examplesFor("changes")}
            body={{ mode: "changes" }}
            placeholder="Ask about a change, or send to summarize them all"
            searching="Reading the changed sections"
            emptyQuestion="What changed between these documents?"
          />
        </>
      ) : comparison.status === "aligning" ? (
        <p className="searching">Matching sections between the documents</p>
      ) : (
        <div className="status-panel">
          <p className="status-error">{comparison.errorMessage ?? "These documents could not be compared."}</p>
          <button
            type="button"
            className="button-primary"
            disabled={retrying}
            onClick={async () => {
              setRetrying(true);
              await onRetry(comparison);
              setRetrying(false);
            }}
          >
            {retrying ? "Retrying" : "Try again"}
          </button>
        </div>
      )}
    </>
  );
}

export function comparisonTitle(comparison: ComparisonView): string {
  return `${comparison.base.title} and ${comparison.target.title}`;
}

function changeSummary(comparison: ComparisonView): string {
  const changed = comparison.sectionsChanged ?? 0;
  const total = comparison.sectionsTotal ?? 0;
  if (changed === 0) return "Every section matches once spacing is ignored.";
  return `${changed.toLocaleString()} of ${total.toLocaleString()} sections differ.`;
}
