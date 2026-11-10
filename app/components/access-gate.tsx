"use client";

import { useState, type SyntheticEvent } from "react";
import { BrandMark } from "./brand-mark";
import { Credit } from "./credit";
import { readError } from "./types";

export function AccessGate({ onEntered, onViewSample }: { onEntered: (ownerId: string) => void; onViewSample: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const response = await fetch("/api/access", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    setBusy(false);
    if (response.ok) onEntered((await response.json()).ownerId);
    else setError(await readError(response, "That didn't work. Try again."));
  }

  return (
    <main className="gate">
      <p className="brand">
        <BrandMark />
        Document Investigator
      </p>
      <h1>
        Ask a technical PDF a question, then <mark>check the passage</mark> it came from.
      </h1>
      <form onSubmit={submit}>
        <label htmlFor="access-code">Access code</label>
        <div className="gate-row">
          <input id="access-code" type="password" autoComplete="off" autoFocus value={code} onChange={(event) => setCode(event.target.value)} />
          <button type="submit" className="button-primary" disabled={busy || !code}>
            Continue
          </button>
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </form>
      <div className="gate-sample">
        <button type="button" className="button-secondary" onClick={onViewSample}>
          View the sample
        </button>
        <p className="hint">No code needed. Real answers saved from the pipeline, so you can see how it works.</p>
      </div>
      <Credit />
    </main>
  );
}
