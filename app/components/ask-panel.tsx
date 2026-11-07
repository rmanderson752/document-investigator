"use client";

import { useState, type SyntheticEvent } from "react";
import { readError, type AnswerView, type CitationView } from "./types";

const MAX_QUESTION_CHARS = 2000;
const SECTION_LEVELS_SHOWN = 2;

export function AskPanel({ documentId }: { documentId: string }) {
  const [question, setQuestion] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [streamed, setStreamed] = useState("");
  const [answer, setAnswer] = useState<AnswerView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function ask(event: SyntheticEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true);
    setAsked(text);
    setQuestion("");
    setStreamed("");
    setAnswer(null);
    setError(null);
    try {
      const response = await fetch(`/api/documents/${documentId}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: text }),
      });
      if (!response.ok || !response.body) {
        setError(await readError(response, "The question couldn't be sent. Try again."));
        return;
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.type === "text") setStreamed((current) => current + event.text);
          if (event.type === "done") setAnswer(event.result);
          if (event.type === "error") setError(event.message);
        }
      }
    } catch {
      setError("The connection dropped before the answer finished. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <form className="composer" onSubmit={ask}>
        <label htmlFor="question" className="sr-only">
          Ask about this document
        </label>
        <textarea
          id="question"
          rows={1}
          placeholder="Ask about this document"
          maxLength={MAX_QUESTION_CHARS}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) ask(event);
          }}
        />
        <button type="submit" className="send" aria-label={busy ? "Answering" : "Ask"} disabled={busy || !question.trim()}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 20V4M5.5 10.5 12 4l6.5 6.5" />
          </svg>
        </button>
      </form>

      {asked && (
        <div className="result" aria-live="polite">
          <p className="asked">{asked}</p>
          {answer ? <Answer answer={answer} /> : streamed ? <p className="answer">{streamed}</p> : busy ? <p className="searching">Searching the document</p> : null}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function Answer({ answer }: { answer: AnswerView }) {
  if (answer.declined) {
    return (
      <>
        <p className="answer">{answer.segments.map((s) => s.text).join("")}</p>
        <p className="hint">Nothing in the closest passages answers this, so no sources are shown.</p>
      </>
    );
  }
  return (
    <>
      <p className="answer">
        {answer.segments.map((segment, i) => (
          <span key={i}>
            {segment.text}
            {segment.citations.map((n) => (
              <a key={n} className="cite" href={`#source-${n + 1}`} aria-label={`Source ${n + 1}`}>
                {n + 1}
              </a>
            ))}
          </span>
        ))}
      </p>
      {answer.citations.length > 0 ? (
        <>
          {answer.citationCoverage !== null && <p className="hint coverage">{Math.round(answer.citationCoverage * 100)}% of this answer is cited</p>}
          <h3 className="sources-heading">Sources</h3>
          <ol className="sources">
            {answer.citations.map((citation, i) => (
              <Source key={i} citation={citation} number={i + 1} />
            ))}
          </ol>
        </>
      ) : (
        <p className="error">This answer came back with no sources, so treat it with caution.</p>
      )}
    </>
  );
}

function Source({ citation, number }: { citation: CitationView; number: number }) {
  const path = citation.sectionPath;
  const section = path.length ? path.slice(-SECTION_LEVELS_SHOWN).join(" > ") : "Front matter";
  const pages = citation.pageStart === citation.pageEnd ? `Page ${citation.pageStart}` : `Pages ${citation.pageStart}-${citation.pageEnd}`;
  return (
    <li id={`source-${number}`} className="source">
      <span className="source-number">{number}</span>
      <div>
        <p className="source-where">
          <span title={path.join(" > ")}>{section}</span>
          <span className="source-page">{pages}</span>
        </p>
        <blockquote>
          <mark>{citation.citedText.trim()}</mark>
        </blockquote>
      </div>
    </li>
  );
}
