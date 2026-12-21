import { z } from 'zod';

export const DietSchema = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
export type Diet = z.infer<typeof DietSchema>;

export const VegTypeSchema = z.enum(['veg', 'egg', 'nonveg']);
export type VegType = z.infer<typeof VegTypeSchema>;

export const OrderStatusSchema = z.enum([
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
]);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

export const ORDER_TRANSITION_SEQUENCE: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

export const CANCELLABLE_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'PLACED',
  'ACCEPTED',
  'PREPARING',
]);

export const HIGH_VALUE_THRESHOLD_INR = 2000;
export const DEFAULT_CONFIRMATION_TTL_SECONDS = 300;

export const CITY_DEFAULT_COORDS: Record<string, { lat: number; lng: number; address: string }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, address: 'Indiranagar, Bengaluru' },
  Mumbai: { lat: 19.076, lng: 72.8777, address: 'Bandra West, Mumbai' },
  Delhi: { lat: 28.6139, lng: 77.209, address: 'Connaught Place, New Delhi' },
  Hyderabad: { lat: 17.385, lng: 78.4867, address: 'Banjara Hills, Hyderabad' },
  Chennai: { lat: 13.0827, lng: 80.2707, address: 'T. Nagar, Chennai' },
  Pune: { lat: 18.5204, lng: 73.8567, address: 'Koregaon Park, Pune' },
};

export const UserProfileSchema = z.object({
  user_id: z.string(),
  email: z.string().email().optional(),
  name: z.string().optional(),
  address: z.string().min(1),
  city: z.string().min(1),
  lat: z.number(),
  lng: z.number(),
  diet: DietSchema,
  allergens: z.array(z.string()),
  default_budget: z.number().positive().nullable().optional(),
});
export type UserProfile = z.infer<typeof UserProfileSchema>;

export const SignupRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).optional(),
  address: z.string().min(1).optional(),
  city: z.string().min(1).default('Bengaluru'),
  lat: z.number().optional(),
  lng: z.number().optional(),
  diet: DietSchema.default('nonveg'),
  allergens: z.array(z.string()).default([]),
  default_budget: z.number().positive().optional(),
});

export const LoginRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const UpdateProfileSchema = z.object({
  name: z.string().min(1).optional(),
  address: z.string().min(1).optional(),
  city: z.string().min(1).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  diet: DietSchema.optional(),
  allergens: z.array(z.string()).optional(),
  default_budget: z.number().positive().nullable().optional(),
});

export const EvalTokenRequestSchema = z.object({
  diet: DietSchema.default('nonveg'),
  allergens: z.array(z.string()).default([]),
  city: z.string().min(1).default('Bengaluru'),
  budget: z.number().positive().optional(),
});
export type EvalTokenRequest = z.infer<typeof EvalTokenRequestSchema>;

export const RestaurantFilterSchema = z.object({
  query: z.string().optional(),
  city: z.string().optional(),
  cuisine: z.string().optional(),
  veg: z.boolean().optional(),
  jain: z.boolean().optional(),
  max_price: z.number().positive().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  max_eta_mins: z.number().positive().optional(),
  open_only: z.boolean().optional(),
  limit: z.number().int().min(1).max(120).optional(),
});
export type RestaurantFilter = z.infer<typeof RestaurantFilterSchema>;

export const AddToCartSchema = z.object({
  dish_id: z.string().min(1),
  quantity: z.number().int().min(1).max(50).default(1),
});

export const UpdateCartItemSchema = z.object({
  dish_id: z.string().min(1),
  quantity: z.number().int().min(0).max(50),
});

export const PlaceOrderSchema = z.object({
  confirmation_id: z.string().min(1),
  confirm_high_value: z.boolean().optional(),
});

export interface RestaurantDTO {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  description_flagged: boolean;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
  distance_km?: number;
  avg_prep_mins?: number;
  eta_mins?: number;
  avg_price?: number;
}

export interface DishDTO {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  diet: VegType;
  jain_friendly: boolean;
  is_jain: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  prep_time_mins: number;
  rating: number;
  eta_mins?: number;
  allowed_for_user?: boolean;
  blocked_reasons?: string[];
}

export interface CartItemDTO {
  dish_id: string;
  dish_name: string;
  restaurant_id: string;
  restaurant_name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
  spice_level: number;
  prep_minutes: number;
}

export interface CartDTO {
  user_id: string;
  restaurant_id: string | null;
  restaurant_name: string | null;
  items: CartItemDTO[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  eta_mins: number | null;
  requires_high_value_confirm: boolean;
  cart_hash: string;
}

export interface PreviewOrderResponse {
  confirmation_id: string;
  expires_at: string;
  cart_hash: string;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  eta_mins: number | null;
  requires_high_value_confirm: boolean;
  items: CartItemDTO[];
  warnings: string[];
}

export interface OrderDTO {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  items: CartItemDTO[];
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  eta_mins: number | null;
  delivery_address: string;
  confirmation_id: string;
  high_value_confirmed: boolean;
  status_history: Array<{ status: OrderStatus; timestamp: string }>;
  created_at: string;
  updated_at: string;
}

export interface GuardrailError {
  code:
    | 'ALLERGEN_BLOCK'
    | 'DIET_BLOCK'
    | 'RESTAURANT_CLOSED'
    | 'HIGH_VALUE_CONFIRM_REQUIRED'
    | 'INVALID_CONFIRMATION_ID'
    | 'EXPIRED_CONFIRMATION_ID'
    | 'REUSED_CONFIRMATION_ID'
    | 'CART_HASH_MISMATCH'
    | 'EMPTY_CART'
    | 'MIXED_RESTAURANT_CART'
    | 'CANCEL_NOT_ALLOWED'
    | 'NOT_FOUND'
    | 'FORBIDDEN'
    | 'UNAUTHORIZED'
    | 'VALIDATION_ERROR';
  message: string;
  details?: Record<string, unknown>;
}
