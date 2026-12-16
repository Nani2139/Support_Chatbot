"use client";

import { useEffect, useState } from "react";
import { api } from "../../../lib/api";
import { publicErrorMessage, shownError } from "../../../lib/errors";
import { loadAppearance, loadStaff, saveAppearance, type StaffSession } from "../../../lib/session";

const CAPABILITIES = [
  ["search", "Search help documents"],
  ["customer", "Look up customer details"],
  ["orders", "Check order status"],
  ["tickets", "Create support tickets"],
  ["handoff", "Hand over to a person"],
] as const;

type CapabilityKey = (typeof CAPABILITIES)[number][0];
type Capabilities = Record<CapabilityKey, boolean>;

function padStarters(value: string[] | undefined): string[] {
  const questions = (value ?? []).map((item) => item.trim()).filter((item) => item !== "").slice(0, 3);
  return [...questions, "", "", ""].slice(0, 3);
}

const ALL_ON: Capabilities = {
  search: true,
  customer: true,
  orders: true,
  tickets: true,
  handoff: true,
};

export default function AssistantPage() {
  const [staff, setStaff] = useState<StaffSession | null>(null);
  const [name, setName] = useState("");
  const [greeting, setGreeting] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [tone, setTone] = useState("Friendly and brief");
  const [instructions, setInstructions] = useState("");
  const [capabilities, setCapabilities] = useState<Capabilities>(ALL_ON);
  const [starters, setStarters] = useState(["", "", ""]);
  const [test, setTest] = useState("");
  const [reply, setReply] = useState("");
  const [saved, setSaved] = useState("");
  const [problem, setProblem] = useState("");
  const [drafting, setDrafting] = useState<"instructions" | "starters" | null>(null);
  const [draftNote, setDraftNote] = useState("");

  useEffect(() => {
    const session = loadStaff();
    setStaff(session);
    if (!session) return;
    const appearance = loadAppearance(session.orgSlug);
    setName(appearance.assistantName);
    setGreeting(appearance.greeting);
    setSubtitle(appearance.subtitle ?? "");
    setTone(appearance.tone);
    void api<{ instructions: string; name?: string; greeting?: string; subtitle?: string; tone?: string; starters?: string[]; capabilities?: Partial<Capabilities> }>("/v1/agent-profile", { token: session.token })
      .then((profile) => {
        setInstructions(profile.instructions);
        if (profile.name) setName(profile.name);
        if (profile.greeting) setGreeting(profile.greeting);
        if (typeof profile.subtitle === "string") setSubtitle(profile.subtitle);
        if (profile.tone) setTone(profile.tone);
        setStarters(padStarters(profile.starters));
        if (profile.capabilities) setCapabilities({ ...ALL_ON, ...profile.capabilities });
      })
      .catch((cause: unknown) => setProblem(shownError(cause, "Could not load the assistant")));
  }, []);

  async function draft(kind: "instructions" | "starters") {
    if (!staff || staff.role !== "admin" || drafting) return;
    setDrafting(kind);
    setDraftNote("");
    setProblem("");
    setSaved("");
    try {
      const result = await api<{ instructions: string; starters: string[] }>("/v1/agent-profile/draft", {
        token: staff.token,
        method: "POST",
        body: { kind, instructions },
      });
      if (kind === "instructions") setInstructions(result.instructions);
      if (kind === "starters") setStarters(padStarters(result.starters));
      setDraftNote("Filled from your documents. Edit it if you want, then save.");
    } catch (cause) {
      setProblem(shownError(cause, "Could not write that. Try again."));
    } finally {
      setDrafting(null);
    }
  }

  async function save() {
    if (!staff || staff.role !== "admin") return;
    setSaved("");
    setProblem("");
    try {
      if (instructions.trim() !== "") {
        const questions = starters.map((item) => item.trim()).filter((item) => item !== "").slice(0, 3);
        await api("/v1/agent-profile", { token: staff.token, method: "PUT", body: { instructions, capabilities, name, greeting, subtitle, tone, starters: questions } });
      }
      const appearance = loadAppearance(staff.orgSlug);
      saveAppearance(staff.orgSlug, { ...appearance, assistantName: name, greeting, subtitle, tone });
      setSaved("Saved. Changes apply from the next message.");
    } catch (cause) {
      setProblem(shownError(cause, "Could not save the assistant"));
    }
  }

  async function addDemoCustomers() {
    if (!staff || staff.role !== "admin") return;
    setSaved("");
    setProblem("");
    try {
      const result = await api<{ created: number; skipped: number; orders: number }>("/v1/demo/customers", {
        token: staff.token,
        method: "POST",
      });
      setSaved(result.created === 0 ? "Demo customers are already in this organization." : `Added ${result.created} demo customers.`);
    } catch (cause) {
      setProblem(shownError(cause, "Could not add demo data"));
    }
  }

  async function tryMessage() {
    if (!staff || test.trim() === "") return;
    setProblem("");
    try {
      const pub = await api<{ widgetKey: string }>(`/v1/public/orgs/${staff.orgSlug}`);
      if (!pub.widgetKey) {
        setReply("Open the customer chat to try a question.");
        return;
      }
      const session = await api<{ token: string }>("/v1/chat/session", { body: { widgetKey: pub.widgetKey } });
      const opened = await api<{ id: string }>("/v1/conversations", { token: session.token, method: "POST" });
      const response = await fetch(`${process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:3001"}/v1/conversations/${opened.id}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: crypto.randomUUID(), content: test }),
      });
      const body = await response.text();
      const errorLine = body.split("\n\n").find((block) => block.includes("event: error"))?.split("\n").find((line) => line.startsWith("data: "));
      if (errorLine) {
        const payload = JSON.parse(errorLine.slice("data: ".length)) as { message?: string };
        setProblem(publicErrorMessage(payload.message ?? "", "The test could not be sent."));
        return;
      }
      const dataLine = body.split("\n\n").find((block) => block.includes("event: done"))?.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) {
        setProblem(response.ok ? "The test did not finish." : "The test could not be sent.");
        return;
      }
      const payload = JSON.parse(dataLine.slice("data: ".length)) as { answer?: string };
      setReply(payload.answer ?? "");
    } catch (cause) {
      setProblem(shownError(cause, "The test could not be sent."));
    }
  }

  return (
    <div className="assistant-grid">
      <section className="stack">
        <h1>Assistant</h1>
        <p className="hint">Changes apply from the next message.</p>
        <label>Name<input value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Greeting<input value={greeting} onChange={(event) => setGreeting(event.target.value)} /></label>
        <label>Subtitle<input value={subtitle} onChange={(event) => setSubtitle(event.target.value)} placeholder="Shown under the assistant name" /></label>
        <label>
          Tone
          <select value={tone} onChange={(event) => setTone(event.target.value)}>
            <option>Friendly and brief</option>
            <option>Warm and unhurried</option>
            <option>Direct</option>
          </select>
        </label>
        <div className="stack">
          <div className="field-head">
            <span>Instructions</span>
            {staff?.role === "admin" ? (
              <button className="ghost" type="button" disabled={drafting !== null} onClick={() => void draft("instructions")}>
                {drafting === "instructions" ? "Writing…" : "Write with AI"}
              </button>
            ) : null}
          </div>
          <textarea rows={5} aria-label="Instructions" value={instructions} disabled={staff?.role !== "admin"} onChange={(event) => setInstructions(event.target.value)} />
        </div>
        <div className="stack">
          <div className="field-head">
            <strong>Suggested questions</strong>
            {staff?.role === "admin" ? (
              <button className="ghost" type="button" disabled={drafting !== null} onClick={() => void draft("starters")}>
                {drafting === "starters" ? "Writing…" : "Fill with AI"}
              </button>
            ) : null}
          </div>
          <p className="hint">Shown when a customer opens a new chat. Each organization has its own. You can type these yourself.</p>
          <div className="starter-row">
            {starters.map((question, index) => (
              <input
                key={index}
                value={question}
                aria-label={`Suggested question ${index + 1}`}
                placeholder={`Question ${index + 1}`}
                disabled={staff?.role !== "admin"}
                onChange={(event) => setStarters((current) => current.map((item, itemIndex) => itemIndex === index ? event.target.value : item))}
              />
            ))}
          </div>
        </div>
        <div className="card">
          <strong>What it can do</strong>
          <div className="checks" role="group" aria-label="What it can do">
            {CAPABILITIES.map(([key, label]) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={capabilities[key]}
                  disabled={staff?.role !== "admin"}
                  onChange={() => setCapabilities((current) => ({ ...current, [key]: !current[key] }))}
                /> {label}
              </label>
            ))}
          </div>
        </div>
        {staff?.role === "admin" ? (
          <div className="stack">
            <button className="primary" type="button" onClick={() => void save()}>Save changes</button>
            <button className="ghost" type="button" onClick={() => void addDemoCustomers()}>Add demo data</button>
          </div>
        ) : <p className="banner muted">Ask an admin to change the assistant.</p>}
        <p className="hint">Safety rules are always on and can't be edited.</p>
        {problem ? <p className="banner error">{problem}</p> : null}
        {draftNote ? <p className="banner muted">{draftNote}</p> : null}
        {saved ? <p className="hint">{saved}</p> : null}
      </section>
      <aside className="try-panel">
        <h2>Try it</h2>
        {reply ? (
          <div className="try-thread">
            <p className="user-bubble">{test}</p>
            <p className="try-reply">{reply}</p>
          </div>
        ) : null}
        <form onSubmit={(event) => { event.preventDefault(); void tryMessage(); }}>
          <input value={test} placeholder="Send a test message" aria-label="Send a test message" onChange={(event) => setTest(event.target.value)} />
        </form>
      </aside>
    </div>
  );
}
