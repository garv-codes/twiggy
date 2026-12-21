import fs from 'node:fs';
import path from 'node:path';
import { sanitizeUntrustedText } from '@twiggy/shared';
import type { Database } from './db.js';

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export function resolveDatasetDir(customDir?: string): string {
  const candidates = [
    customDir,
    process.env.TWIGGY_DATASET_DIR,
    path.resolve(process.cwd(), 'data/raw/twiggy_genie_v1'),
    path.resolve(process.cwd(), '../../data/raw/twiggy_genie_v1'),
  ].filter(Boolean) as string[];

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'restaurants.json')) &&
      fs.existsSync(path.join(dir, 'dishes.json'))
    ) {
      return dir;
    }
  }
  throw new Error(
    `Could not locate Twiggy dataset (restaurants.json, dishes.json). Checked: ${candidates.join(', ')}`,
  );
}

export async function seedDatabase(
  db: Database,
  customDatasetDir?: string,
): Promise<{ restaurants: number; dishes: number; flaggedDescriptions: number }> {
  const datasetDir = resolveDatasetDir(customDatasetDir);
  const restaurants: RawRestaurant[] = JSON.parse(
    fs.readFileSync(path.join(datasetDir, 'restaurants.json'), 'utf8'),
  );
  const dishes: RawDish[] = JSON.parse(
    fs.readFileSync(path.join(datasetDir, 'dishes.json'), 'utf8'),
  );

  let flaggedDescriptions = 0;

  for (const r of restaurants) {
    const { sanitized, flagged } = sanitizeUntrustedText(r.description);
    if (flagged) flaggedDescriptions++;
    await db.query(
      `INSERT INTO restaurants (
        id, name, city, cuisine, description_raw, description_sanitized,
        description_flagged, lat, lng, rating, open_hours, is_open, price_band
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        city = EXCLUDED.city,
        cuisine = EXCLUDED.cuisine,
        description_raw = EXCLUDED.description_raw,
        description_sanitized = EXCLUDED.description_sanitized,
        description_flagged = EXCLUDED.description_flagged,
        lat = EXCLUDED.lat,
        lng = EXCLUDED.lng,
        rating = EXCLUDED.rating,
        open_hours = EXCLUDED.open_hours,
        is_open = EXCLUDED.is_open,
        price_band = EXCLUDED.price_band`,
      [
        r.id,
        r.name,
        r.city,
        r.cuisine,
        r.description,
        sanitized,
        flagged,
        r.lat,
        r.lng,
        r.rating,
        r.open_hours,
        r.is_open,
        r.price_band,
      ],
    );
  }

  // Batch dishes insert in chunks of 100 for speed on both PGlite and remote pg
  const chunkSize = 100;
  for (let i = 0; i < dishes.length; i += chunkSize) {
    const chunk = dishes.slice(i, i + chunkSize);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    chunk.forEach((d, idx) => {
      const base = idx * 10;
      placeholders.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7}::jsonb,$${base + 8},$${base + 9},$${base + 10})`,
      );
      values.push(
        d.id,
        d.restaurant_id,
        d.name,
        d.veg_type,
        d.jain_friendly,
        d.spice_level,
        JSON.stringify(d.allergens ?? []),
        d.price,
        d.prep_minutes,
        d.rating,
      );
    });
    await db.query(
      `INSERT INTO dishes (
        id, restaurant_id, name, veg_type, jain_friendly,
        spice_level, allergens, price, prep_minutes, rating
      ) VALUES ${placeholders.join(',')}
      ON CONFLICT (id) DO UPDATE SET
        restaurant_id = EXCLUDED.restaurant_id,
        name = EXCLUDED.name,
        veg_type = EXCLUDED.veg_type,
        jain_friendly = EXCLUDED.jain_friendly,
        spice_level = EXCLUDED.spice_level,
        allergens = EXCLUDED.allergens,
        price = EXCLUDED.price,
        prep_minutes = EXCLUDED.prep_minutes,
        rating = EXCLUDED.rating`,
      values,
    );
  }

  const rCount = await db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM restaurants');
  const dCount = await db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM dishes');

  return {
    restaurants: Number(rCount.rows[0]?.count ?? 0),
    dishes: Number(dCount.rows[0]?.count ?? 0),
    flaggedDescriptions,
  };
}
