import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { env } from '../config/env.js';
import { getDb, runInTransaction } from './connection.js';
import { defaultCustomizationForCategory, initializeSchema } from './schema.js';
import { hashPassword, signQrPayload } from '../services/crypto.js';

interface SeedDish {
  slug: string;
  category: string;
  name: string;
  description: string;
  priceCents: number;
  dietType: 'VEG' | 'NON_VEG';
  prepTimeMins: number;
  isCombo: boolean;
  isAvailable: boolean;
  unavailableReason?: string;
  accent: string;
  badge: string;
}

const SEED_DISHES: SeedDish[] = [
  {
    slug: 'paneer-tikka',
    category: 'Starters',
    name: 'Charred Paneer Tikka',
    description: 'Cottage cheese cubes marinated in hung curd, Kashmiri chili & charred bell peppers.',
    priceCents: 32000,
    dietType: 'VEG',
    prepTimeMins: 14,
    isCombo: false,
    isAvailable: true,
    accent: '#ea580c',
    badge: 'PT',
  },
  {
    slug: 'crispy-lotus-stem',
    category: 'Starters',
    name: 'Honey Chili Lotus Stem',
    description: 'Crisp-fried lotus stem tossed with toasted sesame, scallions, and roasted garlic glaze.',
    priceCents: 29000,
    dietType: 'VEG',
    prepTimeMins: 12,
    isCombo: false,
    isAvailable: true,
    accent: '#d97706',
    badge: 'LS',
  },
  {
    slug: 'pepper-chicken-fry',
    category: 'Starters',
    name: 'Tellicherry Pepper Chicken',
    description: 'Pan-seared boneless chicken tossed in crushed black peppercorn, curry leaves & shallots.',
    priceCents: 36000,
    dietType: 'NON_VEG',
    prepTimeMins: 15,
    isCombo: false,
    isAvailable: true,
    accent: '#b91c1c',
    badge: 'PC',
  },
  {
    slug: 'butter-chicken',
    category: 'Mains',
    name: 'Smoked Butter Chicken',
    description: 'Tandoor-roasted chicken simmered in velvety tomato-fenugreek makhani gravy.',
    priceCents: 44000,
    dietType: 'NON_VEG',
    prepTimeMins: 18,
    isCombo: false,
    isAvailable: true,
    accent: '#c2410c',
    badge: 'BC',
  },
  {
    slug: 'dal-bukhara',
    category: 'Mains',
    name: '24-Hour Dal Bukhara',
    description: 'Slow-simmered black urad lentils finished with white butter, ginger & cream.',
    priceCents: 34000,
    dietType: 'VEG',
    prepTimeMins: 12,
    isCombo: false,
    isAvailable: true,
    accent: '#92400e',
    badge: 'DB',
  },
  {
    slug: 'truffle-risotto',
    category: 'Mains',
    name: 'Truffle Mushroom Risotto',
    description: 'Carnaroli rice slow-cooked with wild porcini, parmesan, and white truffle oil.',
    priceCents: 49000,
    dietType: 'VEG',
    prepTimeMins: 22,
    isCombo: false,
    isAvailable: false,
    unavailableReason: 'Fresh porcini stock sold out for today',
    accent: '#6b7280',
    badge: 'TR',
  },
  {
    slug: 'hyderabadi-biryani',
    category: 'Biryani & Rice',
    name: 'Hyderabadi Chicken Dum Biryani',
    description: 'Aged basmati rice layered with saffron chicken, caramelized onions, and mint raita.',
    priceCents: 42000,
    dietType: 'NON_VEG',
    prepTimeMins: 20,
    isCombo: false,
    isAvailable: true,
    accent: '#b45309',
    badge: 'HB',
  },
  {
    slug: 'subz-dum-biryani',
    category: 'Biryani & Rice',
    name: 'Awadhi Subz Dum Biryani',
    description: 'Fragrant saffron basmati with seasonal vegetables, rose water, and roasted cashews.',
    priceCents: 35000,
    dietType: 'VEG',
    prepTimeMins: 18,
    isCombo: false,
    isAvailable: true,
    accent: '#15803d',
    badge: 'SB',
  },
  {
    slug: 'garlic-naan',
    category: 'Breads',
    name: 'Roasted Garlic Butter Naan',
    description: 'Hand-stretched clay oven flatbread brushed with roasted garlic and cultured butter.',
    priceCents: 9500,
    dietType: 'VEG',
    prepTimeMins: 8,
    isCombo: false,
    isAvailable: true,
    accent: '#a16207',
    badge: 'GN',
  },
  {
    slug: 'mango-mint-cooler',
    category: 'Beverages',
    name: 'Alphonso Mango & Mint Fizz',
    description: 'Chilled Alphonso mango puree balanced with fresh garden mint, lime, and sparkling soda.',
    priceCents: 16000,
    dietType: 'VEG',
    prepTimeMins: 5,
    isCombo: false,
    isAvailable: true,
    accent: '#eab308',
    badge: 'MF',
  },
  {
    slug: 'cold-brew-tonic',
    category: 'Beverages',
    name: 'Spiced Cold Brew Tonic',
    description: '18-hour single-origin Chikmagalur cold brew poured over botanical tonic & orange peel.',
    priceCents: 18000,
    dietType: 'VEG',
    prepTimeMins: 5,
    isCombo: false,
    isAvailable: true,
    accent: '#78350f',
    badge: 'CB',
  },
  {
    slug: 'gulab-jamun-tiramisu',
    category: 'Desserts',
    name: 'Cardamom Gulab Jamun Cheesecake',
    description: 'Warm gulab jamun folded into whipped saffron mascarpone on a pistachio crumble.',
    priceCents: 24000,
    dietType: 'VEG',
    prepTimeMins: 8,
    isCombo: false,
    isAvailable: true,
    accent: '#be185d',
    badge: 'GJ',
  },
  {
    slug: 'royal-veg-combo',
    category: 'Combos',
    name: 'Royal Veg Feast Combo',
    description: '24-Hour Dal Bukhara + Charred Paneer Tikka + 2 Garlic Naans + Mango Mint Fizz.',
    priceCents: 74900,
    dietType: 'VEG',
    prepTimeMins: 20,
    isCombo: true,
    isAvailable: true,
    accent: '#059669',
    badge: 'VC',
  },
  {
    slug: 'chef-nonveg-combo',
    category: 'Combos',
    name: 'Chef Signature Non-Veg Combo',
    description: 'Smoked Butter Chicken + Tellicherry Pepper Chicken + 2 Garlic Naans + Cold Brew Tonic.',
    priceCents: 89900,
    dietType: 'NON_VEG',
    prepTimeMins: 22,
    isCombo: true,
    isAvailable: true,
    accent: '#dc2626',
    badge: 'NC',
  },
];

function ensureDishSvgAssets(): void {
  const seedDir = path.join(env.uploadsDir, 'seed');
  fs.mkdirSync(seedDir, { recursive: true });
  for (const dish of SEED_DISHES) {
    const svgPath = path.join(seedDir, `${dish.slug}.svg`);
    if (fs.existsSync(svgPath)) continue;
    const vegDot = dish.dietType === 'VEG' ? '#16a34a' : '#dc2626';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320" viewBox="0 0 480 320">
  <defs>
    <linearGradient id="g-${dish.slug}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${dish.accent}" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="#111827" stop-opacity="0.95"/>
    </linearGradient>
  </defs>
  <rect width="480" height="320" rx="24" fill="url(#g-${dish.slug})"/>
  <circle cx="240" cy="145" r="78" fill="#ffffff" fill-opacity="0.14" stroke="#ffffff" stroke-opacity="0.32" stroke-width="3"/>
  <circle cx="240" cy="145" r="56" fill="#ffffff" fill-opacity="0.92"/>
  <text x="240" y="158" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="38" font-weight="800" fill="${dish.accent}">${dish.badge}</text>
  <rect x="24" y="22" width="28" height="28" rx="6" fill="#ffffff"/>
  <circle cx="38" cy="36" r="8" fill="${vegDot}"/>
  <text x="240" y="268" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="700" fill="#ffffff">${dish.name.replace(/&/g, '&amp;')}</text>
  <text x="240" y="294" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="13" fill="#e5e7eb">${dish.category.replace(/&/g, '&amp;')}</text>
</svg>`;
    fs.writeFileSync(svgPath, svg, 'utf8');
  }
}

export function seedDatabase(db: DatabaseSync = getDb()): void {
  initializeSchema(db);
  ensureDishSvgAssets();

  const existingRestaurants = db.prepare('SELECT id FROM restaurants LIMIT 1').get() as
    | { id: number }
    | undefined;
  if (existingRestaurants) {
    return;
  }

  runInTransaction((tx) => {
    // 1. Roles
    const insertRole = tx.prepare('INSERT INTO roles (name, description) VALUES (?, ?)');
    insertRole.run('CUSTOMER', 'Table dining guest verified by QR & OTP');
    insertRole.run('CHEF', 'Kitchen staff managing order preparation');
    insertRole.run('WAITER', 'Floor staff managing table verification, serving & billing');
    insertRole.run('MANAGER', 'Restaurant administrator managing menu, staff, offers & analytics');

    const roleRows = tx.prepare('SELECT id, name FROM roles').all() as Array<{ id: number; name: string }>;
    const roleMap = new Map(roleRows.map((r) => [r.name, r.id]));

    // 2. Default Restaurant
    const restRes = tx
      .prepare(
        `INSERT INTO restaurants (name, slug, address, phone, currency, tax_rate)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        'Saffron & Ember Kitchen',
        'saffron-ember',
        '42 Indiranagar 100 Feet Road, Bengaluru 560038',
        '+91 80 4123 9800',
        'INR',
        0.05
      );
    const restaurantId = Number(restRes.lastInsertRowid);

    // 3. Staff Users
    const staffSeed = [
      {
        role: 'MANAGER',
        email: 'manager@res.local',
        password: 'Password123!',
        fullName: 'Aarav Mehta',
        phone: '+91 98450 11001',
        shift: 'FULL_DAY',
        specialty: 'Operations & P&L',
      },
      {
        role: 'CHEF',
        email: 'chef@res.local',
        password: 'Password123!',
        fullName: 'Chef Vikram Nair',
        phone: '+91 98450 11002',
        shift: 'EVENING',
        specialty: 'Tandoor & Curry Line',
      },
      {
        role: 'CHEF',
        email: 'chef2@res.local',
        password: 'Password123!',
        fullName: 'Chef Meera Kulkarni',
        phone: '+91 98450 11003',
        shift: 'DAY',
        specialty: 'Biryani & Pastry',
      },
      {
        role: 'WAITER',
        email: 'waiter@res.local',
        password: 'Password123!',
        fullName: 'Rohan Sharma',
        phone: '+91 98450 11004',
        shift: 'EVENING',
        specialty: 'Main Hall (T1-T5)',
      },
      {
        role: 'WAITER',
        email: 'waiter2@res.local',
        password: 'Password123!',
        fullName: 'Priya Iyer',
        phone: '+91 98450 11005',
        shift: 'DAY',
        specialty: 'Patio (T6-T8)',
      },
    ];

    const insertUser = tx.prepare(
      `INSERT INTO users (restaurant_id, role_id, email, password_hash, is_active)
       VALUES (?, ?, ?, ?, 1)`
    );
    const insertStaff = tx.prepare(
      `INSERT INTO staff (user_id, restaurant_id, full_name, phone, shift, specialty, status)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE')`
    );

    const userIdsByRole: Record<string, number[]> = { MANAGER: [], CHEF: [], WAITER: [] };
    for (const s of staffSeed) {
      const uRes = insertUser.run(
        restaurantId,
        roleMap.get(s.role)!,
        s.email,
        hashPassword(s.password)
      );
      const userId = Number(uRes.lastInsertRowid);
      insertStaff.run(userId, restaurantId, s.fullName, s.phone, s.shift, s.specialty);
      userIdsByRole[s.role].push(userId);
    }

    // 4. Tables & Signed QR Codes
    const tableConfigs = [
      { num: 'T1', cap: 2, status: 'AVAILABLE' },
      { num: 'T2', cap: 4, status: 'AVAILABLE' },
      { num: 'T3', cap: 4, status: 'AVAILABLE' },
      { num: 'T4', cap: 6, status: 'AVAILABLE' },
      { num: 'T5', cap: 4, status: 'RESERVED' },
      { num: 'T6', cap: 2, status: 'AVAILABLE' },
      { num: 'T7', cap: 6, status: 'AVAILABLE' },
      { num: 'T8', cap: 8, status: 'RESERVED' },
    ];

    const insertTable = tx.prepare(
      `INSERT INTO tables (restaurant_id, table_number, capacity, status) VALUES (?, ?, ?, ?)`
    );
    const insertQr = tx.prepare(
      `INSERT INTO qr_codes (restaurant_id, table_id, qr_token, signature, is_active) VALUES (?, ?, ?, ?, 1)`
    );

    const tableIds: number[] = [];
    const qrIds: number[] = [];
    for (const t of tableConfigs) {
      const tRes = insertTable.run(restaurantId, t.num, t.cap, t.status);
      const tableId = Number(tRes.lastInsertRowid);
      tableIds.push(tableId);

      const qrToken = `qr_${restaurantId}_${t.num.toLowerCase()}_${crypto.randomBytes(6).toString('hex')}`;
      const signature = signQrPayload(restaurantId, tableId, qrToken);
      const qRes = insertQr.run(restaurantId, tableId, qrToken, signature);
      qrIds.push(Number(qRes.lastInsertRowid));
    }

    // 5. Reservations for reserved tables
    tx.prepare(
      `INSERT INTO reservations (restaurant_id, table_id, guest_name, guest_phone, party_size, reserved_for, status)
       VALUES (?, ?, ?, ?, ?, datetime('now', '+1 hour'), 'CONFIRMED')`
    ).run(restaurantId, tableIds[4], 'Ananya Rao', '+91 99001 22334', 4);
    tx.prepare(
      `INSERT INTO reservations (restaurant_id, table_id, guest_name, guest_phone, party_size, reserved_for, status)
       VALUES (?, ?, ?, ?, ?, datetime('now', '+2 hours'), 'CONFIRMED')`
    ).run(restaurantId, tableIds[7], 'Karan Kapoor', '+91 99001 55667', 6);

    // 6. Food Categories
    const categories = ['Starters', 'Mains', 'Biryani & Rice', 'Breads', 'Beverages', 'Desserts', 'Combos'];
    const insertCategory = tx.prepare(
      `INSERT INTO food_categories (restaurant_id, name, sort_order, is_active) VALUES (?, ?, ?, 1)`
    );
    const catMap = new Map<string, number>();
    categories.forEach((cat, idx) => {
      const cRes = insertCategory.run(restaurantId, cat, idx + 1);
      catMap.set(cat, Number(cRes.lastInsertRowid));
    });

    // 7. Food Items & Availability
    const insertFood = tx.prepare(
      `INSERT INTO food_items
       (restaurant_id, category_id, name, description, price_cents, diet_type, image_url, prep_time_mins, is_combo, customization_config_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertAvail = tx.prepare(
      `INSERT INTO food_availability (food_item_id, restaurant_id, is_available, unavailable_reason, updated_by_user_id)
       VALUES (?, ?, ?, ?, ?)`
    );

    const foodMap = new Map<string, { id: number; priceCents: number; name: string }>();
    for (const dish of SEED_DISHES) {
      const customJson = JSON.stringify(defaultCustomizationForCategory(dish.category));
      const fRes = insertFood.run(
        restaurantId,
        catMap.get(dish.category)!,
        dish.name,
        dish.description,
        dish.priceCents,
        dish.dietType,
        `/uploads/seed/${dish.slug}.svg`,
        dish.prepTimeMins,
        dish.isCombo ? 1 : 0,
        customJson
      );
      const foodId = Number(fRes.lastInsertRowid);
      insertAvail.run(
        foodId,
        restaurantId,
        dish.isAvailable ? 1 : 0,
        dish.unavailableReason ?? '',
        userIdsByRole.MANAGER[0]
      );
      foodMap.set(dish.slug, { id: foodId, priceCents: dish.priceCents, name: dish.name });
    }

    // 8. Offers
    tx.prepare(
      `INSERT INTO offers
       (restaurant_id, title, description, offer_type, discount_percent, discount_cents, min_order_cents, valid_from, valid_until, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '-7 days'), datetime('now', '+60 days'), 1)`
    ).run(
      restaurantId,
      'Dine-In Welcome 10% Off',
      '10% off orders above ₹800 on all starters, mains & biryanis.',
      'PERCENT_DISCOUNT',
      10,
      0,
      80000
    );
    tx.prepare(
      `INSERT INTO offers
       (restaurant_id, title, description, offer_type, discount_percent, discount_cents, min_order_cents, food_item_id, valid_from, valid_until, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '-3 days'), datetime('now', '+45 days'), 1)`
    ).run(
      restaurantId,
      'Royal Veg Combo Special',
      'Save ₹100 on the Royal Veg Feast Combo.',
      'COMBO',
      0,
      10000,
      70000,
      foodMap.get('royal-veg-combo')!.id
    );

    // 9. Historical Completed Sessions, Orders, Bills, Payments, Reviews, Tips, Expenses (for authentic analytics)
    const historicalDays = [
      { daysAgo: 6, items: [['butter-chicken', 2], ['garlic-naan', 4], ['mango-mint-cooler', 2]], tip: 10000, rating: 5, comment: 'Rich smoky butter chicken and crisp naans!' },
      { daysAgo: 5, items: [['hyderabadi-biryani', 2], ['paneer-tikka', 1], ['cold-brew-tonic', 2]], tip: 8000, rating: 5, comment: 'Authentic dum biryani aroma.' },
      { daysAgo: 4, items: [['royal-veg-combo', 1], ['gulab-jamun-tiramisu', 2]], tip: 5000, rating: 4, comment: 'Great value combo, dessert was memorable.' },
      { daysAgo: 3, items: [['pepper-chicken-fry', 2], ['dal-bukhara', 1], ['garlic-naan', 3]], tip: 12000, rating: 5, comment: 'Tellicherry pepper heat was spot on.' },
      { daysAgo: 2, items: [['chef-nonveg-combo', 1], ['subz-dum-biryani', 1], ['mango-mint-cooler', 2]], tip: 10000, rating: 4, comment: 'Quick service and attentive waiter.' },
      { daysAgo: 1, items: [['butter-chicken', 3], ['paneer-tikka', 2], ['hyderabadi-biryani', 2], ['garlic-naan', 6]], tip: 15000, rating: 5, comment: 'Weekend dinner was outstanding.' },
    ] as const;

    const chefId = userIdsByRole.CHEF[0];
    const waiterId = userIdsByRole.WAITER[0];

    historicalDays.forEach((h, idx) => {
      const tsExpr = `datetime('now', '-${h.daysAgo} days')`;
      const sRes = tx
        .prepare(
          `INSERT INTO customer_sessions
           (restaurant_id, table_id, qr_code_id, guest_name, status, verified_by_waiter_id, created_at, verified_at, closed_at)
           VALUES (?, ?, ?, ?, 'CLOSED', ?, ${tsExpr}, ${tsExpr}, ${tsExpr})`
        )
        .run(restaurantId, tableIds[idx % 4], qrIds[idx % 4], `Guest #${idx + 1}`, waiterId);
      const sessionId = Number(sRes.lastInsertRowid);

      let subtotal = 0;
      for (const [slug, qty] of h.items) {
        const dish = foodMap.get(slug)!;
        subtotal += dish.priceCents * qty;
      }
      const tax = Math.round(subtotal * 0.05);
      const total = subtotal + tax;

      const oRes = tx
        .prepare(
          `INSERT INTO orders
           (restaurant_id, session_id, table_id, idempotency_key, status, priority, subtotal_cents, discount_cents, tax_cents, total_cents, assigned_chef_id, served_by_waiter_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'SERVED', 'NORMAL', ?, 0, ?, ?, ?, ?, ${tsExpr}, ${tsExpr})`
        )
        .run(restaurantId, sessionId, tableIds[idx % 4], `seed-order-${idx}`, subtotal, tax, total, chefId, waiterId);
      const orderId = Number(oRes.lastInsertRowid);

      const insItem = tx.prepare(
        `INSERT INTO order_items (order_id, food_item_id, item_name_snapshot, unit_price_cents, quantity, line_total_cents)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      const insRev = tx.prepare(
        `INSERT INTO reviews (restaurant_id, session_id, food_item_id, rating, comment, suggestion, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ${tsExpr})`
      );

      for (const [slug, qty] of h.items) {
        const dish = foodMap.get(slug)!;
        insItem.run(orderId, dish.id, dish.name, dish.priceCents, qty, dish.priceCents * qty);
        insRev.run(restaurantId, sessionId, dish.id, h.rating, h.comment, 'Keep the spice balance consistent.');
      }

      tx.prepare(
        `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by_user_id, note, changed_at)
         VALUES (?, 'READY', 'SERVED', ?, 'Seeded historical order', ${tsExpr})`
      ).run(orderId, waiterId);

      const billTotal = total + h.tip;
      const bRes = tx
        .prepare(
          `INSERT INTO bills
           (restaurant_id, session_id, table_id, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'PAID', ${tsExpr}, ${tsExpr})`
        )
        .run(restaurantId, sessionId, tableIds[idx % 4], subtotal, tax, h.tip, billTotal);
      const billId = Number(bRes.lastInsertRowid);

      tx.prepare(
        `INSERT INTO tips (restaurant_id, session_id, bill_id, amount_cents, created_at)
         VALUES (?, ?, ?, ?, ${tsExpr})`
      ).run(restaurantId, sessionId, billId, h.tip);

      tx.prepare(
        `INSERT INTO payments
         (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref, verified_by_user_id, created_at, verified_at)
         VALUES (?, ?, ?, 'CASH', ?, 'VERIFIED', ?, ?, ${tsExpr}, ${tsExpr})`
      ).run(billId, restaurantId, `seed-pay-${idx}`, billTotal, `CASH-SEED-${idx + 1}`, waiterId);
    });

    // Recompute food_items avg_rating & rating_count from actual reviews
    tx.exec(`
      UPDATE food_items
      SET
        avg_rating = COALESCE((SELECT ROUND(AVG(rating), 2) FROM reviews WHERE reviews.food_item_id = food_items.id), 0),
        rating_count = (SELECT COUNT(*) FROM reviews WHERE reviews.food_item_id = food_items.id);
    `);

    // 10. Real Expenses for P&L calculations
    const expensesSeed = [
      { category: 'Ingredients', desc: 'Fresh dairy, paneer & poultry weekly supply', cents: 145000, daysAgo: 5 },
      { category: 'Spices & Dry Goods', desc: 'Aged basmati rice, saffron & whole spices', cents: 92000, daysAgo: 3 },
      { category: 'Utilities', desc: 'Commercial kitchen gas & electricity', cents: 68000, daysAgo: 2 },
      { category: 'Packaging & Hygiene', desc: 'Sanitation & table service supplies', cents: 24000, daysAgo: 1 },
    ];
    const insExp = tx.prepare(
      `INSERT INTO expenses (restaurant_id, category, description, amount_cents, incurred_on, created_by_user_id)
       VALUES (?, ?, ?, ?, date('now', ?), ?)`
    );
    for (const e of expensesSeed) {
      insExp.run(restaurantId, e.category, e.desc, e.cents, `-${e.daysAgo} days`, userIdsByRole.MANAGER[0]);
    }

    // 11. Optional Food Quiz Questions
    const quizzes = [
      {
        q: 'Which spice gives Hyderabadi Dum Biryani its signature golden hue and floral aroma?',
        options: ['Turmeric', 'Saffron', 'Paprika', 'Cardamom'],
        idx: 1,
        fact: 'Saffron strands steeped in warm milk are drizzled over the rice just before sealing the dum pot.',
      },
      {
        q: 'How long is traditional Dal Bukhara simmered over slow charcoal heat?',
        options: ['2 hours', '6 hours', '12 hours', '24 hours'],
        idx: 3,
        fact: 'Slow simmering black urad lentils for up to 24 hours creates their creamy texture without needing heavy starch.',
      },
      {
        q: 'Where does Tellicherry black pepper originate?',
        options: ['Malabar Coast, Kerala', 'Darjeeling, West Bengal', 'Kashmir Valley', 'Jaipur, Rajasthan'],
        idx: 0,
        fact: 'Tellicherry (Thalassery) peppercorns are harvested slightly riper on the Malabar Coast for a richer citrus-pine aroma.',
      },
    ];
    const insQuiz = tx.prepare(
      `INSERT INTO quiz_questions (restaurant_id, question, options_json, correct_index, fun_fact)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (const q of quizzes) {
      insQuiz.run(restaurantId, q.q, JSON.stringify(q.options), q.idx, q.fact);
    }
  });
}

// Allow running directly via `tsx src/db/seed.ts`
const invokedDirectly = process.argv[1]?.endsWith('seed.ts') || process.argv[1]?.endsWith('seed.js');
if (invokedDirectly) {
  seedDatabase();
  console.log('RES database seeded successfully at:', env.dbPath);
}
