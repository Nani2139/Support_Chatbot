"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { ServerWakeBanner } from "../../../components/server-wake";
import { ApiError, api } from "../../../lib/api";
import { DEMO_PASSWORD } from "../../../lib/demo";
import { shownError } from "../../../lib/errors";
import { loadCustomer, saveCustomer } from "../../../lib/session";

interface CustomerLogin {
  token: string;
  orgSlug: string;
  orgName: string;
  customer: { name: string; email: string };
}

interface PublicOrg {
  name: string;
  appearance?: {
    mainColor: string;
    highlightColor: string;
    theme: "light" | "dark";
    logoDataUrl: string | null;
  } | null;
}

export default function CustomerLoginPage() {
  return (
    <Suspense fallback={<main className="signin-single"><section className="card"><h1>Sign in</h1><p className="hint">Opening sign in…</p></section></main>}>
      <CustomerLoginForm />
    </Suspense>
  );
}

function CustomerLoginForm() {
  const params = useParams<{ slug: string }>();
  const search = useSearchParams();
  const slug = typeof params.slug === "string" ? params.slug : "";
  const router = useRouter();
  const [orgName, setOrgName] = useState("");
  const [brand, setBrand] = useState("#0e746c");
  const [logo, setLogo] = useState<string | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [missing, setMissing] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!slug) return;
    const existing = loadCustomer();
    if (existing && existing.orgSlug === slug && !existing.guest) {
      router.replace(`/${slug}`);
      return;
    }
    const prefilled = search.get("email")?.trim() ?? "";
    if (prefilled) {
      setEmail(prefilled);
      setPassword(DEMO_PASSWORD);
    }
    let cancelled = false;
    let timer = 0;
    let attempt = 0;
    async function loadOrg(): Promise<void> {
      try {
        const org = await api<PublicOrg>(`/v1/public/orgs/${slug}`);
        if (cancelled) return;
        setMissing(false);
        setOrgName(org.name);
        if (org.name) document.title = org.name;
        if (org.appearance?.mainColor) setBrand(org.appearance.mainColor);
        setLogo(org.appearance?.logoDataUrl ?? null);
        setTheme(org.appearance?.theme === "dark" ? "dark" : "light");
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ApiError && cause.status === 404) {
          setMissing(true);
          return;
        }
        const delay = Math.min(8_000, 1_000 * 2 ** attempt);
        attempt += 1;
        timer = window.setTimeout(() => {
          void loadOrg();
        }, delay);
      }
    }
    void loadOrg();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [slug, router, search]);

  async function signIn() {
    setBusy(true);
    setError("");
    try {
      const signed = await api<CustomerLogin>("/v1/auth/customer-login", {
        body: { orgSlug: slug, email, password },
      });
      saveCustomer({
        token: signed.token,
        orgSlug: signed.orgSlug,
        orgName: signed.orgName,
        email: signed.customer.email,
        name: signed.customer.name,
        guest: false,
      });
      router.push(`/${slug}`);
    } catch (cause) {
      setError(shownError(cause, "Could not sign in"));
    } finally {
      setBusy(false);
    }
  }

  if (!slug || missing) {
    return (
      <main className="signin-single">
        <section className="card">
          <h1>Organization not found</h1>
        </section>
      </main>
    );
  }

  return (
    <main className={`signin-single${theme === "dark" ? " theme-dark" : ""}`} style={{ ["--navy" as string]: brand, ["--teal" as string]: brand }}>
      <ServerWakeBanner />
      <section className="card">
        {logo ? <img className="rail-logo" src={logo} alt="" /> : null}
        <h1>{orgName || "Sign in"}</h1>
        <p className="hint">Customer sign in</p>
        <form className="stack" onSubmit={(event) => { event.preventDefault(); void signIn(); }}>
          <label>
            Email
            <input value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="username" />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" />
          </label>
          <button className="primary" type="submit" disabled={busy || email.trim() === "" || password === ""}>Sign in</button>
          {error ? <p className="banner error">{error}</p> : null}
        </form>
        <p className="hint" style={{ marginTop: 16 }}>
          <Link href={`/${slug}`}>Back to chat</Link>
        </p>
      </section>
    </main>
  );
}
