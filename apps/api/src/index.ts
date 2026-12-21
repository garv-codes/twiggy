import 'dotenv/config';
import { createDatabase } from './db.js';
import { seedDatabase } from './seed.js';
import { createApiApp } from './server.js';
import { startOrderSimulator } from './simulator.js';

export * from './db.js';
export * from './seed.js';
export * from './auth.js';
export * from './simulator.js';
export * from './services/commerce.js';
export * from './agent.js';
export * from './server.js';

async function main() {
  const port = Number(process.env.API_PORT ?? process.env.PORT ?? 4000);
  const db = await createDatabase();

  // Auto-seed if restaurants table is empty (first-run convenience)
  const existing = await db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM restaurants');
  if (Number(existing.rows[0]?.count ?? 0) === 0) {
    const counts = await seedDatabase(db);
    console.log(
      `[api] auto-seeded ${counts.restaurants} restaurants, ${counts.dishes} dishes (${counts.flaggedDescriptions} flagged descriptions sanitized)`,
    );
  }

  const app = createApiApp(db);
  const stopSim = startOrderSimulator(db);

  const server = app.listen(port, () => {
    console.log(`[api] Twiggy Commerce API listening on http://localhost:${port} (db=${db.mode})`);
  });

  const shutdown = async () => {
    stopSim();
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('src/index.ts') ||
    process.argv[1].endsWith('src\\index.ts') ||
    process.argv[1].endsWith('dist/index.js') ||
    process.argv[1].endsWith('dist\\index.js'));

if (isEntrypoint) {
  void main();
}
