"use client";

import { useEffect, useState } from "react";
import { api } from "../../../lib/api";
import { shownError } from "../../../lib/errors";
import { loadStaff, type StaffSession } from "../../../lib/session";

interface Ticket {
  id: string;
  ticketNumber: string;
  category: string;
  summary: string;
  status: string;
  orderNumber: string | null;
}

interface Escalation {
  id: string;
  conversationId: string;
  reason: string;
  priority: string;
  summary: string | null;
  status: string;
  createdAt: string;
  customerName: string;
  customerEmail: string | null;
}

interface TranscriptMessage {
  seq: number;
  role: string;
  content: string;
}

interface EscalationDetail extends Escalation {
  messages: TranscriptMessage[];
}

export default function InboxPage() {
  const [staff, setStaff] = useState<StaffSession | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [selected, setSelected] = useState<EscalationDetail | null>(null);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const session = loadStaff();
    setStaff(session);
    if (!session) return;
    void Promise.all([
      api<{ tickets: Ticket[] }>("/v1/tickets", { token: session.token }),
      api<{ escalations: Escalation[] }>("/v1/escalations", { token: session.token }),
    ]).then(([ticketPayload, escalationPayload]) => {
      setTickets(ticketPayload.tickets.filter((ticket) => ticket.status === "open"));
      const waiting = escalationPayload.escalations.filter((item) => item.status === "open");
      setEscalations(waiting);
      const first = waiting[0];
      if (first) void openEscalation(session, first.id);
    }).catch((cause: unknown) => setError(shownError(cause, "Could not load the inbox")));
  }, []);

  async function openEscalation(session: StaffSession, id: string) {
    const detail = await api<EscalationDetail>(`/v1/escalations/${id}`, { token: session.token });
    setSelected(detail);
    setReply("");
  }

  async function sendReply() {
    if (!staff || !selected || staff.role !== "admin" || reply.trim() === "" || sending) return;
    setSending(true);
    setError("");
    try {
      const saved = await api<{ seq: number; role: string; content: string }>(`/v1/escalations/${selected.id}/reply`, {
        token: staff.token,
        method: "POST",
        body: { content: reply.trim() },
      });
      setSelected((current) => current ? {
        ...current,
        messages: [...current.messages, { seq: saved.seq, role: saved.role, content: saved.content }],
      } : current);
      setReply("");
    } catch (cause) {
      setError(shownError(cause, "Could not send the reply"));
    } finally {
      setSending(false);
    }
  }

  async function resolve() {
    if (!staff || !selected || staff.role !== "admin") return;
    await api(`/v1/escalations/${selected.id}/resolve`, { token: staff.token, method: "POST" });
    setEscalations((current) => current.filter((item) => item.id !== selected.id));
    setSelected(null);
    setReply("");
  }

  return (
    <div className="inbox-grid">
      <section>
        <h1>Inbox</h1>
        <p className="hint">Conversations that need your team.</p>
        {error ? <p className="banner error">{error}</p> : null}
        <h2>Waiting for a person</h2>
        <div className="stack">
          {escalations.map((item) => (
            <button key={item.id} className={`wait-card${selected?.id === item.id ? " selected" : ""}`} type="button" onClick={() => staff && void openEscalation(staff, item.id).catch((cause: unknown) => setError(shownError(cause, "Could not open that conversation")))}>
              <strong>{item.customerName}</strong>
              <span className="hint">{waitingLabel(item.createdAt)}</span>
              <span className="hint" style={{ gridColumn: "1 / -1" }}>{item.reason}</span>
            </button>
          ))}
          {escalations.length === 0 ? <p className="hint">No one is waiting.</p> : null}
        </div>
        <h2>Open tickets</h2>
        <div className="stack">
          {tickets.map((ticket) => (
            <article key={ticket.id} className="list-card">
              <strong>{ticket.ticketNumber}: {ticket.category}</strong>
              <span className="hint">{ticket.summary || "No summary yet"}</span>
              <span className="hint">{ticket.orderNumber ? `Order ${ticket.orderNumber}` : "No order linked"}</span>
            </article>
          ))}
          {tickets.length === 0 ? <p className="hint">No open tickets.</p> : null}
        </div>
      </section>
      {selected ? (
        <aside className="inbox-thread">
          <header style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "flex-start" }}>
            <div>
              <h2 style={{ margin: 0 }}>{selected.customerName}</h2>
              <p className="hint">{selected.customerEmail || "No email yet"} · {priorityLabel(selected.priority)}</p>
            </div>
            {staff?.role === "admin" ? (
              <button className="resolve" type="button" onClick={() => void resolve().catch((cause: unknown) => setError(shownError(cause, "Could not resolve")))}>Resolve</button>
            ) : null}
          </header>
          <div className="messages">
            {selected.messages.map((item) => item.role === "system" ? (
              <p key={item.seq} className="banner muted">{item.content}</p>
            ) : (
              <div key={item.seq} className={`inbox-msg${item.role === "human-agent" ? " mine" : ""}`}>
                <span className="speaker">{speakerLabel(item.role, selected.customerName)}</span>
                <p>{item.content}</p>
              </div>
            ))}
          </div>
          {staff?.role === "admin" ? (
            <form className="composer" onSubmit={(event) => { event.preventDefault(); void sendReply(); }}>
              <input value={reply} aria-label="Reply to the customer" placeholder={`Reply to ${firstName(selected.customerName)}`} onChange={(event) => setReply(event.target.value)} />
              <button className="primary" type="submit" disabled={reply.trim() === "" || sending}>{sending ? "Sending…" : "Send reply"}</button>
            </form>
          ) : <p className="banner muted">You can view the inbox. Ask an admin to reply or resolve it.</p>}
        </aside>
      ) : null}
    </div>
  );
}

function firstName(customerName: string): string {
  return customerName.split(" ")[0] || customerName;
}

function speakerLabel(role: string, customerName: string): string {
  if (role === "user") return firstName(customerName);
  if (role === "human-agent") return "Support team";
  if (role === "system") return "Note";
  return "Assistant";
}

function priorityLabel(priority: string): string {
  return `${priority.slice(0, 1).toUpperCase()}${priority.slice(1)} priority`;
}

function waitingLabel(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(iso) - Date.now()) * -1 / 60000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min waiting`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h waiting`;
  return `${Math.floor(hours / 24)} d waiting`;
}
