"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../../lib/api";
import { brandFor } from "../../lib/demo";
import { clearStaff, colorsDiffer, loadAppearance, loadStaff, paintAppearance, saveAppearance, storeColors, type Appearance, type StaffSession, type StoreColors } from "../../lib/session";

const LINKS = [
  { href: "/admin/inbox", label: "Inbox" },
  { href: "/admin/documents", label: "Documents" },
  { href: "/admin/assistant", label: "Assistant" },
  { href: "/admin/appearance", label: "Appearance" },
];

export default function AdminLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [staff, setStaff] = useState<StaffSession | null | undefined>(undefined);
  const [appearance, setAppearance] = useState<Appearance | null>(null);
  const [storeName, setStoreName] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const session = loadStaff();
    setStaff(session);
    if (!session) return;
    setStoreName(session.orgName);
    if (session.orgName) document.title = session.orgName;
    let cancelled = false;
    void (async () => {
      const org = await api<{ name: string; appearance: StoreColors | null }>(`/v1/public/orgs/${session.orgSlug}`);
      if (cancelled) return;
      setStoreName(org.name);
      if (org.name) document.title = org.name;
      let colors = org.appearance;
      const local = loadAppearance(session.orgSlug);
      if (!colors && session.role === "admin" && colorsDiffer(session.orgSlug, local)) {
        colors = await api<StoreColors>("/v1/org/appearance", {
          method: "PUT",
          token: session.token,
          body: storeColors(local),
        });
      }
      if (cancelled) return;
      const next = colors
        ? { ...paintAppearance(session.orgSlug, org.name, colors), assistantName: local.assistantName, greeting: local.greeting, tone: local.tone }
        : { ...local, companyName: org.name };
      saveAppearance(session.orgSlug, next);
      setAppearance(next);
    })().catch(() => {
      if (!cancelled) setAppearance(loadAppearance(session.orgSlug));
    });
    const refresh = () => setAppearance(loadAppearance(session.orgSlug));
    window.addEventListener("support-agent-appearance", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("support-agent-appearance", refresh);
    };
  }, []);

  if (staff === undefined) return <main className="admin-main"><p className="hint">Loading…</p></main>;
  if (!staff) {
    return <main className="admin-main"><p>Sign in to the team console.</p><Link href="/login">Team sign in</Link></main>;
  }

  const brand = brandFor(staff.orgSlug);
  if (!appearance) return <main className="admin-main"><p className="hint">Loading…</p></main>;

  return (
    <div className="admin" style={{ ["--navy" as string]: appearance.mainColor, ["--gold" as string]: appearance.highlightColor }}>
      <aside className={`admin-rail${open ? " open" : ""}`}>
        <div className="brand-mark">
          {appearance.logoDataUrl ? <img className="rail-logo" src={appearance.logoDataUrl} alt="" /> : <LogoMark />}
          <span>{storeName || brand.name}</span>
        </div>
        {LINKS.map((link) => (
          <Link key={link.href} className={`nav-link${pathname === link.href ? " active" : ""}`} href={link.href} onClick={() => setOpen(false)}>
            {link.label}
          </Link>
        ))}
        <div className="rail-foot">
          <p>{staff.role === "admin" ? "Admin" : "Member"}</p>
          <button className="rail-logout" type="button" onClick={() => { clearStaff(); setOpen(false); router.push("/login"); }}>Log out</button>
        </div>
      </aside>
      <div className="admin-main">
        <button className="ghost menu-button" type="button" onClick={() => setOpen((value) => !value)}>Menu</button>
        {children}
      </div>
    </div>
  );
}

function LogoMark() {
  return (
    <svg className="rail-logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="currentColor" />
      <path d="M16 7v18M7 16h18" stroke="white" strokeWidth="3" />
    </svg>
  );
}
