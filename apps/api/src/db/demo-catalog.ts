export const DEMO_PASSWORD = "demo-password";

export interface DemoOrder {
  orderNumber: string;
  status: "placed" | "processing" | "shipped" | "delivered" | "cancelled" | "returned";
}

export interface DemoCustomer {
  email: string;
  name: string;
  orders?: readonly DemoOrder[];
}

/** Named demo customers by store slug. These records have no orders. */
const demoCustomersBySlug: Readonly<Record<string, readonly DemoCustomer[]>> = {
  agentik: [
    { email: "arjun@agentik.com", name: "Arjun Rao" },
    { email: "neha@agentik.com", name: "Neha Sharma" },
    { email: "kiran@agentik.com", name: "Kiran Das" },
  ],
  "nova-care": [
    { email: "priya@novacare.test", name: "Priya Nair" },
    { email: "rahul@novacare.test", name: "Rahul Verma" },
    { email: "sana@novacare.test", name: "Sana Sheikh" },
  ],
};

export function demoCustomersFor(slug: string): readonly DemoCustomer[] {
  return demoCustomersBySlug[slug] ?? [];
}

export interface DemoOrg {
  slug: string;
  name: string;
  widgetKey: string;
  identitySecret: string;
  adminEmail: string;
  memberEmail: string;
  knowledgeBase: string;
  instructions: string;
  starters: readonly string[];
  customers: readonly DemoCustomer[];
}

/** Stores are created from the organization form. Nothing is seeded. */
export const demoOrgs: readonly DemoOrg[] = [];
