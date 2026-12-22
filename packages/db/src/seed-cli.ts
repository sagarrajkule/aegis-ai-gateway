import { migrate } from "./migrate.js";
import { createPool } from "./pool.js";
import { seedDemoData } from "./seed.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const db = createPool(url, { max: 1, applicationName: "aegis-seed" });
try {
  await migrate(db);
  const res = await seedDemoData(db);
  console.log(
    res.seeded
      ? `Seeded ${res.keys} demo keys and ${res.logs} request logs (tenant "demo")`
      : "Demo data already present; nothing to do",
  );
} finally {
  await db.end();
}
