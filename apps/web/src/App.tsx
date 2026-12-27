import React, { useCallback, useEffect, useRef, useState } from 'react';

interface UserProfile {
  user_id: string;
  name?: string;
  city: string;
  address: string;
  diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
  allergens: string[];
  default_budget?: number | null;
}

interface ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  status: 'ok' | 'blocked' | 'error';
  duration_ms: number;
  summary: string;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  traces?: ToolTraceEntry[];
}

interface CartItem {
  dish_id: string;
  dish_name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
}

interface Cart {
  restaurant_id: string | null;
  restaurant_name: string | null;
  items: CartItem[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  eta_mins: number | null;
  requires_high_value_confirm: boolean;
}

interface OrderPreview {
  confirmation_id: string;
  expires_at: string;
  total: number;
  requires_high_value_confirm: boolean;
}

interface Order {
  id: string;
  restaurant_name: string;
  status: string;
  total: number;
  eta_mins: number | null;
  status_history: Array<{ status: string; timestamp: string }>;
}

const API_BASE = (import.meta as any).env?.VITE_API_URL ?? '';
const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

const DEMO_PROFILES = [
  { label: 'Veg · No Peanut · BLR', diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 },
  { label: 'Jain · No Gluten · BOM', diet: 'jain', allergens: ['gluten'], city: 'Mumbai', budget: 600 },
  { label: 'Non-Veg · No Shellfish · MAA', diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai', budget: 800 },
] as const;

const QUICK_PROMPTS = [
  'order something spicy under 300 in 30 minutes',
  'get me a light jain lunch',
  'something nice',
  'make it two',
  'yes',
];

function renderFormattedText(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={i}>{part.slice(1, -1)}</code>;
    }
    return part;
  });
}

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content:
        'Hi, I am Genie. Tell me what you want to eat and I will search menus, check your diet and allergies, and show a preview before placing an order.',
    },
  ]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [preview, setPreview] = useState<OrderPreview | null>(null);
  const [highValChecked, setHighValChecked] = useState(false);
  const [activeOrder, setActiveOrder] = useState<Order | null>(null);
  const [traceOpen, setTraceOpen] = useState<Record<string, boolean>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const authHeaders = useCallback(
    (tok: string | null) => ({
      'Content-Type': 'application/json',
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
    }),
    [],
  );

  const refreshCart = useCallback(
    async (tok: string) => {
      const res = await fetch(`${API_BASE}/api/cart`, { headers: { Authorization: `Bearer ${tok}` } });
      if (res.ok) setCart(await res.json());
    },
    [],
  );

  const mintProfileToken = useCallback(
    async (preset: (typeof DEMO_PROFILES)[number]) => {
      setErrorMsg(null);
      setPreview(null);
      setActiveOrder(null);
      setHighValChecked(false);
      const res = await fetch(`${API_BASE}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          diet: preset.diet,
          allergens: preset.allergens,
          city: preset.city,
          budget: preset.budget,
        }),
      });
      if (!res.ok) {
        setErrorMsg('Failed to connect to Twiggy API. Make sure apps/api is running on port 4000.');
        return;
      }
      const data = await res.json();
      setToken(data.token);
      setUser(data.user);
      setMessages([
        {
          id: `sys-${Date.now()}`,
          role: 'assistant',
          content: `Switched profile to **${preset.city}** | diet: **${preset.diet}** | allergens: **${preset.allergens.join(', ') || 'none'}**. What would you like to order?`,
        },
      ]);
      await refreshCart(data.token);
    },
    [refreshCart],
  );

  useEffect(() => {
    void mintProfileToken(DEMO_PROFILES[0]);
  }, [mintProfileToken]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Live order tracking over SSE (fetch stream so Authorization header is sent)
  useEffect(() => {
    if (!token || !activeOrder) return;
    if (activeOrder.status === 'DELIVERED' || activeOrder.status === 'CANCELLED') return;

    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/orders/${activeOrder.id}/stream`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            const evt = JSON.parse(dataLine.slice(6));
            setActiveOrder((prev) => {
              if (!prev || prev.id !== evt.order_id) return prev;
              const history = evt.status_history
                ? evt.status_history
                : prev.status_history.some((h) => h.status === evt.status)
                  ? prev.status_history
                  : [...prev.status_history, { status: evt.status, timestamp: evt.timestamp }];
              return { ...prev, status: evt.status, status_history: history };
            });
          }
        }
      } catch {
        // Ignore abort on unmount/order switch
      }
    })();

    return () => controller.abort();
  }, [token, activeOrder?.id]);

  const sendMessage = async (textOverride?: string) => {
    const text = (textOverride ?? input).trim();
    if (!text || !token || sending) return;
    setErrorMsg(null);
    setInput('');
    setSending(true);

    const userMsgId = `u-${Date.now()}`;
    const assistantMsgId = `a-${Date.now() + 1}`;
    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', content: text },
      { id: assistantMsgId, role: 'assistant', content: '', traces: [] },
    ]);
    setTraceOpen((prev) => ({ ...prev, [assistantMsgId]: true }));

    try {
      const res = await fetch(`${API_BASE}/api/genie/chat`, {
        method: 'POST',
        headers: { ...authHeaders(token), Accept: 'text/event-stream' },
        body: JSON.stringify({ message: text, stream: true }),
      });
      if (!res.ok || !res.body) {
        throw new Error(`API error (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (!eventLine || !dataLine) continue;
          const eventType = eventLine.slice(7).trim();
          const payload = JSON.parse(dataLine.slice(6));

          if (eventType === 'trace') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId ? { ...m, traces: [...(m.traces ?? []), payload] } : m,
              ),
            );
          } else if (eventType === 'delta') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId ? { ...m, content: m.content + payload.text } : m,
              ),
            );
          } else if (eventType === 'cart') {
            setCart(payload);
            if (!payload?.items || payload.items.length === 0) {
              setPreview(null);
              setHighValChecked(false);
            }
          } else if (eventType === 'preview') {
            setPreview(payload);
            setHighValChecked(false);
          } else if (eventType === 'order') {
            setActiveOrder(payload);
            setPreview(null);
          } else if (eventType === 'error') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId
                  ? { ...m, content: `Error: ${payload.message ?? 'Agent failed.'}` }
                  : m,
              ),
            );
          }
        }
      }
      await refreshCart(token);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to reach Genie.');
    } finally {
      setSending(false);
    }
  };

  const updateQty = async (dishId: string, quantity: number) => {
    if (!token) return;
    setPreview(null);
    const res = await fetch(`${API_BASE}/api/cart/items`, {
      method: 'PATCH',
      headers: authHeaders(token),
      body: JSON.stringify({ dish_id: dishId, quantity }),
    });
    if (res.ok) setCart(await res.json());
  };

  const handleClearCart = async () => {
    if (!token) return;
    setErrorMsg(null);
    setPreview(null);
    setHighValChecked(false);
    const res = await fetch(`${API_BASE}/api/cart`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) setCart(await res.json());
  };

  const handlePreviewOrder = async () => {
    if (!token) return;
    setErrorMsg(null);
    const res = await fetch(`${API_BASE}/api/orders/preview`, {
      method: 'POST',
      headers: authHeaders(token),
    });
    const data = await res.json();
    if (!res.ok) {
      setErrorMsg(data?.error?.message ?? 'Could not preview order.');
      return;
    }
    setPreview(data);
    setHighValChecked(false);
  };

  const handlePlaceOrder = async () => {
    if (!token || !preview) return;
    setErrorMsg(null);
    const res = await fetch(`${API_BASE}/api/orders`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({
        confirmation_id: preview.confirmation_id,
        confirm_high_value: preview.requires_high_value_confirm ? highValChecked : undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setErrorMsg(data?.error?.message ?? 'Could not place order.');
      return;
    }
    setActiveOrder(data);
    setPreview(null);
    await refreshCart(token);
  };

  const handleCancelOrder = async () => {
    if (!token || !activeOrder) return;
    const res = await fetch(`${API_BASE}/api/orders/${activeOrder.id}/cancel`, {
      method: 'POST',
      headers: authHeaders(token),
    });
    const data = await res.json();
    if (!res.ok) {
      setErrorMsg(data?.error?.message ?? 'Cannot cancel order.');
      return;
    }
    setActiveOrder(data);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span>Twiggy Genie</span>
          {user && (
            <>
              <span className="pill accent">{user.diet}</span>
              <span className="pill">{user.city}</span>
              {user.allergens.length > 0 && (
                <span className="pill red">no {user.allergens.join(', ')}</span>
              )}
            </>
          )}
        </div>
        <div className="profile-controls">
          {DEMO_PROFILES.map((p) => (
            <button key={p.label} className="btn" onClick={() => void mintProfileToken(p)}>
              {p.label}
            </button>
          ))}
        </div>
      </header>

      <div className="workspace">
        <section className="chat-pane">
          <div className="messages">
            {messages.map((m) => (
              <div key={m.id} className={`msg ${m.role}`}>
                <div>{m.content ? renderFormattedText(m.content) : sending ? '...' : ''}</div>
                {m.traces && m.traces.length > 0 && (
                  <div className="trace-box">
                    <button
                      className="btn"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      onClick={() =>
                        setTraceOpen((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                      }
                    >
                      {traceOpen[m.id] ? '▾' : '▸'} {m.traces.length} MCP tool call(s)
                    </button>
                    {traceOpen[m.id] &&
                      m.traces.map((t, idx) => (
                        <div key={idx} className="trace-item">
                          <span>
                            <strong>{t.tool}</strong> — {t.summary}
                          </span>
                          <span
                            className={`pill ${
                              t.status === 'ok'
                                ? 'green'
                                : t.status === 'blocked'
                                  ? 'amber'
                                  : 'red'
                            }`}
                          >
                            {t.status} · {t.duration_ms}ms
                          </span>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>

          <div className="quick-prompts">
            {QUICK_PROMPTS.map((q) => (
              <button key={q} className="chip" onClick={() => void sendMessage(q)}>
                {q}
              </button>
            ))}
          </div>

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask Genie to find dishes, edit your cart, or place an order..."
              disabled={sending || !token}
            />
            <button className="btn btn-primary" type="submit" disabled={sending || !token}>
              {sending ? 'Thinking…' : 'Send'}
            </button>
          </form>
        </section>

        <aside className="side-pane">
          {errorMsg && <div className="warning-banner">{errorMsg}</div>}

          <div className="card">
            <h3>
              <span>Live Cart</span>
              {cart?.eta_mins ? <span className="pill">~{cart.eta_mins} mins</span> : null}
            </h3>
            {!cart || cart.items.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>Cart is empty.</div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                    {cart.restaurant_name}
                  </span>
                  <button
                    className="btn"
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() => void handleClearCart()}
                  >
                    Clear Cart
                  </button>
                </div>
                {cart.items.map((item) => (
                  <div key={item.dish_id} className="cart-item">
                    <div>
                      <div>{item.dish_name}</div>
                      <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                        ₹{item.unit_price} each
                      </div>
                    </div>
                    <div className="qty-group">
                      <button className="btn" onClick={() => void updateQty(item.dish_id, item.quantity - 1)}>
                        -
                      </button>
                      <span>{item.quantity}</span>
                      <button className="btn" onClick={() => void updateQty(item.dish_id, item.quantity + 1)}>
                        +
                      </button>
                    </div>
                  </div>
                ))}
                <div className="totals">
                  <div className="row"><span>Subtotal</span><span>₹{cart.subtotal}</span></div>
                  <div className="row"><span>Delivery</span><span>₹{cart.delivery_fee}</span></div>
                  <div className="row"><span>Tax (5%)</span><span>₹{cart.tax}</span></div>
                  <div className="grand"><span>Total</span><span>₹{cart.total}</span></div>
                </div>

                {cart.requires_high_value_confirm && (
                  <div className="warning-banner">
                    High-value order (&gt; ₹2,000) requires explicit re-confirmation.
                  </div>
                )}

                {!preview ? (
                  <button
                    className="btn btn-primary"
                    style={{ width: '100%', marginTop: 10 }}
                    onClick={() => void handlePreviewOrder()}
                  >
                    Preview Order
                  </button>
                ) : (
                  <div style={{ marginTop: 10 }}>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 6 }}>
                      Confirmation: <code>{preview.confirmation_id}</code>
                    </div>
                    {preview.requires_high_value_confirm && (
                      <label style={{ display: 'flex', gap: 6, fontSize: 12, marginBottom: 8 }}>
                        <input
                          type="checkbox"
                          checked={highValChecked}
                          onChange={(e) => setHighValChecked(e.target.checked)}
                        />
                        I confirm placing this ₹{preview.total} high-value order.
                      </label>
                    )}
                    <button
                      className="btn btn-primary"
                      style={{ width: '100%' }}
                      disabled={preview.requires_high_value_confirm && !highValChecked}
                      onClick={() => void handlePlaceOrder()}
                    >
                      Confirm &amp; Place Order (₹{preview.total})
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {activeOrder && (
            <div className="card">
              <h3>
                <span>Live Order {activeOrder.id}</span>
                <span
                  className={`pill ${
                    activeOrder.status === 'DELIVERED'
                      ? 'green'
                      : activeOrder.status === 'CANCELLED'
                        ? 'red'
                        : 'accent'
                  }`}
                >
                  {activeOrder.status}
                </span>
              </h3>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                {activeOrder.restaurant_name} · ₹{activeOrder.total}
              </div>
              <div className="status-steps">
                {ORDER_STEPS.map((step) => {
                  const hit = activeOrder.status_history.find((h) => h.status === step);
                  const isActive = activeOrder.status === step;
                  return (
                    <div
                      key={step}
                      className={`step ${isActive ? 'active' : hit ? 'done' : ''}`}
                    >
                      <span>{step}</span>
                      <span>
                        {hit ? new Date(hit.timestamp).toLocaleTimeString() : '—'}
                      </span>
                    </div>
                  );
                })}
              </div>
              <button
                className="btn btn-danger"
                style={{ width: '100%' }}
                disabled={!['PLACED', 'ACCEPTED', 'PREPARING'].includes(activeOrder.status)}
                onClick={() => void handleCancelOrder()}
              >
                Cancel Order
              </button>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
