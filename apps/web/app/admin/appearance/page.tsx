"use client";

import { useEffect, useState } from "react";
import { api } from "../../../lib/api";
import { shownError } from "../../../lib/errors";
import { brandFor } from "../../../lib/demo";
import { defaultAppearance, loadAppearance, loadStaff, paintAppearance, saveAppearance, storeColors, type Appearance, type StoreColors } from "../../../lib/session";

export default function AppearancePage() {
  const [slug, setSlug] = useState("");
  const [appearance, setAppearance] = useState<Appearance | null>(null);
  const [saved, setSaved] = useState("");
  const [logoKey, setLogoKey] = useState(0);
  const [storeName, setStoreName] = useState("");

  useEffect(() => {
    const staff = loadStaff();
    if (!staff) return;
    setSlug(staff.orgSlug);
    void api<{ name: string; appearance: StoreColors | null }>(`/v1/public/orgs/${staff.orgSlug}`)
      .then((org) => {
        setStoreName(org.name);
        const local = loadAppearance(staff.orgSlug);
        const next = org.appearance
          ? { ...paintAppearance(staff.orgSlug, org.name, org.appearance), assistantName: local.assistantName, greeting: local.greeting, tone: local.tone }
          : { ...local, companyName: org.name };
        setAppearance(next);
      })
      .catch(() => setAppearance(loadAppearance(staff.orgSlug)));
  }, []);

  if (!appearance) return <p className="hint">Loading…</p>;

  function update(patch: Partial<Appearance>) {
    setAppearance((current) => current ? { ...current, ...patch } : current);
  }

  async function persist(next: Appearance, note: string) {
    const staff = loadStaff();
    if (!staff) return;
    try {
      const saved = await api<StoreColors>("/v1/org/appearance", {
        method: "PUT",
        token: staff.token,
        body: storeColors(next),
      });
      const painted = { ...next, ...saved, companyName: storeName || next.companyName };
      setAppearance(painted);
      saveAppearance(slug, painted);
      setSaved(note);
    } catch (cause) {
      setSaved(shownError(cause, "Could not save these preferences."));
    }
  }

  function resetPreferences() {
    const next = { ...defaultAppearance(slug), companyName: storeName || brandFor(slug).name, logoDataUrl: null };
    setAppearance(next);
    setLogoKey((value) => value + 1);
    void persist(next, "Reset to the organization defaults.");
  }

  const companyName = storeName || brandFor(slug).name;

  return (
    <div className="assistant-grid">
      <section className="stack">
        <h1>Appearance</h1>
        <p className="hint">How customers see your chat.</p>
        <label>
          Company name
          <input value={companyName} readOnly />
        </label>
        <div className="logo-row">
          {appearance.logoDataUrl ? <img className="rail-logo" src={appearance.logoDataUrl} alt="" /> : null}
          <label className="ghost" style={{ width: "auto", padding: "8px 12px" }}>
            Change logo
            <input key={logoKey} hidden type="file" accept="image/png,image/jpeg" onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              const reader = new FileReader();
              reader.onload = () => update({ logoDataUrl: typeof reader.result === "string" ? reader.result : null });
              reader.readAsDataURL(file);
            }} />
          </label>
        </div>
        <fieldset>
          <legend>Theme</legend>
          <label><input type="radio" name="theme" checked={appearance.theme === "light"} onChange={() => update({ theme: "light" })} /> Light</label>
          <label><input type="radio" name="theme" checked={appearance.theme === "dark"} onChange={() => update({ theme: "dark" })} /> Dark</label>
        </fieldset>
        <label>Main color<input className="color-bar" type="color" value={appearance.mainColor} onChange={(event) => update({ mainColor: event.target.value })} /></label>
        <label>Highlight color<input className="color-bar" type="color" value={appearance.highlightColor} onChange={(event) => update({ highlightColor: event.target.value })} /></label>
        <p className="hint">Text color adjusts automatically so it stays readable.</p>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="primary" type="button" onClick={() => void persist({ ...appearance, companyName }, "Saved.")}>Save changes</button>
          <button className="ghost" type="button" onClick={resetPreferences}>Reset</button>
        </div>
        {saved ? <p className="hint">{saved}</p> : null}
      </section>
      <aside className="try-panel">
        <h2>Preview</h2>
        <div className="preview" style={{ background: appearance.theme === "dark" ? "#151923" : "white", color: appearance.theme === "dark" ? "white" : "var(--ink)" }}>
          <header style={{ background: appearance.mainColor }}>
            <strong style={{ color: appearance.highlightColor }}>{companyName}</strong>
          </header>
          <div className="body">
            <p>{appearance.greeting || "Hi, I can help with billing, appointments and lab tests."}</p>
            <p className="user-bubble" style={{ background: appearance.mainColor }}>How early should I apply for cashless approval?</p>
            <p>At least 48 hours before. <span className="cite-chip" style={{ background: appearance.highlightColor, color: "#1c2340" }}>S1</span></p>
          </div>
        </div>
      </aside>
    </div>
  );
}
