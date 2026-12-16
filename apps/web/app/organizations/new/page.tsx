"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api, uploadFile } from "../../../lib/api";
import { shownError } from "../../../lib/errors";
import { saveStaff } from "../../../lib/session";

const BRANDS = ["#0e746c", "#c23b4a", "#1b2740", "#7a4ea3"];

function slugFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

export default function NewOrganizationPage() {
  const router = useRouter();
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [brand, setBrand] = useState(BRANDS[0] ?? "#0e746c");
  const [logo, setLogo] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [setupKey, setSetupKey] = useState("");
  const [token, setToken] = useState("");
  const [createdSlug, setCreatedSlug] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const slug = slugFromName(name);

  useEffect(() => {
    document.title = name.trim() || "New organization";
  }, [name]);

  async function create() {
    setBusy(true);
    setError("");
    try {
      const created = await api<{ org: { slug: string; name: string } }>("/v1/orgs", {
        headers: { "x-platform-key": setupKey },
        body: { name, adminEmail: email, adminPassword: password },
      });
      const signed = await api<{ token: string; user: { email: string; role: string; orgSlug: string } }>("/v1/auth/login", {
        body: { orgSlug: created.org.slug, email, password },
      });
      saveStaff({
        token: signed.token,
        orgSlug: signed.user.orgSlug,
        orgName: created.org.name,
        email: signed.user.email,
        role: signed.user.role,
      });
      setToken(signed.token);
      setCreatedSlug(created.org.slug);
      await api("/v1/org/appearance", {
        method: "PUT",
        token: signed.token,
        body: {
          mainColor: brand,
          highlightColor: "#f5c400",
          theme: "light",
          logoDataUrl: logo && logo.length <= 700_000 ? logo : null,
        },
      }).catch(() => undefined);
      setStep(2);
    } catch (cause) {
      setError(shownError(cause, "Could not create the organization"));
    } finally {
      setBusy(false);
    }
  }

  async function addFile(file: File) {
    if (!token) return;
    setError("");
    try {
      const listed = await api<{ knowledgeBases: { id: string }[] }>("/v1/knowledge-bases", { token });
      const base = listed.knowledgeBases[0];
      if (!base) {
        setError("This organization has no document library yet.");
        return;
      }
      await uploadFile(token, base.id, file);
      router.push("/admin/documents");
    } catch (cause) {
      setError(shownError(cause, "Could not upload that file"));
    }
  }

  return (
    <main className="setup">
      <div className="steps" aria-label="Setup progress">
        {["Organization", "Admin account", "Get ready"].map((label, index) => (
          <div key={label}>
            <span className={index <= step ? "on" : ""} />
            <p className={index === step ? "current" : ""}>{label}</p>
          </div>
        ))}
      </div>
      <section className="setup-card stack">
        {step === 0 ? (
          <form className="stack" onSubmit={(event) => { event.preventDefault(); if (slug.length >= 2) setStep(1); }}>
            <h1>Create your organization</h1>
            <p className="hint">Customers will see this name and logo.</p>
            <div className="logo-row">
              {logo ? <img className="rail-logo" src={logo} alt="" /> : <LogoMark />}
              <label className="ghost" style={{ width: "auto", padding: "8px 12px" }}>
                Change logo
                <input hidden type="file" accept="image/png,image/jpeg" onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => setLogo(typeof reader.result === "string" ? reader.result : null);
                  reader.readAsDataURL(file);
                }} />
              </label>
            </div>
            <p className="hint">PNG or JPG, square</p>
            <label>Company name<input value={name} onChange={(event) => setName(event.target.value)} /></label>
            <label>
              Organization ID
              <input value={slug} readOnly />
            </label>
            <p className="hint">Used to sign in. Filled from the name.</p>
            <label>
              Brand color
              <span className="swatches">
                {BRANDS.map((color) => (
                  <button key={color} className={`swatch${brand === color ? " selected" : ""}`} type="button" style={{ background: color }} aria-label={color} onClick={() => setBrand(color)} />
                ))}
              </span>
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button className="primary" type="submit" disabled={slug.length < 2}>Continue</button>
            </div>
          </form>
        ) : null}
        {step === 1 ? (
          <form className="stack" onSubmit={(event) => { event.preventDefault(); void create(); }}>
            <h1>Create the admin account</h1>
            <p className="hint">This person manages documents and the assistant.</p>
            <label>Work email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
            <label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
            <p className="hint">At least 8 characters.</p>
            <label>Setup key<input value={setupKey} onChange={(event) => setSetupKey(event.target.value)} /></label>
            <p className="hint">Provided by whoever runs this platform.</p>
            {error ? <p className="banner error">{error}</p> : null}
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <button className="ghost" type="button" onClick={() => setStep(0)}>Back</button>
              <button className="primary" type="submit" disabled={busy || email.trim() === "" || password.length < 8 || setupKey.trim() === ""}>{busy ? "Creating…" : "Create organization"}</button>
            </div>
          </form>
        ) : null}
        {step === 2 ? (
          <div className="stack">
            <h1>{name || "Your organization"} is ready to set up</h1>
            <p className="hint">Start with a document so the assistant has answers.</p>
            <div className="card stack" style={{ borderColor: "var(--teal)" }}>
              <strong>1. Add your first document</strong>
              <div className="drop">
                <div>
                  <strong>Drop a PDF or TXT here</strong>
                  <p className="hint">Up to 5 MB</p>
                </div>
                <label className="primary" style={{ width: "auto" }}>
                  Choose files
                  <input hidden type="file" accept=".pdf,.txt,text/plain,application/pdf" onChange={(event) => { const file = event.target.files?.[0]; if (file) void addFile(file); }} />
                </label>
              </div>
            </div>
            <button className="ghost" type="button" onClick={() => router.push("/admin/assistant")}>2. Set up your assistant</button>
            <button className="ghost" type="button" onClick={() => router.push(`/${createdSlug}`)}>3. Try it, then share your chat link</button>
            {error ? <p className="banner error">{error}</p> : null}
            <button className="ghost" type="button" onClick={() => router.push("/admin/inbox")}>Skip for now</button>
          </div>
        ) : null}
      </section>
    </main>
  );
}

function LogoMark() {
  return (
    <svg className="rail-logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#0e746c" />
      <path d="M16 7v18M7 16h18" stroke="white" strokeWidth="3" />
    </svg>
  );
}
