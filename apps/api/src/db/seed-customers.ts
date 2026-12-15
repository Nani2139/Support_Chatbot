import { closeDb } from "./client.js";
import { seedCustomers } from "./seed.js";

const slug = readOrgSlug(process.argv.slice(2));
if (!slug) {
  console.error("Usage: pnpm seed:customers --org <slug>");
  process.exit(1);
}

try {
  const result = await seedCustomers(slug);
  console.log(`org ${result.slug}`);
  console.log(
    `customers=${result.customers} created=${result.created} skipped=${result.skipped} orders=${result.orders}`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await closeDb();
}

function readOrgSlug(argv: string[]): string {
  const flag = argv.indexOf("--org");
  const value = flag >= 0 ? argv[flag + 1] : argv.find((arg) => !arg.startsWith("-"));
  return value?.trim().toLowerCase() ?? "";
}
