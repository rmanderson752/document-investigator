"use client";

import { useState, type SyntheticEvent } from "react";
import { readError, uncitedDocuments, type AnswerView, type CitationView, type SampleExample } from "./types";

const MAX_QUESTION_CHARS = 2000;
const SECTION_LEVELS_SHOWN = 2;

export function AskPanel({
  endpoint,
  placeholder,
  body,
  searching = "Searching the document",
  emptyQuestion,
  documents = [],
  examples,
}: {
  endpoint: string;
  placeholder: string;
  body?: Record<string, unknown>;
  searching?: string;
  emptyQuestion?: string;
  documents?: { id: string; title: string }[];
  examples?: SampleExample[];
}) {
  const locked = examples !== undefined;
  const [question, setQuestion] = useState("");
  const [asked, setAsked] = useState<string | null>(examples?.[0]?.question ?? null);
  const [streamed, setStreamed] = useState("");
  const [answer, setAnswer] = useState<AnswerView | null>(examples?.[0]?.answer ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function ask(event: SyntheticEvent) {
    event.preventDefault();
    const text = question.trim();
    if ((!text && !emptyQuestion) || busy || locked) return;
    setBusy(true);
    setAsked(text || (emptyQuestion as string));
    setQuestion("");
    setStreamed("");
    setAnswer(null);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, question: text }),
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
          {placeholder}
        </label>
        <textarea
          id="question"
          rows={1}
          placeholder={locked ? "Enter the access code to ask your own questions" : placeholder}
          disabled={locked}
          maxLength={MAX_QUESTION_CHARS}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) ask(event);
          }}
        />
        <button type="submit" className="send" aria-label={busy ? "Answering" : "Ask"} disabled={locked || busy || (!question.trim() && !emptyQuestion)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 20V4M5.5 10.5 12 4l6.5 6.5" />
          </svg>
        </button>
      </form>

      {examples && examples.length > 0 && (
        <div className="examples">
          <p className="rail-heading">Sample questions</p>
          <div className="example-list">
            {examples.map((example) => (
              <button
                key={example.question}
                type="button"
                className="example"
                aria-pressed={asked === example.question}
                onClick={() => {
                  setAsked(example.question);
                  setAnswer(example.answer);
                }}
              >
                {example.question}
              </button>
            ))}
          </div>
        </div>
      )}

      {asked && (
        <div className="result" aria-live="polite">
          <p className="asked">{asked}</p>
          {answer ? <Answer answer={answer} documents={documents} /> : streamed ? <p className="answer">{streamed}</p> : busy ? <p className="searching">{searching}</p> : null}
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

function Answer({ answer, documents }: { answer: AnswerView; documents: { id: string; title: string }[] }) {
  if (answer.sectionsChanged === 0) return <p className="answer">{answer.segments.map((s) => s.text).join("")}</p>;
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
            {withBold(segment.text)}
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
          {uncitedDocuments(answer, documents).map((document) => (
            <p key={document.id} className="notice">
              No passage from {document.title} is cited, so anything this answer says about it isn&apos;t backed by a source.
            </p>
          ))}
          {answer.citationCoverage !== null && <p className="hint coverage">{Math.round(answer.citationCoverage * 100)}% of this answer is cited</p>}
          {answer.sectionsChanged !== undefined && answer.sectionsCovered !== undefined && <p className="hint">{changeCoverage(answer.sectionsCovered, answer.sectionsChanged)}</p>}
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

// Answers use **bold** for labels; render it instead of showing the asterisks.
function withBold(text: string) {
  return text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 === 1 ? <strong key={i}>{part}</strong> : part));
}

function changeCoverage(covered: number, changed: number): string {
  if (covered === changed) return `Based on all ${changed.toLocaleString()} changed sections.`;
  return `Based on the ${covered.toLocaleString()} changed sections closest to your question, out of ${changed.toLocaleString()}. Ask about a specific topic to see others.`;
}

function Source({ citation, number }: { citation: CitationView; number: number }) {
  const path = citation.sectionPath;
  const section = path.length ? path.slice(-SECTION_LEVELS_SHOWN).join(" > ") : "Front matter";
  const pages = citation.pageStart === citation.pageEnd ? `Page ${citation.pageStart}` : `Pages ${citation.pageStart}-${citation.pageEnd}`;
  return (
    <li id={`source-${number}`} className="source">
      <span className="source-number">{number}</span>
      <div>
        {citation.documentTitle && <p className="source-document">{citation.documentTitle}</p>}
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
