"use client";

import { useEffect, useState } from "react";
import { ApiError, api, uploadFile } from "../../../lib/api";
import { publicErrorMessage, shownError } from "../../../lib/errors";
import { loadStaff, type StaffSession } from "../../../lib/session";

interface KnowledgeBase { id: string; name: string }
interface DocumentRow {
  id: string;
  filename: string;
  status: string;
  error: string | null;
  indexVersion: number;
  activeVersion: number | null;
}
interface SearchSource { label: string; content: string; pageNumber: number | null; similarity: number; textRank: number | null }

export default function DocumentsPage() {
  const [staff, setStaff] = useState<StaffSession | null>(null);
  const [kb, setKb] = useState<KnowledgeBase | null>(null);
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [pendingDelete, setPendingDelete] = useState<DocumentRow | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchSource[]>([]);
  const [best, setBest] = useState<number | null>(null);
  const [found, setFound] = useState<boolean | null>(null);
  const [loaded, setLoaded] = useState(false);

  const admin = staff?.role === "admin";

  useEffect(() => {
    const session = loadStaff();
    setStaff(session);
    if (!session) return;
    void refresh(session).catch((cause: unknown) => setProblems([shownError(cause, "Could not load documents")]));
    const timer = window.setInterval(() => {
      void refresh(session).catch(() => undefined);
    }, 4000);
    return () => window.clearInterval(timer);
  }, []);

  async function refresh(session: StaffSession) {
    const listed = await api<{ knowledgeBases: KnowledgeBase[] }>("/v1/knowledge-bases", { token: session.token });
    const base = listed.knowledgeBases[0] ?? null;
    setKb(base);
    if (!base) {
      setDocuments([]);
      setLoaded(true);
      return;
    }
    const docs = await api<{ documents: DocumentRow[] }>(`/v1/knowledge-bases/${base.id}/documents`, { token: session.token });
    setDocuments(docs.documents);
    setLoaded(true);
  }

  async function onFiles(files: FileList | File[]) {
    if (!staff || !admin) return;
    if (!kb) {
      setProblems(["This organization has no document library yet. Refresh the page and try again."]);
      return;
    }
    const next: string[] = [];
    for (const file of Array.from(files)) {
      try {
        await uploadFile(staff.token, kb.id, file);
      } catch (error) {
        next.push(uploadProblem(file.name, error));
      }
    }
    setProblems(next);
    await refresh(staff);
  }

  async function reindex(documentId: string) {
    if (!staff || !admin) return;
    try {
      await api(`/v1/documents/${documentId}/reindex`, { token: staff.token, method: "POST" });
      await refresh(staff);
    } catch (error) {
      setProblems([shownError(error, "Could not reindex that document.")]);
    }
  }

  async function remove(documentId: string) {
    if (!staff || !admin) return;
    try {
      await api(`/v1/documents/${documentId}`, { token: staff.token, method: "DELETE" });
      setPendingDelete(null);
      await refresh(staff);
    } catch (error) {
      setProblems([shownError(error, "Could not delete that document.")]);
    }
  }

  async function search() {
    if (!staff || !kb || query.trim() === "") return;
    try {
      const result = await api<{ found: boolean; bestSimilarity: number | null; sources: SearchSource[] }>(
        `/v1/knowledge-bases/${kb.id}/search`,
        { token: staff.token, body: { query } },
      );
      setFound(result.found);
      setBest(result.bestSimilarity);
      setHits(result.sources);
    } catch (error) {
      setProblems([shownError(error, "Search failed. Try again.")]);
    }
  }

  return (
    <section className="stack">
      <h1>Help documents</h1>
      <p className="hint">The assistant answers only from documents that are ready.</p>
      {!admin && staff ? <p className="banner muted">You can view documents and the inbox. Ask an admin to make changes.</p> : null}
      {loaded && !kb ? <p className="banner error">This organization has no document library yet. Refresh the page and try again.</p> : null}
      {problems.map((problem) => <p key={problem} className={problem.includes("already") ? "banner warn" : "banner error"}>{problem}</p>)}
      {loaded && documents.length === 0 ? (
        <div className="card">
          <h2>No documents yet</h2>
          <p>Your assistant can't answer policy questions until a document is ready.</p>
        </div>
      ) : null}
      {admin ? (
        <div
          className="drop"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            if (event.dataTransfer.files.length > 0) void onFiles(event.dataTransfer.files);
          }}
        >
          <div>
            <strong>Drop PDF or TXT files here</strong>
            <p className="hint">Up to 5 MB each</p>
          </div>
          <label className="primary" style={{ width: "auto" }}>
            Choose files
            <input hidden type="file" accept=".pdf,.txt,text/plain,application/pdf" multiple onChange={(event) => { if (event.target.files) void onFiles(event.target.files); }} />
          </label>
        </div>
      ) : null}
      {documents.map((document) => {
        const previousServed = document.activeVersion != null && document.activeVersion !== document.indexVersion;
        const previous = document.status === "failed" && previousServed;
        return (
          <article key={document.id} className="doc-row">
            <div>
              <strong>{document.filename}</strong>
              <span className="doc-meta hint">{statusDetail(document, previous)}</span>
            </div>
            <span className={`pill ${pillClass(document.status, previous)}`}>{statusLabel(document.status, previous)}</span>
            {admin ? (
              <button className="ghost" type="button" onClick={() => void reindex(document.id)}>{previous ? "Retry" : "Reindex"}</button>
            ) : <span />}
            {admin ? <button className="ghost" type="button" style={{ color: "var(--danger)" }} onClick={() => setPendingDelete(document)}>Delete</button> : null}
          </article>
        );
      })}
      <section className="card stack">
        <h2>Test a search</h2>
        <label>Question<input value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <button className="ghost" type="button" onClick={() => void search()}>Search</button>
        {hits.map((hit) => (
          <p key={hit.label} className="banner muted">
            <strong>{hit.label}</strong> {hit.content.slice(0, 140)}
            <span className="hint">Similarity {hit.similarity.toFixed(2)}{hit.textRank ? `, keyword rank ${hit.textRank}` : ""}</span>
          </p>
        ))}
        {found === false ? <p className="banner muted">Below 0.63{best != null ? ` (closest ${best.toFixed(2)})` : ""}: the assistant says it doesn't know.</p> : null}
      </section>
      {pendingDelete ? (
        <div className="dialog-backdrop">
          <div className="dialog stack" role="dialog" aria-label={`Delete ${pendingDelete.filename}`}>
            <h2>Delete this document?</h2>
            <p className="dialog-filename">{pendingDelete.filename}</p>
            <p>The assistant will stop answering from it right away.</p>
            <button className="danger" type="button" onClick={() => void remove(pendingDelete.id)}>Delete document</button>
            <button className="ghost" type="button" onClick={() => setPendingDelete(null)}>Keep document</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function statusLabel(status: string, previous: boolean): string {
  if (previous) return "Update failed";
  if (status === "ready") return "Ready";
  if (status === "processing") return "Processing";
  if (status === "pending") return "Queued";
  if (status === "failed") return "Failed";
  return status;
}

function pillClass(status: string, previous: boolean): string {
  if (previous || status === "failed") return "danger";
  if (status === "processing") return "warn";
  if (status === "pending") return "muted";
  return "";
}

function statusDetail(document: DocumentRow, previous: boolean): string {
  const stillServed = document.activeVersion != null && document.activeVersion !== document.indexVersion
    ? `Version ${document.activeVersion} is still answering customers.`
    : "";
  const reason = publicErrorMessage(document.error ?? "", "");
  if (previous) return reason ? `New version failed. ${reason} ${stillServed}` : `New version failed. ${stillServed}`;
  if (document.status === "processing") return stillServed || "Embedding passages";
  if (document.status === "pending") return stillServed || "Waiting to start";
  if (document.status === "ready") return `Version ${document.activeVersion ?? document.indexVersion}`;
  return reason || stillServed || "This file could not be prepared. Click Reindex to try again.";
}

function uploadProblem(filename: string, error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return `${filename} is already stored. Reindex only re-reads that stored copy.`;
  if (error instanceof ApiError && error.status === 413) return `${filename} is over 5 MB. Split it and upload again.`;
  const message = shownError(error, "Upload failed");
  if (/no text|could not be read|empty/i.test(message)) return `${filename} has no readable text. Upload a text-based PDF.`;
  return `${filename}: ${message}`;
}
