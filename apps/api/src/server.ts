import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import {
  AddToCartSchema,
  EvalTokenRequestSchema,
  getCityCoords,
  LoginRequestSchema,
  normalizeAllergens,
  PlaceOrderSchema,
  RestaurantFilterSchema,
  SignupRequestSchema,
  UpdateCartItemSchema,
  UpdateProfileSchema,
} from '@twiggy/shared';
import {
  createUserWithToken,
  generateToken,
  mapUserRow,
  requireAuth,
  verifyPassword,
} from './auth.js';
import type { Database } from './db.js';
import {
  addToCart,
  cancelOrder,
  clearCart,
  CommerceError,
  getCart,
  getMenu,
  getOrder,
  getUserPreferences,
  listOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
  updateCartItemQuantity,
} from './services/commerce.js';
import { orderEvents, OrderStatusEvent } from './simulator.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AgentSessionState, createInitialSessionState, runGenieTurn } from './agent.js';

export interface ApiAppOptions {
  mcpServerFactory?: (bearerToken: string) => McpServer;
}

export function createApiApp(db: Database, options?: ApiAppOptions): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json());

  const auth = requireAuth(db);

  app.get('/health', async (_req, res) => {
    try {
      const r = await db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM restaurants');
      const d = await db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM dishes');
      res.json({
        status: 'ok',
        db_mode: db.mode,
        restaurants: Number(r.rows[0]?.count ?? 0),
        dishes: Number(d.rows[0]?.count ?? 0),
      });
    } catch (err) {
      res.status(500).json({ status: 'error', message: (err as Error).message });
    }
  });

  // Auth & profile
  app.post('/api/auth/signup', async (req, res, next) => {
    try {
      const parsed = SignupRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid signup payload.',
            details: parsed.error.flatten(),
          },
        });
        return;
      }

      const existing = await db.query(`SELECT id FROM users WHERE email = $1`, [
        parsed.data.email.toLowerCase(),
      ]);
      if (existing.rows.length > 0) {
        res.status(409).json({
          error: { code: 'VALIDATION_ERROR', message: 'An account with this email already exists.' },
        });
        return;
      }

      const { user, token } = await createUserWithToken(db, {
        ...parsed.data,
        is_eval: false,
      });
      res.status(201).json({ token, user });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/login', async (req, res, next) => {
    try {
      const parsed = LoginRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid login payload.' },
        });
        return;
      }

      const uRes = await db.query(`SELECT * FROM users WHERE email = $1`, [
        parsed.data.email.toLowerCase(),
      ]);
      if (
        uRes.rows.length === 0 ||
        !uRes.rows[0].password_hash ||
        !verifyPassword(parsed.data.password, String(uRes.rows[0].password_hash))
      ) {
        res.status(401).json({
          error: { code: 'UNAUTHORIZED', message: 'Invalid email or password.' },
        });
        return;
      }

      const user = mapUserRow(uRes.rows[0]);
      const token = generateToken('twg');
      await db.query(`INSERT INTO auth_tokens (token, user_id) VALUES ($1,$2)`, [
        token,
        user.user_id,
      ]);
      res.json({ token, user });
    } catch (err) {
      next(err);
    }
  });

  // Eval token endpoint (creates an isolated user with the requested profile)
  app.post('/api/eval/token', async (req, res, next) => {
    try {
      const parsed = EvalTokenRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid eval token payload.',
            details: parsed.error.flatten(),
          },
        });
        return;
      }

      const coords = getCityCoords(parsed.data.city);
      const { user, token } = await createUserWithToken(db, {
        city: parsed.data.city,
        address: coords.address,
        lat: coords.lat,
        lng: coords.lng,
        diet: parsed.data.diet,
        allergens: parsed.data.allergens,
        default_budget: parsed.data.budget ?? null,
        is_eval: true,
      });
      res.status(201).json({ token, user });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/profile', auth, (req, res) => {
    res.json({ user: req.user });
  });

  app.patch('/api/profile', auth, async (req, res, next) => {
    try {
      const parsed = UpdateProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid profile update.',
            details: parsed.error.flatten(),
          },
        });
        return;
      }
      const u = req.user!;
      const nextCity = parsed.data.city ?? u.city;
      const cityCoords =
        parsed.data.city && parsed.data.city !== u.city ? getCityCoords(nextCity) : null;

      const updated = await db.query(
        `UPDATE users SET
           name = $1,
           address = $2,
           city = $3,
           lat = $4,
           lng = $5,
           diet = $6,
           allergens = $7::jsonb,
           default_budget = $8,
           updated_at = NOW()
         WHERE id = $9
         RETURNING *`,
        [
          parsed.data.name ?? u.name,
          parsed.data.address ?? cityCoords?.address ?? u.address,
          nextCity,
          parsed.data.lat ?? cityCoords?.lat ?? u.lat,
          parsed.data.lng ?? cityCoords?.lng ?? u.lng,
          parsed.data.diet ?? u.diet,
          JSON.stringify(
            parsed.data.allergens !== undefined
              ? normalizeAllergens(parsed.data.allergens)
              : u.allergens,
          ),
          parsed.data.default_budget !== undefined ? parsed.data.default_budget : u.default_budget ?? null,
          u.user_id,
        ],
      );
      res.json({ user: mapUserRow(updated.rows[0]) });
    } catch (err) {
      next(err);
    }
  });

  // Restaurants & menus
  app.get('/api/restaurants', auth, async (req, res, next) => {
    try {
      const parseBool = (v: unknown) =>
        v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : undefined;
      const parseNum = (v: unknown) =>
        v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : undefined;

      const parsed = RestaurantFilterSchema.safeParse({
        query: typeof req.query.query === 'string' ? req.query.query : undefined,
        city: typeof req.query.city === 'string' ? req.query.city : undefined,
        cuisine: typeof req.query.cuisine === 'string' ? req.query.cuisine : undefined,
        veg: parseBool(req.query.veg),
        jain: parseBool(req.query.jain),
        max_price: parseNum(req.query.max_price),
        min_rating: parseNum(req.query.min_rating),
        max_eta_mins: parseNum(req.query.max_eta_mins),
        open_only: parseBool(req.query.open_only),
        limit: parseNum(req.query.limit),
      });

      if (!parsed.success) {
        res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid restaurant filter query.' },
        });
        return;
      }

      const restaurants = await searchRestaurants(db, req.user!, parsed.data);
      res.json({ restaurants, count: restaurants.length });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/restaurants/:id/menu', auth, async (req, res, next) => {
    try {
      const data = await getMenu(db, req.user!, String(req.params.id));
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  // Cart
  app.get('/api/cart', auth, async (req, res, next) => {
    try {
      const cart = await getCart(db, req.user!);
      res.json(cart);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/cart/items', auth, async (req, res, next) => {
    try {
      const parsed = AddToCartSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid add-to-cart payload.' },
        });
        return;
      }
      const cart = await addToCart(db, req.user!, parsed.data.dish_id, parsed.data.quantity);
      res.status(200).json(cart);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/cart/items', auth, async (req, res, next) => {
    try {
      const parsed = UpdateCartItemSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid cart item update payload.' },
        });
        return;
      }
      const cart = await updateCartItemQuantity(
        db,
        req.user!,
        parsed.data.dish_id,
        parsed.data.quantity,
      );
      res.json(cart);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/cart', auth, async (req, res, next) => {
    try {
      const cart = await clearCart(db, req.user!);
      res.json(cart);
    } catch (err) {
      next(err);
    }
  });

  // Orders & confirmation flow
  app.post('/api/orders/preview', auth, async (req, res, next) => {
    try {
      const preview = await previewOrder(db, req.user!);
      res.json(preview);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/orders', auth, async (req, res, next) => {
    try {
      const parsed = PlaceOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: 'INVALID_CONFIRMATION_ID',
            message: 'confirmation_id is required to place an order.',
          },
        });
        return;
      }
      const order = await placeOrder(
        db,
        req.user!,
        parsed.data.confirmation_id,
        Boolean(parsed.data.confirm_high_value),
      );
      res.status(201).json(order);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/orders', auth, async (req, res, next) => {
    try {
      const orders = await listOrders(db, req.user!);
      res.json({ orders });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/orders/:id', auth, async (req, res, next) => {
    try {
      const order = await getOrder(db, req.user!, String(req.params.id));
      res.json(order);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/orders/:id/cancel', auth, async (req, res, next) => {
    try {
      const order = await cancelOrder(db, req.user!, String(req.params.id));
      res.json(order);
    } catch (err) {
      next(err);
    }
  });

  // Live order status stream (SSE)
  app.get('/api/orders/:id/stream', auth, async (req, res, next) => {
    try {
      const order = await getOrder(db, req.user!, String(req.params.id));
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const send = (payload: unknown) => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      send({
        order_id: order.id,
        status: order.status,
        timestamp: order.updated_at,
        status_history: order.status_history,
      });

      const listener = (evt: OrderStatusEvent) => {
        send(evt);
        if (evt.status === 'DELIVERED' || evt.status === 'CANCELLED') {
          res.end();
        }
      };

      const channel = `order:${order.id}`;
      orderEvents.on(channel, listener);
      req.on('close', () => {
        orderEvents.off(channel, listener);
      });
    } catch (err) {
      next(err);
    }
  });

  // Past order preferences
  app.get('/api/preferences', auth, async (req, res, next) => {
    try {
      const preferences = await getUserPreferences(db, req.user!);
      res.json({ preferences });
    } catch (err) {
      next(err);
    }
  });

  // Genie chat (SSE streaming + tool-call trace)
  const genieSessions = new Map<string, AgentSessionState>();

  app.post('/api/genie/chat', auth, async (req, res) => {
    const message = String(req.body?.message ?? '').trim();
    const sessionKey = String(req.body?.session_id ?? req.user!.user_id);
    if (!message) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'message is required.' } });
      return;
    }

    const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol ?? 'http').split(',')[0].trim();
    const host = req.headers.host;
    const mcpUrl =
      process.env.TWIGGY_MCP_URL ??
      (process.env.VERCEL && host ? `${proto}://${host}/mcp` : 'http://localhost:4001/mcp');
    const state = genieSessions.get(sessionKey) ?? createInitialSessionState();
    genieSessions.set(sessionKey, state);

    const wantsStream = req.headers.accept?.includes('text/event-stream') || req.body?.stream !== false;
    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
    }

    try {
      const result = await runGenieTurn({
        mcpUrl,
        bearerToken: req.bearerToken!,
        user: req.user!,
        message,
        state,
        mcpServerFactory: options?.mcpServerFactory,
        onClearCart: () => clearCart(db, req.user!),
        onEvent: wantsStream
          ? (evt) => {
              res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.payload)}\n\n`);
            }
          : undefined,
      });
      if (wantsStream) {
        res.end();
      } else {
        res.json(result);
      }
    } catch (err) {
      if (wantsStream) {
        res.write(
          `event: error\ndata: ${JSON.stringify({ message: err instanceof Error ? err.message : 'Agent error' })}\n\n`,
        );
        res.end();
      } else {
        res.status(500).json({
          error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Agent error' },
        });
      }
    }
  });

  app.get('/api/audit', auth, async (req, res, next) => {
    try {
      const logs = await db.query(
        `SELECT id, action, outcome, details, created_at
         FROM audit_logs WHERE user_id = $1 ORDER BY id DESC LIMIT 50`,
        [req.user!.user_id],
      );
      res.json({ logs: logs.rows });
    } catch (err) {
      next(err);
    }
  });

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof CommerceError) {
      res.status(err.status).json({ error: err.body });
      return;
    }
    console.error('[api] unhandled error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Internal server error',
      },
    });
  });

  return app;
}
