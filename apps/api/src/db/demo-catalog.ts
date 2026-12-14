export const DEMO_PASSWORD = "demo-password";

export interface DemoOrder {
  orderNumber: string;
  status: "placed" | "processing" | "shipped" | "delivered" | "cancelled" | "returned";
}

export interface DemoCustomer {
  email: string;
  name: string;
  orders: readonly DemoOrder[];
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
  customers: readonly DemoCustomer[];
}

export const demoOrgs: readonly DemoOrg[] = [
  {
    slug: "shopsetu",
    name: "ShopSetu",
    widgetKey: "wk_shopsetu_demo",
    identitySecret: "shopsetu-identity-demo",
    adminEmail: "admin@shopsetu.test",
    memberEmail: "member@shopsetu.test",
    knowledgeBase: "Help center",
    instructions: [
      "You are the ShopSetu support agent for consumer electronics.",
      "Be brief and direct.",
      "Return policy: unopened items can be returned within 7 days of delivery. Opened electronics are replaced only when they are defective.",
      "Never invent an order status. Use the order tools.",
      "If you cannot resolve the request, say you will escalate it.",
    ].join(" "),
    customers: [
      {
        email: "ravi@shopsetu.test",
        name: "Ravi Kumar",
        orders: [{ orderNumber: "SS-10001", status: "shipped" }],
      },
      {
        email: "meera@shopsetu.test",
        name: "Meera Iyer",
        orders: [{ orderNumber: "SS-10002", status: "processing" }],
      },
    ],
  },
  {
    slug: "swadesh-threads",
    name: "Swadesh Threads",
    widgetKey: "wk_swadesh_threads_demo",
    identitySecret: "swadesh-threads-identity-demo",
    adminEmail: "admin@swadesh.test",
    memberEmail: "member@swadesh.test",
    knowledgeBase: "Help center",
    instructions: [
      "You are the Swadesh Threads support agent for ethnic wear.",
      "Be warm and unhurried.",
      "Return policy: unworn items with tags can be exchanged within 15 days. Stitched or washed garments are final sale.",
      "Never invent an order status. Use the order tools.",
      "If you cannot resolve the request, say you will escalate it.",
    ].join(" "),
    customers: [
      {
        email: "ananya@swadesh.test",
        name: "Ananya Das",
        orders: [{ orderNumber: "SWT-20001", status: "delivered" }],
      },
      {
        email: "kabir@swadesh.test",
        name: "Kabir Shah",
        orders: [{ orderNumber: "SWT-20002", status: "shipped" }],
      },
    ],
  },
];
