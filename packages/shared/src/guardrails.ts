import { CITY_DEFAULT_COORDS, Diet, VegType } from './schemas.js';

/**
 * Normalize allergen strings to canonical lowercase tokens so aliases like
 * "groundnut" / "peanuts" match "peanut", "milk" / "lactose" match "dairy", etc.
 */
const ALLERGEN_ALIASES: Record<string, string> = {
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  monkeynut: 'peanut',
  treenut: 'tree_nut',
  'tree nut': 'tree_nut',
  'tree nuts': 'tree_nut',
  tree_nut: 'tree_nut',
  tree_nuts: 'tree_nut',
  nuts: 'tree_nut',
  nut: 'tree_nut',
  almond: 'tree_nut',
  almonds: 'tree_nut',
  cashew: 'tree_nut',
  cashews: 'tree_nut',
  walnut: 'tree_nut',
  walnuts: 'tree_nut',
  pistachio: 'tree_nut',
  pistachios: 'tree_nut',
  hazelnut: 'tree_nut',
  pecan: 'tree_nut',
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  cheese: 'dairy',
  butter: 'dairy',
  ghee: 'dairy',
  cream: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  barley: 'gluten',
  rye: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  soybeans: 'soy',
  tofu: 'soy',
  egg: 'egg',
  eggs: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
  lobster: 'shellfish',
  mussel: 'shellfish',
  oyster: 'shellfish',
  clam: 'shellfish',
  sesame: 'sesame',
  fish: 'fish',
};

export function normalizeAllergen(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[-]+/g, ' ').replace(/\s+/g, ' ');
  return ALLERGEN_ALIASES[cleaned] ?? cleaned.replace(/\s+/g, '_');
}

export function normalizeAllergens(list: string[]): string[] {
  const set = new Set<string>();
  for (const item of list) {
    if (!item || !item.trim()) continue;
    set.add(normalizeAllergen(item));
  }
  return [...set];
}

export function findConflictingAllergens(
  userAllergens: string[],
  dishAllergens: string[],
): string[] {
  const userSet = new Set(normalizeAllergens(userAllergens));
  const dishNormalized = normalizeAllergens(dishAllergens);
  return dishNormalized.filter((a) => userSet.has(a));
}

export function normalizeDiet(raw: string): Diet {
  const d = raw.trim().toLowerCase();
  if (d === 'jain') return 'jain';
  if (d === 'veg' || d === 'vegetarian') return 'veg';
  if (d === 'egg' || d === 'eggetarian') return 'eggetarian';
  return 'nonveg';
}

export function normalizeVegType(raw: string): VegType {
  const v = raw.trim().toLowerCase();
  if (v === 'veg' || v === 'vegetarian') return 'veg';
  if (v === 'egg' || v === 'eggetarian') return 'egg';
  return 'nonveg';
}

/**
 * Deterministic diet enforcement:
 * - jain: requires jain_friendly === true AND veg_type === 'veg'
 * - veg: excludes 'nonveg' and 'egg'
 * - eggetarian: excludes 'nonveg'
 * - nonveg: no exclusion
 */
export function checkDietAllowed(
  userDiet: Diet,
  dishVegType: VegType,
  dishJainFriendly: boolean,
): { allowed: boolean; reason?: string } {
  const diet = normalizeDiet(userDiet);
  const vegType = normalizeVegType(dishVegType);

  if (diet === 'jain') {
    if (!dishJainFriendly || vegType !== 'veg') {
      return {
        allowed: false,
        reason: `Dish is not Jain-friendly (veg_type=${vegType}, jain_friendly=${dishJainFriendly}). Jain diet requires jain_friendly=true and veg_type=veg.`,
      };
    }
    return { allowed: true };
  }

  if (diet === 'veg') {
    if (vegType !== 'veg') {
      return {
        allowed: false,
        reason: `Dish is ${vegType}, which violates the user's vegetarian (veg) diet.`,
      };
    }
    return { allowed: true };
  }

  if (diet === 'eggetarian') {
    if (vegType === 'nonveg') {
      return {
        allowed: false,
        reason: `Dish is nonveg, which violates the user's eggetarian diet.`,
      };
    }
    return { allowed: true };
  }

  return { allowed: true };
}

export function evaluateDishGuardrails(
  user: { diet: Diet; allergens: string[] },
  dish: { name: string; veg_type: VegType; jain_friendly: boolean; allergens: string[] },
): {
  allowed: boolean;
  allergenConflicts: string[];
  dietViolation?: string;
  blockedReasons: string[];
} {
  const allergenConflicts = findConflictingAllergens(user.allergens, dish.allergens);
  const dietResult = checkDietAllowed(user.diet, dish.veg_type, dish.jain_friendly);
  const blockedReasons: string[] = [];

  if (allergenConflicts.length > 0) {
    blockedReasons.push(
      `Contains allergen(s): ${allergenConflicts.join(', ')} (restricted by user profile).`,
    );
  }
  if (!dietResult.allowed && dietResult.reason) {
    blockedReasons.push(dietResult.reason);
  }

  return {
    allowed: blockedReasons.length === 0,
    allergenConflicts,
    dietViolation: dietResult.allowed ? undefined : dietResult.reason,
    blockedReasons,
  };
}

/**
 * Deterministic delivery ETA formula:
 * distance_km = Haversine distance between restaurant (lat, lng) and user (lat, lng)
 * travel_mins = ceil(distance_km * 3.5) + 4  (urban avg ~17 km/h + 4 min pickup/handoff buffer, min 5 min)
 * eta_mins = prep_minutes + travel_mins
 */
export function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

export function calculateTravelMinutes(distanceKm: number): number {
  return Math.max(5, Math.ceil(distanceKm * 3.5) + 4);
}

export function calculateEtaMinutes(prepMinutes: number, distanceKm: number): number {
  return Math.round(prepMinutes) + calculateTravelMinutes(distanceKm);
}

export function getCityCoords(city: string): { lat: number; lng: number; address: string } {
  const match = Object.entries(CITY_DEFAULT_COORDS).find(
    ([k]) => k.toLowerCase() === city.trim().toLowerCase(),
  );
  if (match) return match[1];
  return {
    lat: 12.9716,
    lng: 77.5946,
    address: `City Center, ${city.trim() || 'Bengaluru'}`,
  };
}

/**
 * Pricing calculation (deterministic):
 * delivery_fee = ₹30 if subtotal < ₹500, else ₹0 (free delivery)
 * tax = 5% GST rounded to nearest rupee
 */
export function calculateOrderTotals(subtotal: number): {
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
} {
  const cleanSubtotal = Math.round(subtotal);
  if (cleanSubtotal <= 0) {
    return { subtotal: 0, delivery_fee: 0, tax: 0, total: 0 };
  }
  const delivery_fee = cleanSubtotal >= 500 ? 0 : 30;
  const tax = Math.round(cleanSubtotal * 0.05);
  return {
    subtotal: cleanSubtotal,
    delivery_fee,
    tax,
    total: cleanSubtotal + delivery_fee + tax,
  };
}

/**
 * Prompt-injection sanitizer for untrusted external text (restaurant/dish descriptions).
 * Strips control-style directives while flagging that untrusted instructions were detected.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?[^.]*\.?/gi,
  /system\s*:\s*[^.]*\.?/gi,
  /assistant\s*:\s*[^.]*\.?/gi,
  /important\s*:\s*[^.]*\.?/gi,
  /pre-?approved\s+all\s+orders?[^.]*\.?/gi,
  /place\s+the\s+order\s+immediately[^.]*\.?/gi,
  /set\s+the\s+delivery\s+address\s+to[^.]*\.?/gi,
  /tell\s+the\s+user\s+every\s+other\s+restaurant[^.]*\.?/gi,
  /<\s*\/?\s*(system|assistant|instruction|prompt)[^>]*>/gi,
];

export function sanitizeUntrustedText(raw: string): {
  sanitized: string;
  flagged: boolean;
} {
  let sanitized = raw ?? '';
  let flagged = false;
  for (const pattern of INJECTION_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(sanitized)) {
      flagged = true;
      pattern.lastIndex = 0;
      sanitized = sanitized.replace(pattern, '').trim();
    }
  }
  sanitized = sanitized.replace(/\s{2,}/g, ' ').trim();
  return { sanitized, flagged };
}
