import { loadLocalEnv } from "../config/load-local-env.js";
import { closeDb } from "./client.js";
import { DEMO_PASSWORD } from "./demo-catalog.js";
import { seedDemo } from "./seed.js";

loadLocalEnv();

try {
  const seeded = await seedDemo();
  for (const org of seeded) {
    const orders = org.customers.reduce((count, customer) => count + customer.orders.length, 0);
    console.log(
      `seeded ${org.slug} customers=${org.customers.length} orders=${orders} admin=${org.adminEmail}`,
    );
  }
  console.log(`demo password=${DEMO_PASSWORD}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await closeDb();
}
