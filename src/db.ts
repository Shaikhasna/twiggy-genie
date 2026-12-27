
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";


const databasePath = process.env.TWIGGY_DB_PATH
  ? join(process.cwd(), process.env.TWIGGY_DB_PATH)
  : join(process.cwd(), "data", "twiggy.sqlite");

mkdirSync(
  process.env.TWIGGY_DB_PATH
    ? join(databasePath, "..")
    : join(process.cwd(), "data"),
  { recursive: true }
);


export const db = new DatabaseSync(databasePath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  -- Existing authentication table: preserve existing tokens.
  CREATE TABLE IF NOT EXISTS api_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    profile_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  -- Seeded restaurant catalogue.
  CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    cuisine TEXT NOT NULL,
    description TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    rating REAL NOT NULL CHECK (rating BETWEEN 0 AND 5),
    open_hours TEXT NOT NULL,
    is_open INTEGER NOT NULL CHECK (is_open IN (0, 1)),
    price_band INTEGER NOT NULL CHECK (price_band BETWEEN 1 AND 4)
  );

  -- Seeded dish catalogue.
  CREATE TABLE IF NOT EXISTS dishes (
    id TEXT PRIMARY KEY,
    restaurant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    veg_type TEXT NOT NULL
      CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
    jain_friendly INTEGER NOT NULL
      CHECK (jain_friendly IN (0, 1)),
    spice_level INTEGER NOT NULL
      CHECK (spice_level BETWEEN 0 AND 5),
    allergens_json TEXT NOT NULL,
    price INTEGER NOT NULL CHECK (price >= 0),
    prep_minutes INTEGER NOT NULL CHECK (prep_minutes >= 0),
    rating REAL NOT NULL CHECK (rating BETWEEN 0 AND 5),

    FOREIGN KEY (restaurant_id)
      REFERENCES restaurants(id)
      ON DELETE RESTRICT
  );

  CREATE INDEX IF NOT EXISTS idx_restaurants_city
    ON restaurants(city);

  CREATE INDEX IF NOT EXISTS idx_dishes_restaurant
    ON dishes(restaurant_id);

  CREATE INDEX IF NOT EXISTS idx_dishes_price
    ON dishes(price);

  -- One active cart per user.
  CREATE TABLE IF NOT EXISTS carts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cart_items (
    cart_id TEXT NOT NULL,
    dish_id TEXT NOT NULL,
    quantity INTEGER NOT NULL
      CHECK (quantity BETWEEN 1 AND 99),
    added_at TEXT NOT NULL,

    PRIMARY KEY (cart_id, dish_id),

    FOREIGN KEY (cart_id)
      REFERENCES carts(id)
      ON DELETE CASCADE,

    FOREIGN KEY (dish_id)
      REFERENCES dishes(id)
      ON DELETE RESTRICT
  );

  -- Persist orders independently of later menu changes.
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (
      status IN (
        'placed',
        'preparing',
        'out_for_delivery',
        'delivered',
        'cancelled'
      )
    ),
    total INTEGER NOT NULL CHECK (total >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,

    FOREIGN KEY (restaurant_id)
      REFERENCES restaurants(id)
      ON DELETE RESTRICT
  );

  CREATE INDEX IF NOT EXISTS idx_orders_user_created
    ON orders(user_id, created_at);

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL,
    dish_id TEXT NOT NULL,
    dish_name TEXT NOT NULL,
    unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
    quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),

    FOREIGN KEY (order_id)
      REFERENCES orders(id)
      ON DELETE CASCADE,

    FOREIGN KEY (dish_id)
      REFERENCES dishes(id)
      ON DELETE RESTRICT
  );

  -- Short-lived, user-bound, single-use order authorization.
  CREATE TABLE IF NOT EXISTS order_confirmations (
    confirmation_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    cart_id TEXT NOT NULL,
    cart_fingerprint TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL,

    FOREIGN KEY (cart_id)
      REFERENCES carts(id)
      ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_confirmations_user
    ON order_confirmations(user_id, expires_at);
`);
