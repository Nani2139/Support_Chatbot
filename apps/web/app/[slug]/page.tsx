"use client";

import { useParams } from "next/navigation";
import { CustomerChat } from "../../components/customer-chat";

export default function StoreChatPage() {
  const params = useParams<{ slug: string }>();
  const slug = typeof params.slug === "string" ? params.slug : "";
  if (!slug) return <main className="thread-col"><p className="hint">Choose an organization to open chat.</p></main>;
  return <CustomerChat slug={slug} />;
}
