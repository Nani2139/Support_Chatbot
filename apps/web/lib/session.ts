import { brandFor } from "./demo";

export interface StaffSession {
  token: string;
  orgSlug: string;
  orgName: string;
  email: string;
  role: string;
}

export interface CustomerSession {
  token: string;
  orgSlug: string;
  orgName: string;
  email: string;
  name: string;
  guest: boolean;
}

export interface Appearance {
  companyName: string;
  assistantName: string;
  greeting: string;
  subtitle?: string;
  tone: string;
  mainColor: string;
  highlightColor: string;
  theme: "light" | "dark";
  logoDataUrl: string | null;
}

export interface SavedChat {
  id: string;
  title: string;
  preview: string;
  status: "open" | "escalated" | "closed";
}

const STAFF_KEY = "support-agent-staff";
const CUSTOMER_KEY = "support-agent-customer";

export function saveStaff(session: StaffSession): void {
  sessionStorage.setItem(STAFF_KEY, JSON.stringify(session));
}

export function loadStaff(): StaffSession | null {
  return read(STAFF_KEY);
}

export function saveCustomer(session: CustomerSession): void {
  sessionStorage.setItem(CUSTOMER_KEY, JSON.stringify(session));
}

export function clearStaff(): void {
  sessionStorage.removeItem(STAFF_KEY);
}

export function clearCustomer(): void {
  sessionStorage.removeItem(CUSTOMER_KEY);
}

export function loadCustomer(): CustomerSession | null {
  const session = read<CustomerSession>(CUSTOMER_KEY);
  if (!session) return null;
  return { ...session, guest: session.guest === true, email: session.email ?? "", name: session.name || "Guest" };
}

export function defaultAppearance(slug: string): Appearance {
  const brand = brandFor(slug);
  return {
    companyName: brand.name,
    assistantName: brand.shortName,
    greeting: brand.greeting,
    tone: "Friendly and brief",
    mainColor: brand.rail,
    highlightColor: brand.accent,
    theme: "light",
    logoDataUrl: null,
  };
}

export interface StoreColors {
  mainColor: string;
  highlightColor: string;
  theme: "light" | "dark";
  logoDataUrl: string | null;
}

export function paintAppearance(slug: string, name: string, colors: StoreColors | null | undefined): Appearance {
  const base = defaultAppearance(slug);
  return {
    ...base,
    companyName: name || base.companyName,
    mainColor: colors?.mainColor || base.mainColor,
    highlightColor: colors?.highlightColor || base.highlightColor,
    theme: colors?.theme === "dark" ? "dark" : colors ? "light" : base.theme,
    logoDataUrl: colors?.logoDataUrl ?? null,
  };
}

export function storeColors(appearance: Appearance): StoreColors {
  return {
    mainColor: appearance.mainColor,
    highlightColor: appearance.highlightColor,
    theme: appearance.theme,
    logoDataUrl: appearance.logoDataUrl && appearance.logoDataUrl.length <= 700_000 ? appearance.logoDataUrl : null,
  };
}

export function colorsDiffer(slug: string, appearance: Appearance): boolean {
  const base = defaultAppearance(slug);
  return appearance.mainColor.toLowerCase() !== base.mainColor.toLowerCase()
    || appearance.highlightColor.toLowerCase() !== base.highlightColor.toLowerCase()
    || appearance.theme !== base.theme
    || Boolean(appearance.logoDataUrl);
}

export function loadAppearance(slug: string): Appearance {
  const stored = read<Appearance>(appearanceKey(slug));
  return stored ? { ...defaultAppearance(slug), ...stored } : defaultAppearance(slug);
}

export function saveAppearance(slug: string, appearance: Appearance): void {
  localStorage.setItem(appearanceKey(slug), JSON.stringify(appearance));
  window.dispatchEvent(new Event("support-agent-appearance"));
}

export function loadChats(session: CustomerSession): SavedChat[] {
  const stored = read<SavedChat[]>(chatKey(session));
  return Array.isArray(stored) ? stored : [];
}

export function saveChats(session: CustomerSession, chats: SavedChat[]): void {
  sessionStorage.setItem(chatKey(session), JSON.stringify(chats));
}

function appearanceKey(slug: string): string {
  return `support-agent-appearance:${slug}`;
}

function chatKey(session: CustomerSession): string {
  return `support-agent-chats:${session.orgSlug}:${session.email || "guest"}`;
}

function read<T>(key: string): T | null {
  if (typeof window === "undefined") return null;
  const raw = sessionStorage.getItem(key) ?? localStorage.getItem(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
