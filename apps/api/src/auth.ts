import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  Diet,
  getCityCoords,
  normalizeAllergens,
  normalizeDiet,
  UserProfile,
} from '@twiggy/shared';
import type { Database } from './db.js';

export interface AuthUser extends UserProfile {
  is_eval: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      bearerToken?: string;
    }
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, keyHex] = stored.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export function generateToken(prefix = 'twg'): string {
  return `${prefix}_${crypto.randomBytes(24).toString('base64url')}`;
}

export function mapUserRow(row: Record<string, unknown>): AuthUser {
  const allergens = Array.isArray(row.allergens)
    ? (row.allergens as string[])
    : typeof row.allergens === 'string'
      ? (JSON.parse(row.allergens) as string[])
      : [];
  return {
    user_id: String(row.id),
    email: row.email ? String(row.email) : undefined,
    name: String(row.name ?? 'Twiggy User'),
    address: String(row.address),
    city: String(row.city),
    lat: Number(row.lat),
    lng: Number(row.lng),
    diet: normalizeDiet(String(row.diet ?? 'nonveg')),
    allergens: normalizeAllergens(allergens),
    default_budget:
      row.default_budget !== null && row.default_budget !== undefined
        ? Number(row.default_budget)
        : null,
    is_eval: Boolean(row.is_eval),
  };
}

export async function createUserWithToken(
  db: Database,
  input: {
    email?: string;
    password?: string;
    name?: string;
    address?: string;
    city: string;
    lat?: number;
    lng?: number;
    diet: Diet;
    allergens: string[];
    default_budget?: number | null;
    is_eval?: boolean;
  },
): Promise<{ user: AuthUser; token: string }> {
  const userId = `u_${crypto.randomBytes(8).toString('hex')}`;
  const coords = getCityCoords(input.city);
  const normalizedAllergens = normalizeAllergens(input.allergens);
  const passwordHash = input.password ? hashPassword(input.password) : null;

  await db.query(
    `INSERT INTO users (
      id, email, password_hash, name, address, city, lat, lng, diet, allergens, default_budget, is_eval
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
    [
      userId,
      input.email?.toLowerCase() ?? null,
      passwordHash,
      input.name ?? (input.is_eval ? 'Eval User' : 'Twiggy User'),
      input.address ?? coords.address,
      input.city,
      input.lat ?? coords.lat,
      input.lng ?? coords.lng,
      normalizeDiet(input.diet),
      JSON.stringify(normalizedAllergens),
      input.default_budget ?? null,
      Boolean(input.is_eval),
    ],
  );

  const token = generateToken(input.is_eval ? 'twg_eval' : 'twg');
  await db.query(`INSERT INTO auth_tokens (token, user_id) VALUES ($1, $2)`, [token, userId]);

  const userRes = await db.query(`SELECT * FROM users WHERE id = $1`, [userId]);
  return { user: mapUserRow(userRes.rows[0]), token };
}

export async function getUserByToken(db: Database, token: string): Promise<AuthUser | null> {
  const res = await db.query(
    `SELECT u.* FROM auth_tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.token = $1`,
    [token],
  );
  if (res.rows.length === 0) return null;
  return mapUserRow(res.rows[0]);
}

export function extractBearer(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth) return null;
  const parts = auth.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  return parts[1].trim() || null;
}

export function requireAuth(db: Database) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = extractBearer(req);
      if (!token) {
        res.status(401).json({
          error: {
            code: 'UNAUTHORIZED',
            message: 'Missing Authorization: Bearer <token> header.',
          },
        });
        return;
      }
      const user = await getUserByToken(db, token);
      if (!user) {
        res.status(401).json({
          error: {
            code: 'UNAUTHORIZED',
            message: 'Invalid or expired bearer token.',
          },
        });
        return;
      }
      req.user = user;
      req.bearerToken = token;
      next();
    } catch (err) {
      next(err);
    }
  };
}
