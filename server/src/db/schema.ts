import { DatabaseSync } from 'node:sqlite';
import { getDb } from './connection.js';

export interface FoodCustomizationConfig {
  spiceLevels: string[];
  options: string[];
}

export function defaultCustomizationForCategory(categoryName: string): FoodCustomizationConfig {
  const lower = categoryName.trim().toLowerCase();
  if (lower.includes('beverage') || lower.includes('drink')) {
    return { spiceLevels: [], options: ['Less Ice', 'No Sugar'] };
  }
  if (lower.includes('dessert') || lower.includes('sweet')) {
    return { spiceLevels: [], options: ['Less Sugar', 'Warm'] };
  }
  if (lower.includes('bread') || lower.includes('naan') || lower.includes('roti')) {
    return { spiceLevels: [], options: ['Less Butter', 'Extra Garlic'] };
  }
  return {
    spiceLevels: ['Mild', 'Medium', 'Spicy', 'Extra Spicy'],
    options: ['Less Oil', 'Extra Masala', 'No Onion'],
  };
}

export function parseCustomizationConfig(
  rawJson: string | null | undefined,
  categoryName: string
): FoodCustomizationConfig {
  if (rawJson && rawJson !== '{}') {
    try {
      const parsed = JSON.parse(rawJson) as Partial<FoodCustomizationConfig>;
      if (Array.isArray(parsed.spiceLevels) && Array.isArray(parsed.options)) {
        return {
          spiceLevels: parsed.spiceLevels.filter((s): s is string => typeof s === 'string'),
          options: parsed.options.filter((o): o is string => typeof o === 'string'),
        };
      }
    } catch {
      // fall through to category default
    }
  }
  return defaultCustomizationForCategory(categoryName);
}

export function initializeSchema(db: DatabaseSync = getDb()): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      address TEXT NOT NULL,
      phone TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      tax_rate REAL NOT NULL DEFAULT 0.05,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE CHECK (name IN ('CUSTOMER', 'CHEF', 'WAITER', 'MANAGER')),
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      role_id INTEGER NOT NULL REFERENCES roles(id),
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS staff (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      shift TEXT NOT NULL DEFAULT 'DAY',
      specialty TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      table_number TEXT NOT NULL,
      capacity INTEGER NOT NULL DEFAULT 4 CHECK (capacity > 0),
      status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE', 'OCCUPIED', 'RESERVED')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(restaurant_id, table_number)
    );

    CREATE TABLE IF NOT EXISTS qr_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
      qr_token TEXT NOT NULL UNIQUE,
      signature TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
      guest_name TEXT NOT NULL,
      guest_phone TEXT NOT NULL,
      party_size INTEGER NOT NULL CHECK (party_size > 0),
      reserved_for TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'SEATED', 'CANCELLED', 'COMPLETED')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS customer_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
      qr_code_id INTEGER NOT NULL REFERENCES qr_codes(id),
      guest_name TEXT DEFAULT 'Table Guest',
      status TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION'
        CHECK (status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'REJECTED', 'BILL_REQUESTED', 'CLOSED')),
      verified_by_waiter_id INTEGER REFERENCES users(id),
      session_token_hash TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      verified_at TEXT,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS otp_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES customer_sessions(id) ON DELETE CASCADE,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      otp_hash TEXT NOT NULL,
      otp_preview_for_waiter TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      verified_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS food_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      UNIQUE(restaurant_id, name)
    );

    CREATE TABLE IF NOT EXISTS food_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES food_categories(id),
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
      diet_type TEXT NOT NULL CHECK (diet_type IN ('VEG', 'NON_VEG')),
      image_url TEXT NOT NULL,
      prep_time_mins INTEGER NOT NULL DEFAULT 15,
      is_combo INTEGER NOT NULL DEFAULT 0,
      avg_rating REAL NOT NULL DEFAULT 0,
      rating_count INTEGER NOT NULL DEFAULT 0,
      customization_config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS food_availability (
      food_item_id INTEGER PRIMARY KEY REFERENCES food_items(id) ON DELETE CASCADE,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      is_available INTEGER NOT NULL DEFAULT 1,
      unavailable_reason TEXT DEFAULT '',
      updated_by_user_id INTEGER REFERENCES users(id),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS offers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      offer_type TEXT NOT NULL CHECK (offer_type IN ('PERCENT_DISCOUNT', 'FLAT_DISCOUNT', 'COMBO')),
      discount_percent REAL NOT NULL DEFAULT 0,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      min_order_cents INTEGER NOT NULL DEFAULT 0,
      combo_price_cents INTEGER,
      food_item_id INTEGER REFERENCES food_items(id) ON DELETE SET NULL,
      valid_from TEXT NOT NULL,
      valid_until TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      session_id INTEGER NOT NULL REFERENCES customer_sessions(id) ON DELETE CASCADE,
      table_id INTEGER NOT NULL REFERENCES tables(id),
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'PLACED'
        CHECK (status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'READY', 'SERVED', 'CANCELLED')),
      priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('NORMAL', 'HIGH', 'RUSH')),
      subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
      discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
      tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      applied_offer_id INTEGER REFERENCES offers(id) ON DELETE SET NULL,
      assigned_chef_id INTEGER REFERENCES users(id),
      served_by_waiter_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      food_item_id INTEGER NOT NULL REFERENCES food_items(id),
      item_name_snapshot TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      line_total_cents INTEGER NOT NULL CHECK (line_total_cents >= 0)
    );

    CREATE TABLE IF NOT EXISTS preparation_instructions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      order_item_id INTEGER REFERENCES order_items(id) ON DELETE CASCADE,
      instruction TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS order_status_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      from_status TEXT,
      to_status TEXT NOT NULL,
      changed_by_user_id INTEGER REFERENCES users(id),
      note TEXT DEFAULT '',
      changed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS bills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      session_id INTEGER NOT NULL UNIQUE REFERENCES customer_sessions(id) ON DELETE CASCADE,
      table_id INTEGER NOT NULL REFERENCES tables(id),
      subtotal_cents INTEGER NOT NULL DEFAULT 0,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      tip_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PENDING_PAYMENT', 'PAID')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL CHECK (method IN ('CASH', 'UPI', 'PHONEPE')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'VERIFIED', 'FAILED')),
      provider_ref TEXT,
      error_message TEXT,
      verified_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      verified_at TEXT
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      session_id INTEGER NOT NULL REFERENCES customer_sessions(id) ON DELETE CASCADE,
      food_item_id INTEGER REFERENCES food_items(id) ON DELETE SET NULL,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT DEFAULT '',
      suggestion TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      session_id INTEGER NOT NULL UNIQUE REFERENCES customer_sessions(id) ON DELETE CASCADE,
      bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      incurred_on TEXT NOT NULL,
      created_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      target_role TEXT NOT NULL CHECK (target_role IN ('CUSTOMER', 'CHEF', 'WAITER', 'MANAGER')),
      target_session_id INTEGER REFERENCES customer_sessions(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS quiz_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL,
      correct_index INTEGER NOT NULL,
      fun_fact TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orders_rest_status ON orders(restaurant_id, status);
    CREATE INDEX IF NOT EXISTS idx_orders_session ON orders(session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_rest_status ON customer_sessions(restaurant_id, status);
    CREATE INDEX IF NOT EXISTS idx_notifications_role ON notifications(restaurant_id, target_role, is_read);
    CREATE INDEX IF NOT EXISTS idx_payments_bill ON payments(bill_id, status);
    CREATE INDEX IF NOT EXISTS idx_food_items_rest ON food_items(restaurant_id, category_id);
  `);

  // Safe additive migration for existing databases
  const cols = db.prepare('PRAGMA table_info(food_items)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'customization_config_json')) {
    db.exec("ALTER TABLE food_items ADD COLUMN customization_config_json TEXT NOT NULL DEFAULT '{}';");
  }

  const unconfigured = db
    .prepare(
      `SELECT fi.id, fc.name AS category_name
       FROM food_items fi
       JOIN food_categories fc ON fc.id = fi.category_id
       WHERE fi.customization_config_json IS NULL OR fi.customization_config_json = '{}' OR fi.customization_config_json = ''`
    )
    .all() as Array<{ id: number; category_name: string }>;

  if (unconfigured.length > 0) {
    const upd = db.prepare('UPDATE food_items SET customization_config_json = ? WHERE id = ?');
    for (const row of unconfigured) {
      upd.run(JSON.stringify(defaultCustomizationForCategory(row.category_name)), row.id);
    }
  }
}
