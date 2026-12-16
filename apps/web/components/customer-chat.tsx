"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ServerWakeBanner } from "./server-wake";
import { ApiError, api, streamChat } from "../lib/api";
import { shownError } from "../lib/errors";
import {
  clearCustomer,
  paintAppearance,
  loadCustomer,
  saveChats,
  saveCustomer,
  type Appearance,
  type CustomerSession,
  type SavedChat,
} from "../lib/session";

interface PublicStore {
  slug: string;
  name: string;
  widgetKey: string;
  starters?: string[];
  subtitle?: string;
  appearance?: {
    mainColor: string;
    highlightColor: string;
    theme: "light" | "dark";
    logoDataUrl: string | null;
  } | null;
}
interface ToolLine { name: string; detail: string }
interface SourceLine { label: string; documentName: string; content: string; pageNumber: number | null }
interface OrderLine { orderNumber: string; status: string }
interface Bubble {
  id: string;
  role: "user" | "assistant" | "human-agent" | "system";
  text: string;
  tools: ToolLine[];
  sources: SourceLine[];
  orders: OrderLine[];
  failed?: boolean;
}

let bootPromise: Promise<SavedChat[]> | null = null;
let bootIdentity = "";

async function openGuest(pub: PublicStore): Promise<CustomerSession> {
  const opened = await api<{ token: string; customer: { guest: boolean; email: string | null } }>("/v1/chat/session", {
    body: { widgetKey: pub.widgetKey },
  });
  const session: CustomerSession = {
    token: opened.token,
    orgSlug: pub.slug,
    orgName: pub.name,
    email: "",
    name: "Guest",
    guest: true,
  };
  saveCustomer(session);
  return session;
}

function ensureChats(session: CustomerSession): Promise<SavedChat[]> {
  const identity = `${session.orgSlug}:${session.email}:${session.guest ? "guest" : "member"}`;
  if (!bootPromise || bootIdentity !== identity) {
    bootIdentity = identity;
    bootPromise = (async () => {
      const remote = await api<{ conversations: { id: string; status: SavedChat["status"]; title: string; createdAt: string }[] }>(
        "/v1/conversations",
        { token: session.token },
      );
      const chats = remote.conversations.map((row) => ({
        id: row.id,
        title: row.title || "New chat",
        preview: row.createdAt ? new Date(row.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "",
        status: row.status,
      }));
      if (chats.length > 0) {
        saveChats(session, chats);
        return chats;
      }
      const opened = await api<{ id: string; status: SavedChat["status"] }>("/v1/conversations", {
        token: session.token,
        method: "POST",
      });
      const chat: SavedChat = { id: opened.id, title: "New chat", preview: "", status: opened.status };
      saveChats(session, [chat]);
      return [chat];
    })();
  }
  return bootPromise;
}

export function CustomerChat({ slug }: { slug: string }) {
  const [customer, setCustomer] = useState<CustomerSession | null | undefined>(undefined);
  const [appearance, setAppearance] = useState<Appearance | null>(null);
  const [chats, setChats] = useState<SavedChat[]>([]);
  const [activeId, setActiveId] = useState("");
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [chatsOpen, setChatsOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [sendError, setSendError] = useState("");
  const [starters, setStarters] = useState<string[]>([]);
  const messagesRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadSeq = useRef(0);
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  const failedSend = useRef<{ id: string; content: string } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const apply = () => {
      const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      document.documentElement.style.setProperty("--keyboard-inset", `${inset}px`);
    };
    viewport.addEventListener("resize", apply);
    viewport.addEventListener("scroll", apply);
    apply();
    return () => {
      viewport.removeEventListener("resize", apply);
      viewport.removeEventListener("scroll", apply);
      document.documentElement.style.setProperty("--keyboard-inset", "0px");
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    let attempt = 0;
    async function open(): Promise<void> {
      try {
        const pub = await api<PublicStore>(`/v1/public/orgs/${slug}`);
        if (cancelled) return;
        const session = loadCustomer();
        const next = session && session.orgSlug === pub.slug ? session : await openGuest(pub);
        if (cancelled) return;
        await beginChat(next, pub, () => cancelled);
        if (!cancelled) setNotice("");
      } catch (cause: unknown) {
        if (cancelled) return;
        const status = cause instanceof ApiError ? cause.status : 0;
        if (status === 404) {
          setNotice("Could not open this organization");
          return;
        }
        setNotice("");
        const delay = Math.min(8_000, 1_000 * 2 ** attempt);
        attempt += 1;
        timer = window.setTimeout(() => {
          void open();
        }, delay);
      }
    }
    void open();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [slug]);

  useEffect(() => {
    let cancelled = false;
    async function refreshColors() {
      const pub = await api<PublicStore>(`/v1/public/orgs/${slug}`);
      if (cancelled) return;
      setAppearance((current) => {
        const painted = paintAppearance(pub.slug, pub.name, pub.appearance);
        if (!current) return painted;
        return { ...painted, assistantName: current.assistantName, greeting: current.greeting, subtitle: current.subtitle, tone: current.tone };
      });
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshColors();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [slug]);

  async function beginChat(session: CustomerSession, pub: PublicStore, cancelled: () => boolean) {
    setCustomer(session);
    if (pub.name) document.title = pub.name;
    const painted = paintAppearance(session.orgSlug, pub.name, pub.appearance);
    setAppearance({ ...painted, subtitle: pub.subtitle?.trim() || painted.subtitle });
    setStarters(cleanStarters(pub.starters));
    void api<{ name: string; greeting: string; subtitle?: string; tone: string; starters?: string[] }>("/v1/assistant-voice", { token: session.token })
      .then((voice) => {
        if (cancelled()) return;
        if (Array.isArray(voice.starters)) setStarters(cleanStarters(voice.starters));
        setAppearance((current) => current ? {
          ...current,
          assistantName: voice.name || current.assistantName,
          greeting: voice.greeting || current.greeting,
          subtitle: voice.subtitle?.trim() || current.subtitle,
          tone: voice.tone || current.tone,
        } : current);
      })
      .catch(() => undefined);
    const saved = await ensureChats(session);
    if (cancelled()) return;
    setChats(saved);
    setActiveId((current) => current || saved[0]?.id || "");
  }

  useEffect(() => {
    if (!customer || chats.length === 0) return;
    saveChats(customer, chats);
  }, [customer, chats]);

  useLayoutEffect(() => {
    const node = messagesRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [bubbles, activeId, notice, sendError]);

  function logout() {
    clearCustomer();
    bootPromise = null;
    bootIdentity = "";
    window.location.assign(`/${slug}/login`);
  }

  function goToLogin() {
    window.location.assign(`/${slug}/login`);
  }

  useEffect(() => {
    if (!customer || !activeId) return;
    const seq = loadSeq.current + 1;
    loadSeq.current = seq;
    void api<{ status?: SavedChat["status"]; messages: StoredMessage[] }>(`/v1/conversations/${activeId}/messages`, { token: customer.token })
      .then((payload) => {
        if (seq !== loadSeq.current) return;
        setBubbles(messageBubbles(payload.messages));
        if (payload.status) {
          setChats((current) => current.map((chat) => chat.id === activeId ? { ...chat, status: payload.status ?? chat.status } : chat));
        }
      })
      .catch((cause: unknown) => setNotice(shownError(cause, "Could not load this chat")));
  }, [customer, activeId]);

  useEffect(() => {
    if (!customer || !activeId) return;
    const chat = chats.find((item) => item.id === activeId);
    if (chat?.status !== "escalated") return;
    const timer = window.setInterval(() => {
      if (streamingRef.current) return;
      const seq = loadSeq.current;
      void api<{ status?: SavedChat["status"]; messages: StoredMessage[] }>(`/v1/conversations/${activeId}/messages`, { token: customer.token })
        .then((payload) => {
          if (seq !== loadSeq.current || streamingRef.current) return;
          setBubbles(messageBubbles(payload.messages));
          if (payload.status && payload.status !== "escalated") {
            setChats((current) => current.map((item) => item.id === activeId ? { ...item, status: payload.status ?? item.status } : item));
          }
        })
        .catch(() => undefined);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [customer, activeId, chats]);

  async function createChat(session: CustomerSession, select: boolean) {
    const opened = await api<{ id: string; status: SavedChat["status"] }>("/v1/conversations", { token: session.token, method: "POST" });
    const chat: SavedChat = { id: opened.id, title: "New chat", preview: "", status: opened.status };
    setChats((current) => [chat, ...current.filter((item) => item.id !== chat.id)]);
    if (select) {
      setActiveId(opened.id);
      setBubbles([]);
      setChatsOpen(false);
      setNotice("");
      setSendError("");
    }
  }

  function stop() {
    abortRef.current?.abort();
  }

  async function send(preset?: string) {
    if (!customer || !activeId || streaming) return;
    const content = (preset ?? draftRef.current).trim();
    if (!content) return;
    loadSeq.current += 1;
    const reuse = failedSend.current?.content === content;
    const clientMessageId = reuse && failedSend.current ? failedSend.current.id : crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    setDraft("");
    setSendError("");
    setStreaming(true);
    setBubbles((current) => {
      const next = [...current];
      const lastUser = [...next].reverse().find((item) => item.role === "user");
      if (!(reuse && lastUser?.text === content)) {
        next.push({ id: crypto.randomUUID(), role: "user", text: content, tools: [], sources: [], orders: [] });
      }
      next.push({ id: assistantId, role: "assistant", text: "", tools: [], sources: [], orders: [] });
      return next;
    });
    setChats((current) => current.map((chat) => chat.id === activeId
      ? { ...chat, title: chat.title === "New chat" ? content.slice(0, 42) : chat.title, preview: "Just now" }
      : chat));
    const controller = new AbortController();
    abortRef.current = controller;
    let completed = false;
    try {
      await streamChat(customer.token, activeId, content, clientMessageId, (event, data) => {
        if (event === "error") throw new Error(typeof data.message === "string" ? data.message : "Message failed");
        setBubbles((current) => current.map((bubble) => updateBubble(bubble, assistantId, event, data)));
        if (event === "done") completed = true;
        if (event === "tool_end" && toolName(data) === "escalate_to_human") {
          setChats((current) => current.map((chat) => chat.id === activeId ? { ...chat, status: "escalated", preview: "Waiting for support" } : chat));
        }
      }, controller.signal);
      if (!completed) throw new Error("The reply did not finish");
      failedSend.current = null;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      failedSend.current = { id: clientMessageId, content };
      setDraft((current) => (current.trim() === "" ? content : current));
      setSendError(failureCopy(error));
      setBubbles((current) => current.map((bubble) => bubble.id === assistantId ? { ...bubble, failed: true, text: bubble.text || failureCopy(error) } : bubble));
    } finally {
      setStreaming(false);
      abortRef.current = null;
    }
  }

  if (!customer || !appearance) {
    return (
      <main className="thread-col">
        <ServerWakeBanner />
        {notice ? <p className="banner error">{notice}</p> : <p className="hint">Opening this organization.</p>}
      </main>
    );
  }

  const active = chats.find((chat) => chat.id === activeId);
  const handedOver = active?.status === "escalated";
  const closed = active?.status === "closed";
  const palette = chatPalette(slug, appearance.mainColor);

  function askForPerson() {
    void send("I want to talk to a person.");
  }

  return (
    <main
      className={`chat-shell${appearance.theme === "dark" ? " theme-dark" : ""}`}
      style={{
        ["--navy" as string]: palette.brand,
        ["--gold" as string]: appearance.highlightColor,
        ["--chat-soft" as string]: palette.soft,
        ["--chat-chip" as string]: palette.chip,
      }}
    >
      <aside className="rail">
        <div className="brand-mark">
          {appearance.logoDataUrl ? <img className="rail-logo" src={appearance.logoDataUrl} alt="" /> : <AssistantMark logo={null} />}
          <span>{appearance.companyName}</span>
        </div>
        <button className="ghost" type="button" onClick={() => customer && void createChat(customer, true)}>+ New chat</button>
        <div className="rail-chats">
          {customer.guest ? (
            <p className="rail-note">Sign in to save and view your past conversations.</p>
          ) : chats.map((chat) => (
            <button key={chat.id} className={`chat-link${chat.id === activeId ? " active" : ""}`} type="button" title={chat.title} onClick={() => setActiveId(chat.id)}>
              <span className="chat-title">{chat.title}</span>
            </button>
          ))}
        </div>
        <div className="rail-foot">
          <p>{customer.guest ? "Guest" : `${customer.name}, signed in`}</p>
          {customer.guest ? null : (
            <button className="rail-logout" type="button" onClick={logout}>Log out</button>
          )}
        </div>
      </aside>
      <section className="thread-col">
        <ServerWakeBanner />
        <header className="desktop-head">
          <div>
            <h1>{assistantTitle(appearance.assistantName, appearance.companyName)}</h1>
            <p className="hint">{appearance.subtitle?.trim() || appearance.greeting}</p>
          </div>
          {customer.guest ? (
            <button className="ghost" type="button" onClick={goToLogin}>Sign in</button>
          ) : null}
        </header>
        <header className="mobile-bar" style={{ background: palette.brand }}>
          <button className="ghost" type="button" onClick={() => setChatsOpen(true)}>Chats</button>
          <h1>{appearance.companyName}</h1>
          {customer.guest ? (
            <button className="ghost" type="button" onClick={goToLogin}>Sign in</button>
          ) : (
            <button className="ghost" type="button" onClick={() => customer && void createChat(customer, true)}>New chat</button>
          )}
        </header>
        <div className="messages" ref={messagesRef}>
          {notice ? <p className="banner warn">{notice}</p> : null}
          {bubbles.length === 0 ? (
            <div>
              <h2>How can we help?</h2>
              {customer.guest ? (
                <p className="hint">Ask a general policy question below, or sign in to check your orders and support tickets.</p>
              ) : null}
              <div className="suggestions">
                {starters.map((prompt) => (
                  <button key={prompt} className="ghost" type="button" onClick={() => void send(prompt)}>{prompt}</button>
                ))}
              </div>
            </div>
          ) : null}
          {bubbles.map((bubble) => (
            <article key={bubble.id} className={bubble.role === "user" ? "user-bubble" : "assistant"}>
              {bubble.role === "human-agent" ? <p className="speaker">Support team</p> : null}
              {bubble.role === "system" ? <p className="banner muted">{bubble.text}</p> : null}
              {bubble.role === "assistant" ? bubble.tools.map((tool, index) => <p key={`${tool.name}-${index}`} className="tool">{tool.detail}</p>) : null}
              {bubble.role === "assistant" ? (
                <div className="assistant-line">
                  <AssistantMark logo={appearance.logoDataUrl} />
                  <Answer text={bubble.text || (streaming ? "" : "")} sources={bubble.sources} />
                </div>
              ) : bubble.role === "human-agent" ? (
                <Answer text={bubble.text} sources={[]} />
              ) : bubble.role === "user" ? <p>{bubble.text}</p> : null}
              {bubble.orders.map((order) => (
                <p key={order.orderNumber} className="order-inline"><strong>Order {order.orderNumber}</strong><br />{orderLabel(order.status)}</p>
              ))}
              {customer.guest && /sign in/i.test(bubble.text) ? (
                <button className="primary" type="button" style={{ marginTop: 8 }} onClick={goToLogin}>Sign in</button>
              ) : null}
            </article>
          ))}
          {handedOver ? <p className="banner warn">Waiting for support</p> : null}
          {closed ? <p className="banner muted">This chat is closed. Start a new chat for more help.</p> : null}
          {sendError ? (
            <div className="stack">
              <p className="banner error">{sendError}</p>
              <button className="ghost" type="button" onClick={() => void send()}>Send again</button>
            </div>
          ) : null}
        </div>
        <form className="composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
          <input
            value={draft}
            placeholder="Ask a question"
            aria-label="Message"
            disabled={closed}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button
            className="handoff"
            type="button"
            aria-label="Talk to a person"
            disabled={streaming || closed || handedOver || activeId === ""}
            onClick={askForPerson}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 12a8 8 0 0 1 16 0" />
              <rect x="3" y="12" width="4" height="7" rx="1.5" />
              <rect x="17" y="12" width="4" height="7" rx="1.5" />
              <path d="M21 16.5v1a3 3 0 0 1-3 3h-2" />
            </svg>
          </button>
          {streaming ? (
            <button className="stop" type="button" onClick={stop}>Stop</button>
          ) : (
            <button className="primary" type="submit" disabled={draft.trim() === "" || closed || activeId === ""}>Send</button>
          )}
        </form>
      </section>
      <div className={`chats-overlay${chatsOpen ? " open" : ""}`}>
        <header style={{ background: palette.brand }}>
          <strong>Your chats</strong>
          <button className="ghost" type="button" onClick={() => customer && void createChat(customer, true)}>New chat</button>
        </header>
        <div className="stack chats-list">
          {customer.guest ? (
            <p className="hint">Sign in to save and view your past conversations.</p>
          ) : chats.map((chat) => (
            <button key={chat.id} className="list-card" type="button" onClick={() => { setActiveId(chat.id); setChatsOpen(false); }}>
              <strong>{chat.title}</strong>
              <span className="hint">{chat.status === "escalated" ? "Waiting for support" : chat.status === "closed" ? "Closed" : chat.preview || "Open"}</span>
            </button>
          ))}
        </div>
        {customer.guest ? null : (
          <button className="rail-logout overlay-logout" type="button" onClick={logout}>Log out</button>
        )}
      </div>
    </main>
  );
}

function cleanStarters(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").slice(0, 3);
}

function chatPalette(slug: string, mainColor: string): { brand: string; soft: string; chip: string } {
  if (slug === "nova-care") return { brand: "#0f766e", soft: "#e6f0f0", chip: "#e8f2f1" };
  return {
    brand: mainColor,
    soft: `color-mix(in srgb, ${mainColor} 10%, white)`,
    chip: `color-mix(in srgb, ${mainColor} 14%, white)`,
  };
}

function assistantTitle(name: string, company: string): string {
  const base = name.trim() || company;
  return /assistant/i.test(base) ? base : `${base} Assistant`;
}

function AssistantMark({ logo }: { logo: string | null }) {
  if (logo) return <img className="assistant-mark" src={logo} alt="" />;
  return (
    <svg className="assistant-mark" viewBox="0 0 24 24" aria-hidden="true">
      <rect width="24" height="24" rx="6" fill="currentColor" />
      <path d="M12 6v12M6 12h12" stroke="white" strokeWidth="2.2" />
    </svg>
  );
}

function Answer({ text, sources }: { text: string; sources: SourceLine[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const parts = text.split(/(\[(?:S\d+)(?:\s*,\s*S\d+)*\]|【S\d+】)/g);
  const active = sources.find((source) => source.label === open) ?? null;
  return (
    <div className="answer">
      <p>
        {parts.map((part, index) => {
          const grouped = /^\[(S\d+(?:\s*,\s*S\d+)*)\]$/.exec(part);
          const single = /^【(S\d+)】$/.exec(part);
          const labels = grouped?.[1]?.split(/\s*,\s*/) ?? (single?.[1] ? [single[1]] : null);
          if (!labels) return <Rich key={index} text={part} />;
          return labels.map((label) => {
            const source = sources.find((item) => item.label === label);
            if (!source) return <span key={`${index}-${label}`}>{label}</span>;
            return (
              <button
                key={`${index}-${label}`}
                className="cite-chip"
                type="button"
                aria-expanded={open === label}
                onClick={() => setOpen((current) => current === label ? null : label)}
              >
                {label}
              </button>
            );
          });
        })}
      </p>
      {active ? <CitePopover source={active} onClose={() => setOpen(null)} /> : null}
      {sources.map((source) => (
        <p key={source.label} className="cite-doc cite-doc-line">
          {source.label} · {source.documentName}{source.pageNumber ? ` · Page ${source.pageNumber}` : ""}
        </p>
      ))}
    </div>
  );
}

function Rich({ text }: { text: string }) {
  return text.split(/(\*\*[^*]+\*\*|TCK-\d+)/g).map((bit, index) => {
    if (bit.startsWith("**") && bit.endsWith("**")) return <strong key={index}>{bit.slice(2, -2)}</strong>;
    if (/^TCK-\d+$/.test(bit)) return <strong key={index}>{bit}</strong>;
    return <span key={index}>{bit}</span>;
  });
}

function CitePopover({ source, onClose }: { source: SourceLine; onClose: () => void }) {
  const place = source.pageNumber ? `${source.documentName} · Page ${source.pageNumber}` : source.documentName;
  return (
    <div className="cite-popover" role="dialog" aria-label={`Source ${source.label}`}>
      <div className="cite-popover-head">
        <strong>{source.label}</strong>
        <button className="cite-close" type="button" onClick={onClose}>Close</button>
      </div>
      <p className="cite-doc">{place}</p>
      <q>{source.content}</q>
    </div>
  );
}

function updateBubble(bubble: Bubble, assistantId: string, event: string, data: Record<string, unknown>): Bubble {
  if (bubble.id !== assistantId) return bubble;
  if (event === "token" && typeof data.text === "string") return { ...bubble, text: bubble.text + normalize(data.text) };
  if (event === "tool_start") return { ...bubble, tools: [...bubble.tools, { name: toolName(data), detail: runningLabel(toolName(data)) }] };
  if (event === "tool_end") {
    const name = toolName(data);
    const detail = finishedLabel(name, data.result);
    const tools = bubble.tools.some((tool) => tool.name === name && tool.detail.endsWith("..."))
      ? bubble.tools.map((tool) => tool.name === name && tool.detail.endsWith("...") ? { name, detail } : tool)
      : [...bubble.tools, { name, detail }];
    return { ...bubble, tools, sources: eventSources(data.result, bubble.sources), orders: eventOrders(data.result, bubble.orders) };
  }
  if (event === "citations") return { ...bubble, sources: readSources(data.sources) };
  if (event === "done" && typeof data.answer === "string") {
    const activity = readActivity(data);
    return {
      ...bubble,
      text: normalize(data.answer),
      sources: readSources(data.sources),
      tools: activity.tools.length > 0 ? activity.tools : bubble.tools,
      orders: activity.orders.length > 0 ? activity.orders : bubble.orders,
    };
  }
  return bubble;
}

function runningLabel(name: string): string {
  if (name === "search_knowledge_base") return "Searching help documents...";
  if (name === "get_order_status") return "Checking the order...";
  if (name === "create_support_ticket") return "Opening a ticket...";
  if (name === "escalate_to_human") return "Handing over to a person...";
  return "Working...";
}

function finishedLabel(name: string, result: unknown): string {
  const record = result && typeof result === "object" ? result as Record<string, unknown> : {};
  if (name === "search_knowledge_base") return "Searched help documents";
  if (name === "get_order_status" && typeof record.order_number === "string") return `Checked order ${record.order_number}`;
  if (name === "create_support_ticket") {
    if (record.ok === false) return record.code === "ORDER_NOT_FOUND" ? "That order was not found" : "Could not open a ticket";
    if (typeof record.ticket_number === "string") {
      return record.alreadyExists === true ? `Ticket ${record.ticket_number} is already open` : `Created ticket ${record.ticket_number}`;
    }
  }
  if (name === "escalate_to_human") return "Handed over to a person";
  if (name === "get_customer_details" && typeof record.name === "string") return `Looked up ${record.name}`;
  return "Done";
}

function eventSources(result: unknown, current: SourceLine[]): SourceLine[] {
  if (!result || typeof result !== "object" || !("sources" in result)) return current;
  const record = result as { found?: unknown; sources: unknown };
  if (record.found === false) return [];
  const sources = readSources(record.sources);
  return sources.length > 0 ? sources : current;
}

function eventOrders(result: unknown, current: OrderLine[]): OrderLine[] {
  if (!result || typeof result !== "object") return current;
  const record = result as Record<string, unknown>;
  if (typeof record.order_number !== "string" || typeof record.status !== "string") return current;
  return [...current.filter((order) => order.orderNumber !== record.order_number), { orderNumber: record.order_number, status: record.status }];
}

interface StoredMessage {
  seq?: number;
  role: string;
  content: string;
  citations?: unknown;
  activity?: unknown;
}

function messageRole(role: string): Bubble["role"] {
  if (role === "user" || role === "human-agent" || role === "system") return role;
  return "assistant";
}

function messageBubbles(messages: StoredMessage[]): Bubble[] {
  return messages.filter((item) => item.content).map((item) => {
    const role = messageRole(item.role);
    const activity = readActivity(item.activity);
    return {
      id: item.seq === undefined ? crypto.randomUUID() : `m-${item.seq}`,
      role,
      text: item.content,
      tools: role === "assistant" ? activity.tools : [],
      sources: role === "assistant" ? readSources(item.citations) : [],
      orders: role === "assistant" ? activity.orders : [],
    };
  });
}

function readActivity(value: unknown): { tools: ToolLine[]; orders: OrderLine[] } {
  if (!value || typeof value !== "object") return { tools: [], orders: [] };
  const record = value as Record<string, unknown>;
  const tools = Array.isArray(record.tools)
    ? record.tools.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      if (typeof row.name !== "string" || typeof row.detail !== "string") return [];
      return [{ name: row.name, detail: row.detail }];
    })
    : [];
  const orders = Array.isArray(record.orders)
    ? record.orders.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      if (typeof row.orderNumber !== "string" || typeof row.status !== "string") return [];
      return [{ orderNumber: row.orderNumber, status: row.status }];
    })
    : [];
  return { tools, orders };
}

function readSources(value: unknown): SourceLine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((source) => {
    if (!source || typeof source !== "object") return [];
    const record = source as Record<string, unknown>;
    const content = typeof record.snippet === "string" ? record.snippet : typeof record.content === "string" ? record.content : "";
    if (typeof record.label !== "string" || content.trim() === "") return [];
    const page = record.pageNumber ?? record.page_number;
    const name = record.documentName ?? record.document_name;
    return [{
      label: record.label,
      documentName: typeof name === "string" && name.trim() !== "" ? name : "Help document",
      content: content.replace(/\s+/g, " ").trim().slice(0, 320),
      pageNumber: typeof page === "number" ? page : null,
    }];
  });
}

function toolName(data: Record<string, unknown>): string {
  return typeof data.name === "string" ? data.name : "tool";
}

function orderLabel(status: string): string {
  return status.slice(0, 1).toUpperCase() + status.slice(1);
}

function normalize(text: string): string {
  return text.replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, "-").replace(/【(S\d+)】/g, "[$1]");
}

function failureCopy(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) return "Your session ended. Sign in to continue.";
  if (error instanceof ApiError && error.status === 429) return "The assistant is busy. Try again in a minute.";
  return shownError(error, "Not sent. Check your connection.");
}
