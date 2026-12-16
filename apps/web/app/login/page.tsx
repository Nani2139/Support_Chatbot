"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { ServerWakeBanner } from "../../components/server-wake";
import { api } from "../../lib/api";
import { DEMO_PASSWORD } from "../../lib/demo";
import { shownError } from "../../lib/errors";
import { saveStaff } from "../../lib/session";

interface StaffLogin {
  token?: string;
  user?: { email: string; role: string; orgSlug: string };
  organizations?: { slug: string; name: string }[];
}

const DEMO_LOGINS = [
  { slug: "agentik", name: "Agentik", adminEmail: "admin@agentik.test", customerEmail: "arjun@agentik.com" },
  { slug: "nova-care", name: "Nova Care", adminEmail: "admin@novacare.test", customerEmail: "priya@novacare.test" },
] as const;

function demoFlagFromEnv(): boolean {
  return process.env.NEXT_PUBLIC_DEMO_MODE === "true";
}

export default function LoginPage() {
  return (
    <Suspense fallback={<main className="signin"><section className="card"><h1>Team sign in</h1><p className="hint">Opening sign in…</p></section></main>}>
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [orgSlug, setOrgSlug] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [guestOrg, setGuestOrg] = useState("");
  const [organizations, setOrganizations] = useState<{ slug: string; name: string }[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState(demoFlagFromEnv);

  useEffect(() => {
    const fromWindow = new URLSearchParams(window.location.search).get("org")?.trim() ?? "";
    const org = params.get("org")?.trim() || fromWindow;
    if (!org) return;
    setOrgSlug(org);
    setGuestOrg(org);
    document.title = org;
    void api<{ name: string }>(`/v1/public/orgs/${org}`)
      .then((pub) => {
        if (pub.name) document.title = pub.name;
      })
      .catch(() => undefined);
  }, [params]);

  useEffect(() => {
    if (demoFlagFromEnv()) return;
    let cancelled = false;
    void api<{ enabled: boolean }>("/v1/public/demo")
      .then((flag) => {
        if (!cancelled) setDemo(flag.enabled === true);
      })
      .catch(() => {
        if (!cancelled) setDemo(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function signIn(next?: { email: string; password: string; orgSlug?: string }) {
    const loginEmail = next?.email ?? email;
    const loginPassword = next?.password ?? password;
    const loginOrg = next?.orgSlug ?? orgSlug.trim();
    setBusy(true);
    setError("");
    try {
      const signed = await api<StaffLogin>("/v1/auth/login", {
        body: {
          email: loginEmail,
          password: loginPassword,
          ...(loginOrg ? { orgSlug: loginOrg } : {}),
        },
      });
      if (signed.organizations && signed.organizations.length > 1 && !signed.token) {
        setEmail(loginEmail);
        setPassword(loginPassword);
        setOrganizations(signed.organizations);
        return;
      }
      if (!signed.token || !signed.user) throw new Error("Could not sign in");
      const pub = await api<{ name: string }>(`/v1/public/orgs/${signed.user.orgSlug}`);
      saveStaff({
        token: signed.token,
        orgSlug: signed.user.orgSlug,
        orgName: pub.name,
        email: signed.user.email,
        role: signed.user.role,
      });
      if (pub.name) document.title = pub.name;
      router.push("/admin/inbox");
    } catch (cause) {
      setError(shownError(cause, "That organization, email or password doesn't match."));
    } finally {
      setBusy(false);
    }
  }

  function fillAdmin(slug: string, adminEmail: string) {
    setOrgSlug(slug);
    setGuestOrg(slug);
    setEmail(adminEmail);
    setPassword(DEMO_PASSWORD);
    setError("");
  }

  return (
    <main className="signin">
      <ServerWakeBanner />
      <section className="card">
        <h1>Team sign in</h1>
        <form className="stack" onSubmit={(event) => { event.preventDefault(); void signIn(); }}>
          <label>
            Organization
            <input value={orgSlug} placeholder="agentik" onChange={(event) => setOrgSlug(event.target.value)} />
          </label>
          <label>
            Email
            <input value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="username" />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" />
          </label>
          <button className="primary" type="submit" disabled={busy || email.trim() === "" || password === ""}>Sign in</button>
          {organizations.length > 1 ? (
            <div className="stack">
              <p className="hint">Choose an organization</p>
              {organizations.map((org) => (
                <button key={org.slug} className="ghost" type="button" onClick={() => void signIn({ email, password, orgSlug: org.slug })}>
                  {org.name}
                </button>
              ))}
            </div>
          ) : null}
          {error ? <p className="banner error">{error}</p> : null}
        </form>
      </section>
      {demo ? (
        <section className="card stack">
          <h1>Demo logins</h1>
          <p className="hint">Shared password: {DEMO_PASSWORD}. Admin buttons fill this form. Customer buttons open that organization's sign-in.</p>
          {DEMO_LOGINS.map((org) => (
            <div key={org.slug} className="stack">
              <p className="hint">{org.name}</p>
              <button className="ghost" type="button" onClick={() => fillAdmin(org.slug, org.adminEmail)}>
                {org.name} admin
              </button>
              <button className="ghost" type="button" onClick={() => router.push(`/${org.slug}/login?email=${encodeURIComponent(org.customerEmail)}`)}>
                {org.name} customer
              </button>
            </div>
          ))}
        </section>
      ) : null}
      <section className="card stack">
        <h1>Customer chat</h1>
        <p className="hint">Open an organization as a guest. Named customers sign in on that organization's own page.</p>
        <label>
          Organization
          <input value={guestOrg} placeholder="nova-care" onChange={(event) => setGuestOrg(event.target.value)} />
        </label>
        <button className="primary" type="button" disabled={guestOrg.trim() === ""} onClick={() => router.push(`/${guestOrg.trim()}`)}>Open guest chat</button>
      </section>
    </main>
  );
}
