export const DEMO_PASSWORD = "demo-password";

export interface Brand {
  slug: string;
  name: string;
  shortName: string;
  tagline: string;
  widgetKey: string;
  adminEmail: string;
  memberEmail: string;
  customerEmail: string;
  customerName: string;
  rail: string;
  accent: string;
  greeting: string;
}

export const demoOrgs: readonly Brand[] = [];

export function brandFor(slug: string): Brand {
  return demoOrgs.find((org) => org.slug === slug) ?? {
    slug,
    name: slug,
    shortName: slug,
    tagline: "Orders and policies",
    widgetKey: "",
    adminEmail: "",
    memberEmail: "",
    customerEmail: "",
    customerName: "",
    rail: "#1e2b86",
    accent: "#f5c400",
    greeting: "Hi, I can help with orders and policies.",
  };
}
