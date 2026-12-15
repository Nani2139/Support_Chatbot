"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "../../lib/api";
import { shownError } from "../../lib/errors";
import { saveStaff } from "../../lib/session";

interface StaffLogin {
  token?: string;
  user?: { email: string; role: string; orgSlug: string };
  organizations?: { slug: string; name: string }[];
}

export default function LoginPage() {
  const router = useRouter();
  const [orgSlug, setOrgSlug] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [store, setStore] = useState("");
  const [organizations, setOrganizations] = useState<{ slug: string; name: string }[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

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
      router.push("/admin/inbox");
    } catch (cause) {
      setError(shownError(cause, "That organization, email or password doesn't match."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <section className="card">
        <h1>Team sign in</h1>
        <form className="stack" onSubmit={(event) => { event.preventDefault(); void signIn(); }}>
          <label>
            Organization
            <input value={orgSlug} placeholder="novacare" onChange={(event) => setOrgSlug(event.target.value)} />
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
              <p className="hint">Choose a workspace</p>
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
      <section className="card stack">
        <h1>Customer chat</h1>
        <p className="hint">Open a store as a guest. Named customers sign in on that store's own page.</p>
        <label>
          Store
          <input value={store} placeholder="agentik" onChange={(event) => setStore(event.target.value)} />
        </label>
        <button className="primary" type="button" disabled={store.trim() === ""} onClick={() => router.push(`/${store.trim()}`)}>Open guest chat</button>
      </section>
    </main>
  );
}
