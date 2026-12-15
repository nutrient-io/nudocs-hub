import { defineConfig } from "drizzle-kit";

// `pnpm db:generate` only diffs the schema against the checked-in snapshots;
// it does not connect to a database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
