import 'dotenv/config';
import { createDatabase } from '../apps/api/src/db.js';
import { seedDatabase } from '../apps/api/src/seed.js';

async function main() {
  const datasetDir = process.env.TWIGGY_DATASET_DIR || process.argv[2];
  const db = await createDatabase();
  try {
    const result = await seedDatabase(db, datasetDir);
    console.log(
      `Seeded Twiggy DB (${db.mode}): ${result.restaurants} restaurants, ${result.dishes} dishes, ${result.flaggedDescriptions} prompt-injection descriptions sanitized/flagged.`,
    );
  } finally {
    await db.close();
  }
}

void main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
