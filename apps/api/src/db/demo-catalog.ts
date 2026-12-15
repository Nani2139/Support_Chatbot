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

/** Named demo customers by store slug. */
const demoCustomersBySlug: Readonly<Record<string, readonly DemoCustomer[]>> = {
  agentik: [
    {
      email: "arjun@agentik.com",
      name: "Arjun Rao",
      orders: [
        { orderNumber: "AEG-1041", status: "delivered" },
        { orderNumber: "AEG-1058", status: "processing" },
      ],
    },
    {
      email: "neha@agentik.com",
      name: "Neha Sharma",
      orders: [{ orderNumber: "AEG-1062", status: "shipped" }],
    },
    {
      email: "kiran@agentik.com",
      name: "Kiran Das",
      orders: [
        { orderNumber: "AEG-1071", status: "shipped" },
        { orderNumber: "AEG-1033", status: "cancelled" },
      ],
    },
  ],
  "nova-care": [
    {
      email: "priya@novacare.test",
      name: "Priya Nair",
      orders: [
        { orderNumber: "NVC-1041", status: "delivered" },
        { orderNumber: "NVC-1058", status: "processing" },
      ],
    },
    {
      email: "rahul@novacare.test",
      name: "Rahul Verma",
      orders: [{ orderNumber: "NVC-1062", status: "shipped" }],
    },
    {
      email: "sana@novacare.test",
      name: "Sana Sheikh",
      orders: [
        { orderNumber: "NVC-1071", status: "shipped" },
        { orderNumber: "NVC-1033", status: "cancelled" },
      ],
    },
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

const agentikCustomers = demoCustomersFor("agentik");
const novaCareCustomers = demoCustomersFor("nova-care");

/**
 * Agentik and Nova Care are the product demos.
 * shopsetu and swadesh-threads are the two stores the isolation scripts compare.
 */
export const demoOrgs: readonly DemoOrg[] = [
  {
    slug: "agentik",
    name: "Agentik",
    widgetKey: "wk_demo_agentik_seed_key",
    identitySecret: "agentik-demo-identity-secret-32",
    adminEmail: "admin@agentik.test",
    memberEmail: "member@agentik.test",
    knowledgeBase: "Help center",
    instructions: "You are the Agentik support agent. Answer from Agentik security policies. Never invent an order status.",
    starters: ["What is the incident response SLA?", "How do I enroll a hardware key?"],
    customers: agentikCustomers,
  },
  {
    slug: "nova-care",
    name: "Nova Care",
    widgetKey: "wk_demo_nova_care_seed_key",
    identitySecret: "nova-care-demo-identity-secret-32",
    adminEmail: "admin@novacare.test",
    memberEmail: "member@novacare.test",
    knowledgeBase: "Help center",
    instructions: "You are the Nova Care support agent. Answer from Nova Care clinic policies. Never invent an appointment.",
    starters: ["How do I reschedule an appointment?", "What does prior authorization cover?"],
    customers: novaCareCustomers,
  },
  {
    slug: "shopsetu",
    name: "ShopSetu",
    widgetKey: "wk_demo_shopsetu_seed_key",
    identitySecret: "shopsetu-demo-identity-secret-32",
    adminEmail: "admin@shopsetu.test",
    memberEmail: "member@shopsetu.test",
    knowledgeBase: "Help center",
    instructions: "ShopSetu accepts unopened electronics returns for 7 days. The return window code is SS-RETURN-7.",
    starters: ["What is the return window?"],
    customers: [
      {
        email: "ravi@shopsetu.test",
        name: "Ravi Kumar",
        orders: [{ orderNumber: "SS-10001", status: "shipped" }],
      },
    ],
  },
  {
    slug: "swadesh-threads",
    name: "Swadesh Threads",
    widgetKey: "wk_demo_swadesh_threads_seed_key",
    identitySecret: "swadesh-threads-demo-identity-secret-32",
    adminEmail: "admin@swadesh.test",
    memberEmail: "member@swadesh.test",
    knowledgeBase: "Help center",
    instructions: "Swadesh Threads exchanges unworn garments within 15 days. The exchange code is SWT-EXCHANGE-15.",
    starters: ["How long is the exchange window?"],
    customers: [
      {
        email: "ananya@swadesh.test",
        name: "Ananya Iyer",
        orders: [{ orderNumber: "SWT-20001", status: "delivered" }],
      },
    ],
  },
];
