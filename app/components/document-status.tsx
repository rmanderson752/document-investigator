"use client";

import { useState } from "react";
import type { DocumentView, RunView } from "./types";

const STEPS: { stage: RunView["stage"]; label: string }[] = [
  { stage: "extracting", label: "Read the PDF" },
  { stage: "chunking", label: "Split into sections" },
  { stage: "embedding", label: "Index for search" },
];

const INDETERMINATE_PERCENT = 35;

export function DocumentStatus({ document, onResume }: { document: DocumentView; onResume: (id: string) => Promise<void> }) {
  const [resuming, setResuming] = useState(false);
  const run = document.latestRun;
  const stopped = document.state === "failed" || document.state === "stalled";
  const current = STEPS.findIndex((s) => s.stage === run?.stage);
  const total = run?.chunksTotal ?? 0;
  const done = run?.chunksEmbedded ?? 0;

  return (
    <section className="status" aria-live="polite">
      <h3>{stopped ? stoppedHeading(run) : "Getting this document ready"}</h3>

      <ol className="track">
        {STEPS.map((step, index) => {
          const phase = index < current ? "is-done" : index === current ? (stopped ? "is-stopped" : "is-current") : "";
          const showCount = index === current && step.stage === "embedding" && total > 0;
          const percent = index !== current ? undefined : showCount ? Math.max(4, (done / total) * 100) : INDETERMINATE_PERCENT;
          return (
            <li key={step.stage} className={phase}>
              <span className="track-bar">
                <span className="track-fill" style={percent === undefined ? undefined : { width: `${percent}%` }} />
              </span>
              {step.label}
              {showCount && (
                <span className="track-detail">
                  {done.toLocaleString()} of {total.toLocaleString()} sections
                </span>
              )}
            </li>
          );
        })}
      </ol>

      {stopped && run && (
        <div className="status-panel">
          {run.errorMessage && <p className="status-error">{run.errorMessage}</p>}
          <p className="hint">
            Run {run.id.slice(0, 8)}, attempt {run.attempt}. Your PDF and progress are saved.
          </p>
          <button
            type="button"
            className="button-primary"
            disabled={resuming}
            onClick={async () => {
              setResuming(true);
              await onResume(document.id);
              setResuming(false);
            }}
          >
            {resuming ? "Resuming" : "Resume"}
          </button>
        </div>
      )}
    </section>
  );
}

function stoppedHeading(run: RunView | null): string {
  if (run?.errorCode === "time_limit") return "Paused at the time limit";
  if (run?.errorCode === "budget_exceeded") return "Paused at the spending limit";
  if (run?.errorCode === "stalled") return "Processing stopped responding";
  const step = STEPS.find((s) => s.stage === run?.stage);
  return step ? `Stopped at: ${step.label.toLowerCase()}` : "Processing stopped";
}
