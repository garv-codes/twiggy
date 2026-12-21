import { EventEmitter } from 'node:events';
import { ORDER_TRANSITION_SEQUENCE, OrderStatus } from '@twiggy/shared';
import type { Database } from './db.js';

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(200);

export interface OrderStatusEvent {
  order_id: string;
  user_id: string;
  status: OrderStatus;
  timestamp: string;
}

export async function advanceActiveOrders(db: Database): Promise<OrderStatusEvent[]> {
  const activeRes = await db.query<{
    id: string;
    user_id: string;
    status: OrderStatus;
    status_history: unknown;
  }>(
    `SELECT id, user_id, status, status_history
     FROM orders
     WHERE status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY')`,
  );

  const updates: OrderStatusEvent[] = [];
  const now = new Date().toISOString();

  for (const row of activeRes.rows) {
    const idx = ORDER_TRANSITION_SEQUENCE.indexOf(row.status);
    if (idx === -1 || idx >= ORDER_TRANSITION_SEQUENCE.length - 1) continue;

    const nextStatus = ORDER_TRANSITION_SEQUENCE[idx + 1];
    const history = Array.isArray(row.status_history)
      ? [...(row.status_history as Array<{ status: OrderStatus; timestamp: string }>)]
      : typeof row.status_history === 'string'
        ? (JSON.parse(row.status_history) as Array<{ status: OrderStatus; timestamp: string }>)
        : [];

    history.push({ status: nextStatus, timestamp: now });

    await db.query(
      `UPDATE orders
       SET status = $1, status_history = $2::jsonb, updated_at = NOW()
       WHERE id = $3`,
      [nextStatus, JSON.stringify(history), row.id],
    );

    const event: OrderStatusEvent = {
      order_id: row.id,
      user_id: row.user_id,
      status: nextStatus,
      timestamp: now,
    };
    updates.push(event);
    orderEvents.emit(`order:${row.id}`, event);
    orderEvents.emit(`user:${row.user_id}`, event);
  }

  return updates;
}

export function startOrderSimulator(
  db: Database,
  intervalMs = Number(process.env.ORDER_SIM_INTERVAL_MS ?? 5000),
): () => void {
  const timer = setInterval(() => {
    void advanceActiveOrders(db).catch((err) => {
      console.error('[simulator] failed to advance orders:', err);
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
