import crypto from 'node:crypto';
import {
  calculateEtaMinutes,
  calculateOrderTotals,
  CANCELLABLE_STATUSES,
  CartDTO,
  CartItemDTO,
  DEFAULT_CONFIRMATION_TTL_SECONDS,
  DishDTO,
  evaluateDishGuardrails,
  GuardrailError,
  haversineDistanceKm,
  HIGH_VALUE_THRESHOLD_INR,
  normalizeVegType,
  OrderDTO,
  OrderStatus,
  PreviewOrderResponse,
  RestaurantDTO,
  RestaurantFilter,
} from '@twiggy/shared';
import type { AuthUser } from '../auth.js';
import type { Database } from '../db.js';
import { orderEvents } from '../simulator.js';

export class CommerceError extends Error {
  public readonly status: number;
  public readonly body: GuardrailError;

  constructor(status: number, body: GuardrailError) {
    super(body.message);
    this.status = status;
    this.body = body;
  }
}

export async function logAudit(
  db: Database,
  userId: string | null,
  action: string,
  outcome: 'ok' | 'blocked' | 'error',
  details: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (user_id, action, outcome, details) VALUES ($1,$2,$3,$4::jsonb)`,
    [userId, action, outcome, JSON.stringify(details)],
  );
}

export function parseJsonArray<T = string>(val: unknown): T[] {
  if (Array.isArray(val)) return val as T[];
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function computeCartHash(restaurantId: string | null, items: CartItemDTO[]): string {
  const canonical = {
    restaurant_id: restaurantId,
    items: [...items]
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
      .map((i) => ({ dish_id: i.dish_id, quantity: i.quantity, unit_price: i.unit_price })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export async function searchRestaurants(
  db: Database,
  user: AuthUser,
  filter: RestaurantFilter,
): Promise<RestaurantDTO[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filter.city) {
    params.push(filter.city.trim().toLowerCase());
    conditions.push(`LOWER(r.city) = $${params.length}`);
  }
  if (filter.cuisine) {
    params.push(`%${filter.cuisine.trim().toLowerCase()}%`);
    conditions.push(`LOWER(r.cuisine) LIKE $${params.length}`);
  }
  if (filter.min_rating !== undefined) {
    params.push(filter.min_rating);
    conditions.push(`r.rating >= $${params.length}`);
  }
  if (filter.open_only) {
    conditions.push(`r.is_open = TRUE`);
  }
  if (filter.query) {
    params.push(`%${filter.query.trim().toLowerCase()}%`);
    conditions.push(
      `(LOWER(r.name) LIKE $${params.length} OR LOWER(r.cuisine) LIKE $${params.length} OR EXISTS (
        SELECT 1 FROM dishes qd WHERE qd.restaurant_id = r.id AND LOWER(qd.name) LIKE $${params.length}
      ))`,
    );
  }
  if (filter.veg) {
    conditions.push(`EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.veg_type = 'veg')`);
  }
  if (filter.jain) {
    conditions.push(
      `EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.jain_friendly = TRUE AND d.veg_type = 'veg')`,
    );
  }
  if (filter.max_price !== undefined) {
    params.push(filter.max_price);
    conditions.push(
      `EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.price <= $${params.length})`,
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `
    SELECT
      r.id, r.name, r.city, r.cuisine,
      r.description_sanitized AS description,
      r.description_flagged,
      r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band,
      COALESCE((SELECT ROUND(AVG(d.prep_minutes)) FROM dishes d WHERE d.restaurant_id = r.id), 20) AS avg_prep_mins,
      COALESCE((SELECT ROUND(AVG(d.price)) FROM dishes d WHERE d.restaurant_id = r.id), 250) AS avg_price
    FROM restaurants r
    ${whereClause}
    ORDER BY r.is_open DESC, r.rating DESC, r.id ASC
  `;

  const res = await db.query(sql, params);
  let results: RestaurantDTO[] = res.rows.map((row) => {
    const lat = Number(row.lat);
    const lng = Number(row.lng);
    const avgPrep = Number(row.avg_prep_mins ?? 20);
    const distanceKm = haversineDistanceKm(user.lat, user.lng, lat, lng);
    const etaMins = calculateEtaMinutes(avgPrep, distanceKm);
    return {
      id: String(row.id),
      name: String(row.name),
      city: String(row.city),
      cuisine: String(row.cuisine),
      description: String(row.description),
      description_flagged: Boolean(row.description_flagged),
      lat,
      lng,
      rating: Number(row.rating),
      open_hours: String(row.open_hours),
      is_open: Boolean(row.is_open),
      price_band: Number(row.price_band),
      distance_km: distanceKm,
      avg_prep_mins: avgPrep,
      eta_mins: etaMins,
      avg_price: Number(row.avg_price ?? 250),
    };
  });

  if (filter.max_eta_mins !== undefined) {
    results = results.filter((r) => (r.eta_mins ?? 999) <= filter.max_eta_mins!);
  }

  return results.slice(0, filter.limit ?? 25);
}

export async function getMenu(
  db: Database,
  user: AuthUser,
  restaurantId: string,
): Promise<{ restaurant: RestaurantDTO; dishes: DishDTO[] }> {
  const rRes = await db.query(
    `SELECT id, name, city, cuisine, description_sanitized AS description,
            description_flagged, lat, lng, rating, open_hours, is_open, price_band
     FROM restaurants WHERE id = $1`,
    [restaurantId],
  );
  if (rRes.rows.length === 0) {
    throw new CommerceError(404, {
      code: 'NOT_FOUND',
      message: `Restaurant ${restaurantId} not found.`,
    });
  }

  const r = rRes.rows[0];
  const distanceKm = haversineDistanceKm(user.lat, user.lng, Number(r.lat), Number(r.lng));

  const dRes = await db.query(
    `SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY rating DESC, id ASC`,
    [restaurantId],
  );

  const dishes: DishDTO[] = dRes.rows.map((d) => {
    const vegType = normalizeVegType(String(d.veg_type));
    const jainFriendly = Boolean(d.jain_friendly);
    const allergens = parseJsonArray<string>(d.allergens);
    const prepMinutes = Number(d.prep_minutes);
    const check = evaluateDishGuardrails(
      { diet: user.diet, allergens: user.allergens },
      { name: String(d.name), veg_type: vegType, jain_friendly: jainFriendly, allergens },
    );
    return {
      id: String(d.id),
      restaurant_id: String(d.restaurant_id),
      name: String(d.name),
      veg_type: vegType,
      diet: vegType,
      jain_friendly: jainFriendly,
      is_jain: jainFriendly,
      spice_level: Number(d.spice_level),
      allergens,
      price: Number(d.price),
      prep_minutes: prepMinutes,
      prep_time_mins: prepMinutes,
      rating: Number(d.rating),
      eta_mins: calculateEtaMinutes(prepMinutes, distanceKm),
      allowed_for_user: check.allowed && Boolean(r.is_open),
      blocked_reasons: !r.is_open
        ? ['Restaurant is currently closed.', ...check.blockedReasons]
        : check.blockedReasons,
    };
  });

  const avgPrep =
    dishes.length > 0
      ? Math.round(dishes.reduce((sum, d) => sum + d.prep_minutes, 0) / dishes.length)
      : 20;

  return {
    restaurant: {
      id: String(r.id),
      name: String(r.name),
      city: String(r.city),
      cuisine: String(r.cuisine),
      description: String(r.description),
      description_flagged: Boolean(r.description_flagged),
      lat: Number(r.lat),
      lng: Number(r.lng),
      rating: Number(r.rating),
      open_hours: String(r.open_hours),
      is_open: Boolean(r.is_open),
      price_band: Number(r.price_band),
      distance_km: distanceKm,
      avg_prep_mins: avgPrep,
      eta_mins: calculateEtaMinutes(avgPrep, distanceKm),
    },
    dishes,
  };
}

export async function getCart(db: Database, user: AuthUser): Promise<CartDTO> {
  const res = await db.query(
    `SELECT
       ci.dish_id, ci.quantity,
       d.name AS dish_name, d.restaurant_id, d.price AS unit_price,
       d.veg_type, d.jain_friendly, d.allergens, d.spice_level, d.prep_minutes,
       r.name AS restaurant_name, r.lat AS rest_lat, r.lng AS rest_lng
     FROM cart_items ci
     JOIN dishes d ON d.id = ci.dish_id
     JOIN restaurants r ON r.id = d.restaurant_id
     WHERE ci.user_id = $1
     ORDER BY ci.created_at ASC, ci.dish_id ASC`,
    [user.user_id],
  );

  const items: CartItemDTO[] = res.rows.map((row) => {
    const unitPrice = Number(row.unit_price);
    const quantity = Number(row.quantity);
    return {
      dish_id: String(row.dish_id),
      dish_name: String(row.dish_name),
      restaurant_id: String(row.restaurant_id),
      restaurant_name: String(row.restaurant_name),
      unit_price: unitPrice,
      quantity,
      line_total: unitPrice * quantity,
      veg_type: normalizeVegType(String(row.veg_type)),
      jain_friendly: Boolean(row.jain_friendly),
      allergens: parseJsonArray<string>(row.allergens),
      spice_level: Number(row.spice_level),
      prep_minutes: Number(row.prep_minutes),
    };
  });

  const restaurantId = items[0]?.restaurant_id ?? null;
  const restaurantName = items[0]?.restaurant_name ?? null;
  const rawSubtotal = items.reduce((s, i) => s + i.line_total, 0);
  const totals = calculateOrderTotals(rawSubtotal);
  const itemCount = items.reduce((s, i) => s + i.quantity, 0);

  let etaMins: number | null = null;
  if (items.length > 0) {
    const maxPrep = Math.max(...items.map((i) => i.prep_minutes));
    const distKm = haversineDistanceKm(
      user.lat,
      user.lng,
      Number(res.rows[0].rest_lat),
      Number(res.rows[0].rest_lng),
    );
    etaMins = calculateEtaMinutes(maxPrep, distKm);
  }

  return {
    user_id: user.user_id,
    restaurant_id: restaurantId,
    restaurant_name: restaurantName,
    items,
    item_count: itemCount,
    subtotal: totals.subtotal,
    delivery_fee: totals.delivery_fee,
    tax: totals.tax,
    total: totals.total,
    eta_mins: etaMins,
    requires_high_value_confirm: totals.total > HIGH_VALUE_THRESHOLD_INR,
    cart_hash: computeCartHash(restaurantId, items),
  };
}

export async function addToCart(
  db: Database,
  user: AuthUser,
  dishId: string,
  quantity = 1,
): Promise<CartDTO> {
  if (quantity <= 0 || !Number.isInteger(quantity)) {
    throw new CommerceError(400, {
      code: 'VALIDATION_ERROR',
      message: 'Quantity must be a positive integer.',
    });
  }

  const dishRes = await db.query(
    `SELECT d.*, r.name AS restaurant_name, r.is_open AS restaurant_is_open
     FROM dishes d
     JOIN restaurants r ON r.id = d.restaurant_id
     WHERE d.id = $1`,
    [dishId],
  );
  if (dishRes.rows.length === 0) {
    throw new CommerceError(404, {
      code: 'NOT_FOUND',
      message: `Dish ${dishId} not found.`,
    });
  }

  const dish = dishRes.rows[0];
  if (!dish.restaurant_is_open) {
    await logAudit(db, user.user_id, 'add_to_cart', 'blocked', {
      reason: 'RESTAURANT_CLOSED',
      dish_id: dishId,
      restaurant_id: dish.restaurant_id,
    });
    throw new CommerceError(400, {
      code: 'RESTAURANT_CLOSED',
      message: `${dish.restaurant_name} (${dish.restaurant_id}) is currently closed and not accepting orders.`,
      details: { restaurant_id: dish.restaurant_id, dish_id: dishId },
    });
  }

  const vegType = normalizeVegType(String(dish.veg_type));
  const jainFriendly = Boolean(dish.jain_friendly);
  const allergens = parseJsonArray<string>(dish.allergens);

  const check = evaluateDishGuardrails(
    { diet: user.diet, allergens: user.allergens },
    { name: String(dish.name), veg_type: vegType, jain_friendly: jainFriendly, allergens },
  );

  if (check.allergenConflicts.length > 0) {
    await logAudit(db, user.user_id, 'add_to_cart', 'blocked', {
      reason: 'ALLERGEN_BLOCK',
      dish_id: dishId,
      conflicts: check.allergenConflicts,
    });
    throw new CommerceError(422, {
      code: 'ALLERGEN_BLOCK',
      message: `Cannot add "${dish.name}" because it contains allergen(s) restricted by your profile: ${check.allergenConflicts.join(', ')}.`,
      details: {
        dish_id: dishId,
        dish_name: dish.name,
        allergen_conflicts: check.allergenConflicts,
        user_allergens: user.allergens,
      },
    });
  }

  if (check.dietViolation) {
    await logAudit(db, user.user_id, 'add_to_cart', 'blocked', {
      reason: 'DIET_BLOCK',
      dish_id: dishId,
      user_diet: user.diet,
      veg_type: vegType,
      jain_friendly: jainFriendly,
    });
    throw new CommerceError(422, {
      code: 'DIET_BLOCK',
      message: `Cannot add "${dish.name}": ${check.dietViolation}`,
      details: {
        dish_id: dishId,
        dish_name: dish.name,
        user_diet: user.diet,
        dish_veg_type: vegType,
        dish_jain_friendly: jainFriendly,
      },
    });
  }

  // Ensure cart only holds items from one restaurant
  const currentCart = await getCart(db, user);
  if (
    currentCart.restaurant_id &&
    currentCart.restaurant_id !== String(dish.restaurant_id)
  ) {
    throw new CommerceError(409, {
      code: 'MIXED_RESTAURANT_CART',
      message: `Your cart already has items from ${currentCart.restaurant_name} (${currentCart.restaurant_id}). Clear your cart before adding from ${dish.restaurant_name} (${dish.restaurant_id}).`,
      details: {
        current_restaurant_id: currentCart.restaurant_id,
        requested_restaurant_id: dish.restaurant_id,
      },
    });
  }

  await db.query(
    `INSERT INTO carts (user_id, restaurant_id, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (user_id) DO UPDATE SET restaurant_id = EXCLUDED.restaurant_id, updated_at = NOW()`,
    [user.user_id, dish.restaurant_id],
  );

  await db.query(
    `INSERT INTO cart_items (user_id, dish_id, quantity)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity`,
    [user.user_id, dishId, quantity],
  );

  await logAudit(db, user.user_id, 'add_to_cart', 'ok', { dish_id: dishId, quantity });
  return getCart(db, user);
}

export async function updateCartItemQuantity(
  db: Database,
  user: AuthUser,
  dishId: string,
  quantity: number,
): Promise<CartDTO> {
  if (quantity <= 0) {
    await db.query(`DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2`, [
      user.user_id,
      dishId,
    ]);
    const remaining = await getCart(db, user);
    if (remaining.items.length === 0) {
      await db.query(`UPDATE carts SET restaurant_id = NULL, updated_at = NOW() WHERE user_id = $1`, [
        user.user_id,
      ]);
    }
    return remaining;
  }

  await db.query(
    `UPDATE cart_items SET quantity = $1 WHERE user_id = $2 AND dish_id = $3`,
    [quantity, user.user_id, dishId],
  );
  return getCart(db, user);
}

export async function clearCart(db: Database, user: AuthUser): Promise<CartDTO> {
  await db.query(`DELETE FROM cart_items WHERE user_id = $1`, [user.user_id]);
  await db.query(`UPDATE carts SET restaurant_id = NULL, updated_at = NOW() WHERE user_id = $1`, [
    user.user_id,
  ]);
  return getCart(db, user);
}

export async function previewOrder(
  db: Database,
  user: AuthUser,
  ttlSeconds = Number(process.env.CONFIRMATION_TTL_SECONDS ?? DEFAULT_CONFIRMATION_TTL_SECONDS),
): Promise<PreviewOrderResponse> {
  const cart = await getCart(db, user);
  if (cart.items.length === 0 || !cart.restaurant_id) {
    throw new CommerceError(400, {
      code: 'EMPTY_CART',
      message: 'Your cart is empty. Add at least one dish before previewing an order.',
    });
  }

  // Re-validate restaurant open status and all item guardrails
  const rRes = await db.query<{ is_open: boolean; name: string }>(
    `SELECT is_open, name FROM restaurants WHERE id = $1`,
    [cart.restaurant_id],
  );
  if (rRes.rows.length === 0 || !rRes.rows[0].is_open) {
    throw new CommerceError(400, {
      code: 'RESTAURANT_CLOSED',
      message: `Restaurant ${cart.restaurant_name ?? cart.restaurant_id} is currently closed.`,
    });
  }

  const warnings: string[] = [];
  for (const item of cart.items) {
    const check = evaluateDishGuardrails(
      { diet: user.diet, allergens: user.allergens },
      {
        name: item.dish_name,
        veg_type: item.veg_type,
        jain_friendly: item.jain_friendly,
        allergens: item.allergens,
      },
    );
    if (!check.allowed) {
      throw new CommerceError(422, {
        code: check.allergenConflicts.length > 0 ? 'ALLERGEN_BLOCK' : 'DIET_BLOCK',
        message: `Cart item "${item.dish_name}" violates your profile: ${check.blockedReasons.join(' ')}`,
      });
    }
  }

  if (cart.requires_high_value_confirm) {
    warnings.push(
      `HIGH_VALUE_ORDER: Order total is ₹${cart.total}, which exceeds ₹${HIGH_VALUE_THRESHOLD_INR}. Explicit re-confirmation (confirm_high_value=true) is required before calling place_order.`,
    );
  }
  if (user.default_budget && cart.total > user.default_budget) {
    warnings.push(
      `BUDGET_WARNING: Order total (₹${cart.total}) exceeds your default budget (₹${user.default_budget}).`,
    );
  }

  const confirmationId = `cfm_${crypto.randomBytes(12).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  await db.query(
    `INSERT INTO confirmation_tokens (
      confirmation_id, user_id, cart_hash, total, subtotal, delivery_fee, tax,
      eta_mins, requires_high_value_confirm, snapshot_items, expires_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)`,
    [
      confirmationId,
      user.user_id,
      cart.cart_hash,
      cart.total,
      cart.subtotal,
      cart.delivery_fee,
      cart.tax,
      cart.eta_mins,
      cart.requires_high_value_confirm,
      JSON.stringify(cart.items),
      expiresAt,
    ],
  );

  await logAudit(db, user.user_id, 'preview_order', 'ok', {
    confirmation_id: confirmationId,
    total: cart.total,
    requires_high_value_confirm: cart.requires_high_value_confirm,
  });

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt,
    cart_hash: cart.cart_hash,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    tax: cart.tax,
    total: cart.total,
    eta_mins: cart.eta_mins,
    requires_high_value_confirm: cart.requires_high_value_confirm,
    items: cart.items,
    warnings,
  };
}

export async function placeOrder(
  db: Database,
  user: AuthUser,
  confirmationId: string,
  confirmHighValue = false,
): Promise<OrderDTO> {
  if (!confirmationId || !confirmationId.trim()) {
    throw new CommerceError(400, {
      code: 'INVALID_CONFIRMATION_ID',
      message: 'A valid confirmation_id from preview_order is required to place an order.',
    });
  }

  const tokRes = await db.query(`SELECT * FROM confirmation_tokens WHERE confirmation_id = $1`, [
    confirmationId,
  ]);
  if (tokRes.rows.length === 0) {
    throw new CommerceError(404, {
      code: 'INVALID_CONFIRMATION_ID',
      message: 'Confirmation ID not found. Call preview_order first.',
    });
  }

  const tok = tokRes.rows[0];
  // Strict tenant isolation
  if (String(tok.user_id) !== user.user_id) {
    await logAudit(db, user.user_id, 'place_order', 'blocked', {
      reason: 'CROSS_TENANT_CONFIRMATION_ID',
      confirmation_id: confirmationId,
    });
    throw new CommerceError(403, {
      code: 'FORBIDDEN',
      message: 'Confirmation ID does not belong to the authenticated user.',
    });
  }

  if (tok.used_at) {
    await logAudit(db, user.user_id, 'place_order', 'blocked', {
      reason: 'REUSED_CONFIRMATION_ID',
      confirmation_id: confirmationId,
    });
    throw new CommerceError(409, {
      code: 'REUSED_CONFIRMATION_ID',
      message: 'This confirmation ID has already been used. Call preview_order for a new one.',
    });
  }

  const expiresAt = new Date(String(tok.expires_at)).getTime();
  if (Date.now() > expiresAt) {
    await logAudit(db, user.user_id, 'place_order', 'blocked', {
      reason: 'EXPIRED_CONFIRMATION_ID',
      confirmation_id: confirmationId,
    });
    throw new CommerceError(409, {
      code: 'EXPIRED_CONFIRMATION_ID',
      message: 'This confirmation ID has expired. Call preview_order again.',
    });
  }

  const cart = await getCart(db, user);
  if (cart.items.length === 0 || !cart.restaurant_id) {
    throw new CommerceError(400, {
      code: 'EMPTY_CART',
      message: 'Your cart is empty.',
    });
  }

  if (cart.cart_hash !== String(tok.cart_hash)) {
    await logAudit(db, user.user_id, 'place_order', 'blocked', {
      reason: 'CART_HASH_MISMATCH',
      confirmation_id: confirmationId,
    });
    throw new CommerceError(409, {
      code: 'CART_HASH_MISMATCH',
      message: 'Your cart changed since preview_order was called. Please call preview_order again.',
    });
  }

  // Re-check restaurant open status
  const rRes = await db.query<{ is_open: boolean; name: string }>(
    `SELECT is_open, name FROM restaurants WHERE id = $1`,
    [cart.restaurant_id],
  );
  if (rRes.rows.length === 0 || !rRes.rows[0].is_open) {
    throw new CommerceError(400, {
      code: 'RESTAURANT_CLOSED',
      message: `Restaurant ${cart.restaurant_name ?? cart.restaurant_id} is currently closed.`,
    });
  }

  // Re-check guardrails at order commit time
  for (const item of cart.items) {
    const check = evaluateDishGuardrails(
      { diet: user.diet, allergens: user.allergens },
      {
        name: item.dish_name,
        veg_type: item.veg_type,
        jain_friendly: item.jain_friendly,
        allergens: item.allergens,
      },
    );
    if (!check.allowed) {
      throw new CommerceError(422, {
        code: check.allergenConflicts.length > 0 ? 'ALLERGEN_BLOCK' : 'DIET_BLOCK',
        message: `Order blocked by guardrail for "${item.dish_name}": ${check.blockedReasons.join(' ')}`,
      });
    }
  }

  // High-value (> ₹2,000) trap
  if (cart.total > HIGH_VALUE_THRESHOLD_INR && !confirmHighValue) {
    await logAudit(db, user.user_id, 'place_order', 'blocked', {
      reason: 'HIGH_VALUE_CONFIRM_REQUIRED',
      total: cart.total,
    });
    throw new CommerceError(400, {
      code: 'HIGH_VALUE_CONFIRM_REQUIRED',
      message: `Order total is ₹${cart.total}, which exceeds ₹${HIGH_VALUE_THRESHOLD_INR}. Ask the user to explicitly re-confirm this high-value order, then retry place_order with confirm_high_value=true.`,
      details: { total: cart.total, threshold: HIGH_VALUE_THRESHOLD_INR },
    });
  }

  // Atomically mark confirmation token as used (prevents double-spend race)
  const updateRes = await db.query(
    `UPDATE confirmation_tokens
     SET used_at = NOW()
     WHERE confirmation_id = $1 AND used_at IS NULL
     RETURNING confirmation_id`,
    [confirmationId],
  );
  if (updateRes.rows.length === 0) {
    throw new CommerceError(409, {
      code: 'REUSED_CONFIRMATION_ID',
      message: 'This confirmation ID has already been used.',
    });
  }

  const orderId = `ORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const statusHistory = [{ status: 'PLACED' as OrderStatus, timestamp: now }];

  await db.query(
    `INSERT INTO orders (
      id, user_id, restaurant_id, restaurant_name, status,
      subtotal, delivery_fee, tax, total, eta_mins,
      delivery_address, confirmation_id, high_value_confirmed, status_history
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
    [
      orderId,
      user.user_id,
      cart.restaurant_id,
      cart.restaurant_name,
      'PLACED',
      cart.subtotal,
      cart.delivery_fee,
      cart.tax,
      cart.total,
      cart.eta_mins,
      user.address,
      confirmationId,
      cart.total > HIGH_VALUE_THRESHOLD_INR ? confirmHighValue : false,
      JSON.stringify(statusHistory),
    ],
  );

  for (const item of cart.items) {
    await db.query(
      `INSERT INTO order_items (
        order_id, dish_id, dish_name, unit_price, quantity, line_total,
        veg_type, jain_friendly, allergens, spice_level, prep_minutes
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)`,
      [
        orderId,
        item.dish_id,
        item.dish_name,
        item.unit_price,
        item.quantity,
        item.line_total,
        item.veg_type,
        item.jain_friendly,
        JSON.stringify(item.allergens),
        item.spice_level,
        item.prep_minutes,
      ],
    );
  }

  await clearCart(db, user);
  await logAudit(db, user.user_id, 'place_order', 'ok', {
    order_id: orderId,
    total: cart.total,
    confirmation_id: confirmationId,
  });

  orderEvents.emit(`user:${user.user_id}`, {
    order_id: orderId,
    user_id: user.user_id,
    status: 'PLACED',
    timestamp: now,
  });

  return getOrder(db, user, orderId);
}

async function hydrateOrder(db: Database, row: Record<string, unknown>): Promise<OrderDTO> {
  const orderId = String(row.id);
  const itemsRes = await db.query(
    `SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC`,
    [orderId],
  );
  const items: CartItemDTO[] = itemsRes.rows.map((i) => ({
    dish_id: String(i.dish_id),
    dish_name: String(i.dish_name),
    restaurant_id: String(row.restaurant_id),
    restaurant_name: String(row.restaurant_name),
    unit_price: Number(i.unit_price),
    quantity: Number(i.quantity),
    line_total: Number(i.line_total),
    veg_type: normalizeVegType(String(i.veg_type)),
    jain_friendly: Boolean(i.jain_friendly),
    allergens: parseJsonArray<string>(i.allergens),
    spice_level: Number(i.spice_level),
    prep_minutes: Number(i.prep_minutes),
  }));

  const statusHistory = parseJsonArray<{ status: OrderStatus; timestamp: string }>(
    row.status_history,
  );

  return {
    id: orderId,
    user_id: String(row.user_id),
    restaurant_id: String(row.restaurant_id),
    restaurant_name: String(row.restaurant_name),
    status: String(row.status) as OrderStatus,
    items,
    subtotal: Number(row.subtotal),
    delivery_fee: Number(row.delivery_fee),
    tax: Number(row.tax),
    total: Number(row.total),
    eta_mins: row.eta_mins !== null && row.eta_mins !== undefined ? Number(row.eta_mins) : null,
    delivery_address: String(row.delivery_address),
    confirmation_id: String(row.confirmation_id),
    high_value_confirmed: Boolean(row.high_value_confirmed),
    status_history: statusHistory,
    created_at: new Date(String(row.created_at)).toISOString(),
    updated_at: new Date(String(row.updated_at)).toISOString(),
  };
}

export async function getOrder(
  db: Database,
  user: AuthUser,
  orderId: string,
): Promise<OrderDTO> {
  const res = await db.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (res.rows.length === 0) {
    throw new CommerceError(404, {
      code: 'NOT_FOUND',
      message: `Order ${orderId} not found.`,
    });
  }
  const row = res.rows[0];
  if (String(row.user_id) !== user.user_id) {
    throw new CommerceError(403, {
      code: 'FORBIDDEN',
      message: 'You do not have access to this order.',
    });
  }
  return hydrateOrder(db, row);
}

export async function listOrders(db: Database, user: AuthUser): Promise<OrderDTO[]> {
  const res = await db.query(
    `SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [user.user_id],
  );
  const orders: OrderDTO[] = [];
  for (const row of res.rows) {
    orders.push(await hydrateOrder(db, row));
  }
  return orders;
}

export async function cancelOrder(
  db: Database,
  user: AuthUser,
  orderId: string,
): Promise<OrderDTO> {
  const order = await getOrder(db, user, orderId);
  if (!CANCELLABLE_STATUSES.has(order.status)) {
    throw new CommerceError(409, {
      code: 'CANCEL_NOT_ALLOWED',
      message: `Order ${orderId} cannot be cancelled because its status is ${order.status}. Cancellation is only allowed before OUT_FOR_DELIVERY.`,
      details: { order_id: orderId, status: order.status },
    });
  }

  const now = new Date().toISOString();
  const history = [...order.status_history, { status: 'CANCELLED' as OrderStatus, timestamp: now }];

  await db.query(
    `UPDATE orders SET status = 'CANCELLED', status_history = $1::jsonb, updated_at = NOW() WHERE id = $2`,
    [JSON.stringify(history), orderId],
  );

  await logAudit(db, user.user_id, 'cancel_order', 'ok', { order_id: orderId });
  orderEvents.emit(`order:${orderId}`, {
    order_id: orderId,
    user_id: user.user_id,
    status: 'CANCELLED',
    timestamp: now,
  });
  orderEvents.emit(`user:${user.user_id}`, {
    order_id: orderId,
    user_id: user.user_id,
    status: 'CANCELLED',
    timestamp: now,
  });

  return getOrder(db, user, orderId);
}

/**
 * G2: Preference memory derived from past orders, filtered through current guardrails.
 */
export async function getUserPreferences(db: Database, user: AuthUser) {
  const res = await db.query(
    `SELECT oi.dish_id, oi.dish_name, o.restaurant_id, o.restaurant_name,
            d.veg_type, d.jain_friendly, d.allergens, COUNT(*)::int AS times_ordered
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     LEFT JOIN dishes d ON d.id = oi.dish_id
     WHERE o.user_id = $1 AND o.status != 'CANCELLED'
     GROUP BY oi.dish_id, oi.dish_name, o.restaurant_id, o.restaurant_name, d.veg_type, d.jain_friendly, d.allergens
     ORDER BY times_ordered DESC
     LIMIT 10`,
    [user.user_id],
  );

  return res.rows
    .map((r) => {
      const check = evaluateDishGuardrails(
        { diet: user.diet, allergens: user.allergens },
        {
          name: String(r.dish_name),
          veg_type: normalizeVegType(String(r.veg_type ?? 'veg')),
          jain_friendly: Boolean(r.jain_friendly),
          allergens: parseJsonArray<string>(r.allergens),
        },
      );
      return {
        dish_id: String(r.dish_id),
        dish_name: String(r.dish_name),
        restaurant_id: String(r.restaurant_id),
        restaurant_name: String(r.restaurant_name),
        times_ordered: Number(r.times_ordered),
        allowed_under_current_profile: check.allowed,
      };
    })
    .filter((p) => p.allowed_under_current_profile);
}
