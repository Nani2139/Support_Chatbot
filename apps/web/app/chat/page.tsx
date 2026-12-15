"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { loadCustomer } from "../../lib/session";

export default function ChatRedirect() {
  const router = useRouter();
  useEffect(() => {
    const customer = loadCustomer();
    router.replace(customer?.orgSlug ? `/${customer.orgSlug}` : "/login");
  }, [router]);
  return <main className="thread-col"><p className="hint">Loading…</p></main>;
}
