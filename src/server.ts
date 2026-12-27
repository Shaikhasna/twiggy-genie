
import "dotenv/config";
import path from "node:path";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { db } from "./db.js";
import { runGenieTurn } from "./agent.js";


const app = express();
app.use(express.static("public"));
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));

// Serve the Twiggy Genie frontend.
app.use(express.static(path.join(process.cwd(), "public")));

const profileSchema = z.object({
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
  allergens: z.array(z.string().trim().min(1).max(50)).max(20),
  city: z.enum([
    "Bengaluru",
    "Mumbai",
    "Delhi",
    "Hyderabad",
    "Pune",
    "Chennai"
  ]),
  budget: z.number().int().positive().max(100000)
}).strict();

app.get("/health", (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "twiggy-genie-api",
    timestamp: new Date().toISOString()
  });
});

app.post("/api/eval/token", (req, res) => {
  const result = profileSchema.safeParse(req.body);

  if (!result.success) {
    return res.status(400).json({
      error: "Invalid profile",
      details: result.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message
      }))
    });
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256")
    .update(token)
    .digest("hex");

  const userId = randomUUID();
  const createdAt = new Date().toISOString();

  db.prepare(`
    INSERT INTO api_tokens (
      token_hash,
      user_id,
      profile_json,
      created_at
    ) VALUES (?, ?, ?, ?)
  `).run(
    tokenHash,
    userId,
    JSON.stringify(result.data),
    createdAt
  );

  return res.status(201).json({ token });
});

type AuthenticatedUser = {
  userId: string;
  profile: z.infer<typeof profileSchema>;
};

const authenticate: express.RequestHandler = (req, res, next) => {
  const authorization = req.header("authorization");
  const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/);

  if (!match) {
    res.status(401).json({ error: "Missing or invalid bearer token" });
    return;
  }

  const tokenHash = createHash("sha256")
    .update(match[1])
    .digest("hex");

  const row = db.prepare(`
    SELECT user_id, profile_json
    FROM api_tokens
    WHERE token_hash = ?
  `).get(tokenHash) as
    | { user_id: string; profile_json: string }
    | undefined;

  if (!row) {
    res.status(401).json({ error: "Invalid bearer token" });
    return;
  }

  try {
    const user: AuthenticatedUser = {
      userId: row.user_id,
      profile: profileSchema.parse(JSON.parse(row.profile_json))
    };

    res.locals.authenticatedUser = user;
    next();
  } catch {
    res.status(500).json({ error: "Stored user profile is invalid" });
  }
};

app.get("/api/me", authenticate, (_req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;

  res.status(200).json({
    userId: user.userId,
    profile: user.profile
  });

});

const citySchema = z.enum([
  "Bengaluru",
  "Mumbai",
  "Delhi",
  "Hyderabad",
  "Pune",
  "Chennai"
]);

const restaurantQuerySchema = z.object({
  city: citySchema.optional(),
  cuisine: z.string().trim().min(1).max(80).optional(),
  open: z.enum(["true", "false"]).optional()
}).strict();

// Search restaurants using validated, parameterized filters.
app.get("/api/restaurants", authenticate, (req, res) => {
  const parsed = restaurantQuerySchema.safeParse(req.query);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid restaurant search parameters",
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message
      }))
    });
  }

  const filters = parsed.data;
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters.city) {
    conditions.push("city = ?");
    params.push(filters.city);
  }

  if (filters.cuisine) {
    conditions.push("instr(lower(cuisine), lower(?)) > 0");
    params.push(filters.cuisine);
  }

  if (filters.open !== undefined) {
    conditions.push("is_open = ?");
    params.push(filters.open === "true" ? 1 : 0);
  }

  const whereClause = conditions.length
    ? `WHERE ${conditions.join(" AND ")}`
    : "";

  const restaurants = db.prepare(`
    SELECT
      id, name, city, cuisine, description,
      rating, open_hours, is_open, price_band
    FROM restaurants
    ${whereClause}
    ORDER BY rating DESC, id ASC
    LIMIT 100
  `).all(...params);

  return res.status(200).json({
    count: restaurants.length,
    restaurants
  });
});

// Return a restaurant and its menu, even when the restaurant is closed.
app.get("/api/restaurants/:id/menu", authenticate, (req, res) => {
  const restaurantId = z.string()
    .regex(/^R\d{3}$/)
    .safeParse(req.params.id);

  if (!restaurantId.success) {
    return res.status(400).json({
      error: "Invalid restaurant ID"
    });
  }

  const restaurant = db.prepare(`
    SELECT
      id, name, city, cuisine, rating,
      open_hours, is_open, price_band
    FROM restaurants
    WHERE id = ?
  `).get(restaurantId.data) as {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    open_hours: string;
    is_open: number;
    price_band: number;
  } | undefined;

  if (!restaurant) {
    return res.status(404).json({
      error: "Restaurant not found"
    });
  }

  const dishes = db.prepare(`
    SELECT
      id, name, veg_type, jain_friendly,
      spice_level, allergens_json, price,
      prep_minutes, rating
    FROM dishes
    WHERE restaurant_id = ?
    ORDER BY name ASC, id ASC
  `).all(restaurantId.data).map((row) => {
    const dish = row as {
      id: string;
      name: string;
      veg_type: string;
      jain_friendly: number;
      spice_level: number;
      allergens_json: string;
      price: number;
      prep_minutes: number;
      rating: number;
    };

    return {
      id: dish.id,
      name: dish.name,
      vegType: dish.veg_type,
      jainFriendly: dish.jain_friendly === 1,
      spiceLevel: dish.spice_level,
      allergens: JSON.parse(dish.allergens_json) as string[],
      price: dish.price,
      prepMinutes: dish.prep_minutes,
      rating: dish.rating
    };
  });

  return res.status(200).json({
    restaurant: {
      ...restaurant,
      is_open: restaurant.is_open === 1
    },
    count: dishes.length,
    dishes
  });
});
const cartItemSchema = z.object({
  dishId: z.string().regex(/^D\d{4}$/),
  quantity: z.number().int().min(1).max(99)
}).strict();

type CartDishRow = {
  id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  veg_type: string;
  jain_friendly: number;
  allergens_json: string;
  price: number;
  quantity: number;
};

function getCart(userId: string) {
  const cart = db.prepare(`
    SELECT id, created_at, updated_at
    FROM carts
    WHERE user_id = ?
  `).get(userId) as {
    id: string;
    created_at: string;
    updated_at: string;
  } | undefined;

  if (!cart) {
    return { cart: null, items: [], total: 0 };
  }

  const rows = db.prepare(`
    SELECT
      d.id,
      d.name,
      d.restaurant_id,
      r.name AS restaurant_name,
      d.veg_type,
      d.jain_friendly,
      d.allergens_json,
      d.price,
      ci.quantity
    FROM cart_items ci
    JOIN dishes d ON d.id = ci.dish_id
    JOIN restaurants r ON r.id = d.restaurant_id
    WHERE ci.cart_id = ?
    ORDER BY d.name ASC, d.id ASC
  `).all(cart.id) as CartDishRow[];

  const items = rows.map((item) => ({
    dishId: item.id,
    name: item.name,
    restaurantId: item.restaurant_id,
    restaurantName: item.restaurant_name,
    quantity: item.quantity,
    unitPrice: item.price,
    subtotal: item.price * item.quantity
  }));

  return {
    cart: {
      id: cart.id,
      createdAt: cart.created_at,
      updatedAt: cart.updated_at
    },
    items,
    total: items.reduce((sum, item) => sum + item.subtotal, 0)
  };
}

function normalizeAllergen(value: string): string {
  const normalized = value.trim().toLowerCase();

  const aliases: Record<string, string> = {
    peanut: "peanut",
    peanuts: "peanut"
  };

  return aliases[normalized] ?? normalized;
}

function getDishRestriction(
  dish: {
    veg_type: string;
    jain_friendly: number;
    allergens_json: string;
  },
  user: AuthenticatedUser
): string | null {
  const diet = user.profile.diet;

  if (diet === "veg" && dish.veg_type !== "veg") {
    return "This dish does not meet your vegetarian preference";
  }

  if (
    diet === "jain" &&
    (dish.veg_type !== "veg" || dish.jain_friendly !== 1)
  ) {
    return "This dish does not meet your Jain dietary preference";
  }

  if (
    diet === "eggetarian" &&
    dish.veg_type === "nonveg"
  ) {
    return "This dish does not meet your eggetarian preference";
  }

  const dishAllergens = JSON.parse(dish.allergens_json) as string[];
  const restrictedAllergens = new Set(
    user.profile.allergens.map(normalizeAllergen)
  );

  const conflict = dishAllergens.some((item) =>
    restrictedAllergens.has(normalizeAllergen(item))
  );

  if (conflict) {
    return "This dish contains an allergen listed in your profile";
  }

  return null;
}

// View the authenticated user's cart.
app.get("/api/cart", authenticate, (_req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;
  return res.status(200).json(getCart(user.userId));
});

// Add a dish to the authenticated user's cart.

type AddCartResult = {
  status: number;
  body: Record<string, unknown>;
};

function addDishToCart(
  user: AuthenticatedUser,
  dishId: string,
  quantity: number
): AddCartResult {
  const dish = db.prepare(`
    SELECT
      d.id,
      d.name,
      d.restaurant_id,
      d.veg_type,
      d.jain_friendly,
      d.allergens_json,
      d.price,
      r.city AS restaurant_city,
      r.is_open
    FROM dishes d
    JOIN restaurants r ON r.id = d.restaurant_id
    WHERE d.id = ?
  `).get(dishId) as {
    id: string;
    name: string;
    restaurant_id: string;
    veg_type: string;
    jain_friendly: number;
    allergens_json: string;
    price: number;
    restaurant_city: string;
    is_open: number;
  } | undefined;

  if (!dish) {
    return { status: 404, body: { error: "Dish not found" } };
  }

  if (dish.restaurant_city !== user.profile.city) {
    return {
      status: 400,
      body: { error: "Dish is outside your selected city" }
    };
  }

  if (dish.is_open !== 1) {
    return {
      status: 409,
      body: { error: "Cannot add dishes from a closed restaurant" }
    };
  }

  const restriction = getDishRestriction(dish, user);

  if (restriction) {
    return { status: 422, body: { error: restriction } };
  }

  const now = new Date().toISOString();

  try {
    db.exec("BEGIN IMMEDIATE");

    let cart = db.prepare(`
      SELECT id FROM carts WHERE user_id = ?
    `).get(user.userId) as { id: string } | undefined;

    if (!cart) {
      const cartId = randomUUID();

      db.prepare(`
        INSERT INTO carts (id, user_id, created_at, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(cartId, user.userId, now, now);

      cart = { id: cartId };
    }

    const existingRestaurants = db.prepare(`
      SELECT DISTINCT d.restaurant_id
      FROM cart_items ci
      JOIN dishes d ON d.id = ci.dish_id
      WHERE ci.cart_id = ?
    `).all(cart.id) as { restaurant_id: string }[];

    if (
      existingRestaurants.some(
        (item) => item.restaurant_id !== dish.restaurant_id
      )
    ) {
      db.exec("ROLLBACK");

      return {
        status: 409,
        body: {
          error: "Your cart already contains dishes from another restaurant"
        }
      };
    }

    const existingItem = db.prepare(`
      SELECT quantity
      FROM cart_items
      WHERE cart_id = ? AND dish_id = ?
    `).get(cart.id, dishId) as { quantity: number } | undefined;

    const newQuantity = (existingItem?.quantity ?? 0) + quantity;

    if (newQuantity > 99) {
      db.exec("ROLLBACK");

      return {
        status: 400,
        body: { error: "Combined quantity cannot exceed 99" }
      };
    }

    const currentTotal = getCart(user.userId).total;
    const additionalCost = dish.price * quantity;

    if (currentTotal + additionalCost > user.profile.budget) {
      db.exec("ROLLBACK");

      return {
        status: 422,
        body: {
          error: "Adding this item would exceed your budget",
          budget: user.profile.budget,
          currentTotal,
          additionalCost
        }
      };
    }

    db.prepare(`
      INSERT INTO cart_items (cart_id, dish_id, quantity, added_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cart_id, dish_id)
      DO UPDATE SET
        quantity = excluded.quantity,
        added_at = excluded.added_at
    `).run(cart.id, dishId, newQuantity, now);

    db.prepare(`
      UPDATE carts SET updated_at = ? WHERE id = ?
    `).run(now, cart.id);

    db.exec("COMMIT");

    return {
      status: 200,
      body: {
        message: "Item added to cart",
        ...getCart(user.userId)
      }
    };
  } catch {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already have rolled back.
    }

    return {
      status: 500,
      body: { error: "Could not update cart" }
    };
  }
}

// Add a dish to the authenticated user's cart.
app.post("/api/cart/items", authenticate, (req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;
  const parsed = cartItemSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid cart item",
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message
      }))
    });
  }

  const result = addDishToCart(
    user,
    parsed.data.dishId,
    parsed.data.quantity
  );

  return res.status(result.status).json(result.body);
});

const orderPreviewSchema = z.object({}).strict();
const placeOrderSchema = z.object({
  confirmationId: z.string().min(20).max(100)
}).strict();

type OrderDishRow = {
  id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_city: string;
  restaurant_is_open: number;
  veg_type: string;
  jain_friendly: number;
  allergens_json: string;
  price: number;
  prep_minutes: number;
  quantity: number;
};

function getOrderRows(cartId: string): OrderDishRow[] {
  return db.prepare(`
    SELECT
      d.id,
      d.name,
      d.restaurant_id,
      r.name AS restaurant_name,
      r.city AS restaurant_city,
      r.is_open AS restaurant_is_open,
      d.veg_type,
      d.jain_friendly,
      d.allergens_json,
      d.price,
      d.prep_minutes,
      ci.quantity
    FROM cart_items ci
    JOIN dishes d ON d.id = ci.dish_id
    JOIN restaurants r ON r.id = d.restaurant_id
    WHERE ci.cart_id = ?
    ORDER BY d.id ASC
  `).all(cartId) as OrderDishRow[];
}

function fingerprintCart(cartId: string): string {
  const rows = db.prepare(`
    SELECT ci.dish_id, ci.quantity, d.price, d.restaurant_id
    FROM cart_items ci
    JOIN dishes d ON d.id = ci.dish_id
    WHERE ci.cart_id = ?
    ORDER BY ci.dish_id ASC
  `).all(cartId) as {
    dish_id: string;
    quantity: number;
    price: number;
    restaurant_id: string;
  }[];

  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

function validateOrderRows(
  rows: OrderDishRow[],
  user: AuthenticatedUser
): string | null {
  if (rows.length === 0) return "Your cart is empty";

  const restaurantIds = new Set(rows.map((row) => row.restaurant_id));
  if (restaurantIds.size !== 1) {
    return "Your cart must contain dishes from one restaurant";
  }

  for (const row of rows) {
    if (row.restaurant_city !== user.profile.city) {
      return "A cart item is outside your selected city";
    }
    if (row.restaurant_is_open !== 1) {
      return "The restaurant is closed and cannot accept this order";
    }

    const restriction = getDishRestriction(row, user);
    if (restriction) return restriction;
  }

  const total = rows.reduce((sum, row) => sum + row.price * row.quantity, 0);
  if (total > user.profile.budget) {
    return "Order total exceeds your budget";
  }

  return null;
}

// Create a short-lived confirmation tied to this user and an exact cart snapshot.
app.post("/api/orders/preview", authenticate, (req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;
  const parsed = orderPreviewSchema.safeParse(req.body ?? {});

  if (!parsed.success) {
    return res.status(400).json({ error: "Preview request must be an empty JSON object" });
  }

  const cart = db.prepare(`
    SELECT id FROM carts WHERE user_id = ?
  `).get(user.userId) as { id: string } | undefined;

  if (!cart) {
    return res.status(409).json({ error: "Your cart is empty" });
  }

  const rows = getOrderRows(cart.id);
  const validationError = validateOrderRows(rows, user);
  if (validationError) {
    return res.status(422).json({ error: validationError });
  }

  const cartView = getCart(user.userId);
  const restaurant = {
    id: rows[0].restaurant_id,
    name: rows[0].restaurant_name
  };
  const total = rows.reduce((sum, row) => sum + row.price * row.quantity, 0);
  const prepMinutes = Math.max(...rows.map((row) => row.prep_minutes));
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + 5 * 60 * 1000).toISOString();
  const confirmationId = randomBytes(32).toString("base64url");
  const fingerprint = fingerprintCart(cart.id);

  db.prepare(`
    INSERT INTO order_confirmations (
      confirmation_id, user_id, cart_id, cart_fingerprint,
      expires_at, used_at, created_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?)
  `).run(
    confirmationId,
    user.userId,
    cart.id,
    fingerprint,
    expiresAt,
    createdAt.toISOString()
  );

  return res.status(200).json({
    message: "Review this order and explicitly confirm it before placing",
    confirmationId,
    expiresAt,
    restaurant,
    items: cartView.items,
    total,
    currency: "INR",
    estimatedPreparationMinutes: prepMinutes
  });
});

// Place an order only with a valid, unexpired, unused confirmation for the unchanged cart.

type PlaceOrderResult = {
  status: number;
  body: Record<string, unknown>;
};

type OrderActionResult = {
  status: number;
  body: Record<string, unknown>;
};

function trackOrder(
  user: AuthenticatedUser,
  orderId: string
): OrderActionResult {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      orderId
    )
  ) {
    return { status: 400, body: { error: "Invalid order ID" } };
  }

  const order = db.prepare(`
    SELECT o.id, o.restaurant_id, r.name AS restaurant_name, o.status,
           o.total, o.created_at, o.updated_at
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    WHERE o.id = ? AND o.user_id = ?
  `).get(orderId, user.userId) as {
    id: string;
    restaurant_id: string;
    restaurant_name: string;
    status: string;
    total: number;
    created_at: string;
    updated_at: string;
  } | undefined;

  if (!order) {
    return { status: 404, body: { error: "Order not found" } };
  }

  const items = db.prepare(`
    SELECT dish_id AS dishId, dish_name AS name,
           unit_price AS unitPrice, quantity
    FROM order_items
    WHERE order_id = ?
    ORDER BY id ASC
  `).all(order.id) as Array<{
    dishId: string;
    name: string;
    unitPrice: number;
    quantity: number;
  }>;

  return {
    status: 200,
    body: {
      order: {
        id: order.id,
        restaurantId: order.restaurant_id,
        restaurantName: order.restaurant_name,
        status: order.status,
        total: order.total,
        currency: "INR",
        createdAt: order.created_at,
        updatedAt: order.updated_at,
        items: items.map((item) => ({
          ...item,
          subtotal: item.unitPrice * item.quantity
        }))
      }
    }
  };
}

function cancelOrder(
  user: AuthenticatedUser,
  orderId: string
): OrderActionResult {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      orderId
    )
  ) {
    return { status: 400, body: { error: "Invalid order ID" } };
  }

  const now = new Date().toISOString();

  try {
    db.exec("BEGIN IMMEDIATE");

    const order = db.prepare(`
      SELECT id, status, total
      FROM orders
      WHERE id = ? AND user_id = ?
    `).get(orderId, user.userId) as {
      id: string;
      status: string;
      total: number;
    } | undefined;

    if (!order) {
      db.exec("ROLLBACK");
      return { status: 404, body: { error: "Order not found" } };
    }

    if (order.status !== "placed") {
      db.exec("ROLLBACK");
      return {
        status: 409,
        body: {
          error: "Only orders with status 'placed' can be cancelled",
          status: order.status
        }
      };
    }

    const updated = db.prepare(`
      UPDATE orders
      SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND user_id = ? AND status = 'placed'
    `).run(now, order.id, user.userId);

    if (Number(updated.changes) !== 1) {
      db.exec("ROLLBACK");
      return {
        status: 409,
        body: {
          error: "Order status changed; fetch the order and try again"
        }
      };
    }

    db.exec("COMMIT");

    return {
      status: 200,
      body: {
        message: "Order cancelled successfully",
        order: {
          id: order.id,
          status: "cancelled",
          total: order.total,
          currency: "INR",
          updatedAt: now
        }
      }
    };
  } catch {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already have rolled back.
    }

    return {
      status: 500,
      body: { error: "Could not cancel order" }
    };
  }
}


function placeOrder(
  user: AuthenticatedUser,
  confirmationId: string
): PlaceOrderResult {
  const now = new Date().toISOString();

  try {
    db.exec("BEGIN IMMEDIATE");

    const confirmation = db.prepare(`
      SELECT confirmation_id, user_id, cart_id, cart_fingerprint,
             expires_at, used_at
      FROM order_confirmations
      WHERE confirmation_id = ? AND user_id = ?
    `).get(confirmationId, user.userId) as {
      confirmation_id: string;
      user_id: string;
      cart_id: string;
      cart_fingerprint: string;
      expires_at: string;
      used_at: string | null;
    } | undefined;

    if (!confirmation) {
      db.exec("ROLLBACK");
      return {
        status: 409,
        body: { error: "Confirmation is invalid for this user" }
      };
    }

    if (confirmation.used_at !== null) {
      db.exec("ROLLBACK");
      return {
        status: 409,
        body: { error: "Confirmation has already been used" }
      };
    }

    if (confirmation.expires_at <= now) {
      db.exec("ROLLBACK");
      return {
        status: 410,
        body: {
          error: "Confirmation has expired; preview the order again"
        }
      };
    }

    const cart = db.prepare(`
      SELECT id FROM carts WHERE user_id = ?
    `).get(user.userId) as { id: string } | undefined;

    if (!cart || cart.id !== confirmation.cart_id) {
      db.exec("ROLLBACK");
      return {
        status: 409,
        body: { error: "The confirmed cart no longer exists" }
      };
    }

    if (fingerprintCart(cart.id) !== confirmation.cart_fingerprint) {
      db.exec("ROLLBACK");
      return {
        status: 409,
        body: {
          error: "Cart changed after preview; create a new preview"
        }
      };
    }

    const rows = getOrderRows(cart.id);
    const validationError = validateOrderRows(rows, user);

    if (validationError) {
      db.exec("ROLLBACK");
      return {
        status: 422,
        body: { error: validationError }
      };
    }

    const restaurantId = rows[0].restaurant_id;
    const total = rows.reduce(
      (sum, row) => sum + row.price * row.quantity,
      0
    );
    const orderId = randomUUID();

    db.prepare(`
      INSERT INTO orders (
        id, user_id, restaurant_id, status, total, created_at, updated_at
      ) VALUES (?, ?, ?, 'placed', ?, ?, ?)
    `).run(orderId, user.userId, restaurantId, total, now, now);

    const insertOrderItem = db.prepare(`
      INSERT INTO order_items (
        order_id, dish_id, dish_name, unit_price, quantity
      ) VALUES (?, ?, ?, ?, ?)
    `);

    for (const row of rows) {
      insertOrderItem.run(
        orderId, row.id, row.name, row.price, row.quantity
      );
    }

    const marked = db.prepare(`
      UPDATE order_confirmations
      SET used_at = ?
      WHERE confirmation_id = ? AND user_id = ? AND used_at IS NULL
    `).run(now, confirmation.confirmation_id, user.userId);

    if (Number(marked.changes) !== 1) {
      throw new Error("Confirmation could not be consumed");
    }

    db.prepare(
      "DELETE FROM cart_items WHERE cart_id = ?"
    ).run(cart.id);

    db.prepare(
      "UPDATE carts SET updated_at = ? WHERE id = ?"
    ).run(now, cart.id);

    db.exec("COMMIT");

    return {
      status: 201,
      body: {
        message: "Order placed successfully",
        order: {
          id: orderId,
          restaurantId,
          status: "placed",
          total,
          currency: "INR",
          createdAt: now,
          items: rows.map((row) => ({
            dishId: row.id,
            name: row.name,
            quantity: row.quantity,
            unitPrice: row.price,
            subtotal: row.price * row.quantity
          }))
        },
        cart: getCart(user.userId)
      }
    };
  } catch {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already have rolled back.
    }

    return {
      status: 500,
      body: { error: "Could not place order" }
    };
  }
}

app.post("/api/orders", authenticate, (req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;
  const parsed = placeOrderSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid order confirmation",
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message
      }))
    });
  }

  const result = placeOrder(user, parsed.data.confirmationId);

  return res.status(result.status).json(result.body);
});


// Track an order owned by the authenticated user.
app.get("/api/orders/:id", authenticate, (req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;
  const orderId = Array.isArray(req.params.id)
  ? req.params.id[0]
  : req.params.id;

if (typeof orderId !== "string" || orderId.length === 0) {
  return res.status(400).json({ error: "Invalid order ID" });
}

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
    return res.status(400).json({ error: "Invalid order ID" });
  }

  const order = db.prepare(`
    SELECT o.id, o.restaurant_id, r.name AS restaurant_name, o.status,
           o.total, o.created_at, o.updated_at
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    WHERE o.id = ? AND o.user_id = ?
  `).get(orderId, user.userId) as {
    id: string;
    restaurant_id: string;
    restaurant_name: string;
    status: string;
    total: number;
    created_at: string;
    updated_at: string;
  } | undefined;

  if (!order) {
    return res.status(404).json({ error: "Order not found" });
  }

  const items = db.prepare(`
    SELECT dish_id AS dishId, dish_name AS name, unit_price AS unitPrice, quantity
    FROM order_items
    WHERE order_id = ?
    ORDER BY id ASC
  `).all(order.id) as Array<{
    dishId: string;
    name: string;
    unitPrice: number;
    quantity: number;
  }>;

  return res.status(200).json({
    order: {
      id: order.id,
      restaurantId: order.restaurant_id,
      restaurantName: order.restaurant_name,
      status: order.status,
      total: order.total,
      currency: "INR",
      createdAt: order.created_at,
      updatedAt: order.updated_at,
      items: items.map((item) => ({
        ...item,
        subtotal: item.unitPrice * item.quantity
      }))
    }
  });
});

// Cancellation is allowed only while an order is still in the placed state.
app.post("/api/orders/:id/cancel", authenticate, (req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;
  const orderId = Array.isArray(req.params.id)
  ? req.params.id[0]
  : req.params.id;

if (typeof orderId !== "string" || orderId.length === 0) {
  return res.status(400).json({ error: "Invalid order ID" });
}

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
    return res.status(400).json({ error: "Invalid order ID" });
  }

  const now = new Date().toISOString();

  try {
    db.exec("BEGIN IMMEDIATE");

    const order = db.prepare(`
      SELECT id, status, total
      FROM orders
      WHERE id = ? AND user_id = ?
    `).get(orderId, user.userId) as {
      id: string;
      status: string;
      total: number;
    } | undefined;

    if (!order) {
      db.exec("ROLLBACK");
      return res.status(404).json({ error: "Order not found" });
    }

    if (order.status !== "placed") {
      db.exec("ROLLBACK");
      return res.status(409).json({
        error: "Only orders with status 'placed' can be cancelled",
        status: order.status
      });
    }

    const updated = db.prepare(`
      UPDATE orders
      SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND user_id = ? AND status = 'placed'
    `).run(now, order.id, user.userId);

    if (Number(updated.changes) !== 1) {
      db.exec("ROLLBACK");
      return res.status(409).json({ error: "Order status changed; fetch the order and try again" });
    }

    db.exec("COMMIT");

    return res.status(200).json({
      message: "Order cancelled successfully",
      order: {
        id: order.id,
        status: "cancelled",
        total: order.total,
        currency: "INR",
        updatedAt: now
      }
    });
  } catch {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already have rolled back.
    }
    return res.status(500).json({ error: "Could not cancel order" });
  }
});

const port = Number(process.env.PORT ?? 3000);

function createTwiggyMcpServer(user: AuthenticatedUser) {
  const server = new McpServer({
    name: "twiggy-genie",
    version: "1.0.0"
  });

  server.registerTool(
    "search_restaurants",
    {
      description:
        "Search restaurants in your profile city by cuisine and open status.",
      inputSchema: {
        city: citySchema.optional(),
        cuisine: z.string().trim().min(1).max(80).optional(),
        open: z.boolean().optional()
      }
    },
    async ({ city, cuisine, open }) => {
      if (city && city !== user.profile.city) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              error: "Requested city differs from your profile city",
              profileCity: user.profile.city
            })
          }],
          isError: true
        };
      }

      const conditions = ["city = ?"];
      const params: (string | number)[] = [user.profile.city];

      if (cuisine) {
        conditions.push("instr(lower(cuisine), lower(?)) > 0");
        params.push(cuisine);
      }

      if (open !== undefined) {
        conditions.push("is_open = ?");
        params.push(open ? 1 : 0);
      }

      const restaurants = db.prepare(`
        SELECT id, name, city, cuisine, description,
               rating, open_hours, is_open, price_band
        FROM restaurants
        WHERE ${conditions.join(" AND ")}
        ORDER BY rating DESC, id ASC
        LIMIT 100
      `).all(...params);

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            count: restaurants.length,
            restaurants
          })
        }]
      };
    }
  );

  server.registerTool(
    "get_menu",
    
    {
      description:
        "Get a restaurant and its menu by restaurant ID.",
      inputSchema: {
        restaurantId: z.string().regex(/^R\d{3}$/)
      }
    },
    async ({ restaurantId }) => {
      const restaurant = db.prepare(`
        SELECT id, name, city, cuisine, rating,
               open_hours, is_open, price_band
        FROM restaurants
        WHERE id = ?
      `).get(restaurantId) as {
        id: string;
        name: string;
        city: string;
        cuisine: string;
        rating: number;
        open_hours: string;
        is_open: number;
        price_band: number;
      } | undefined;

      if (!restaurant || restaurant.city !== user.profile.city) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ error: "Restaurant not found" })
          }],
          isError: true
        };
      }
      if (restaurant.is_open !== 1) {
  return {
    content: [
      {
        type: "text",
        text: "Restaurant is currently closed"
      }
    ],
    isError: true
  };
}

      const dishes = db.prepare(`
        SELECT id, name, veg_type, jain_friendly,
               spice_level, allergens_json, price,
               prep_minutes, rating
        FROM dishes
        WHERE restaurant_id = ?
        ORDER BY name ASC, id ASC
      `).all(restaurantId) as {
        id: string;
        name: string;
        veg_type: string;
        jain_friendly: number;
        spice_level: number;
        allergens_json: string;
        price: number;
        prep_minutes: number;
        rating: number;
      }[];

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            restaurant: {
              ...restaurant,
              is_open: restaurant.is_open === 1
            },
            dishes: dishes.map((dish) => ({
              id: dish.id,
              name: dish.name,
              vegType: dish.veg_type,
              jainFriendly: dish.jain_friendly === 1,
              spiceLevel: dish.spice_level,
              allergens: JSON.parse(dish.allergens_json) as string[],
              price: dish.price,
              prepMinutes: dish.prep_minutes,
              rating: dish.rating
            }))
          })
        }]
      };
    }
  );

  server.registerTool(
    "add_to_cart",
    {
      description:
        "Add a dish to your cart after checking dietary restrictions, allergens, restaurant availability, and budget.",
      inputSchema: {
        dishId: z.string().regex(/^D\d{4}$/),
        quantity: z.number().int().min(1).max(99)
      }
    },
    async ({ dishId, quantity }) => {
      const result = addDishToCart(user, dishId, quantity);

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result.body)
        }],
        isError: result.status >= 400
      };
    }
  );

  server.registerTool(
    "preview_order",
    {
      description:
        "Validate the current cart and generate a five-minute confirmation for the user to review before placing an order.",
      inputSchema: {}
    },
    async () => {
      const cart = db.prepare(`
        SELECT id FROM carts WHERE user_id = ?
      `).get(user.userId) as { id: string } | undefined;

      if (!cart) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ error: "Your cart is empty" })
          }],
          isError: true
        };
      }

      const rows = getOrderRows(cart.id);
      const validationError = validateOrderRows(rows, user);

      if (validationError) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ error: validationError })
          }],
          isError: true
        };
      }

      const cartView = getCart(user.userId);
      const total = rows.reduce(
        (sum, row) => sum + row.price * row.quantity,
        0
      );
      const prepMinutes = Math.max(
        ...rows.map((row) => row.prep_minutes)
      );

      const createdAt = new Date();
      const expiresAt = new Date(
        createdAt.getTime() + 5 * 60 * 1000
      ).toISOString();

      const confirmationId = randomBytes(32).toString("base64url");
      const fingerprint = fingerprintCart(cart.id);

      db.prepare(`
        INSERT INTO order_confirmations (
          confirmation_id, user_id, cart_id, cart_fingerprint,
          expires_at, used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?)
      `).run(
        confirmationId,
        user.userId,
        cart.id,
        fingerprint,
        expiresAt,
        createdAt.toISOString()
      );

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            message:
              "Review this order and explicitly confirm it before placing",
            confirmationId,
            expiresAt,
            restaurant: {
              id: rows[0].restaurant_id,
              name: rows[0].restaurant_name
            },
            items: cartView.items,
            total,
            currency: "INR",
            estimatedPreparationMinutes: prepMinutes
          })
        }]
      };
    }
  );

server.registerTool(
  "place_order",
  {
    description:
      "Place an order using a valid, unexpired confirmation ID returned by preview_order. Requires explicit user confirmation before calling.",
    inputSchema: {
      confirmationId: z.string().min(20).max(100)
    }
  },
  async ({ confirmationId }) => {
    const result = placeOrder(user, confirmationId);

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result.body)
        }
      ],
      isError: result.status >= 400
    };
  }
);

server.registerTool(
  "track_order",
  {
    description:
      "Track an order belonging to the authenticated user.",
    inputSchema: {
      orderId: z.string().min(1).max(100)
    }
  },
  async ({ orderId }) => {
    const result = trackOrder(user, orderId);

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result.body)
        }
      ],
      isError: result.status >= 400
    };
  }
);

server.registerTool(
  "cancel_order",
  {
    description:
      "Cancel an order belonging to the authenticated user, only while its status is placed.",
    inputSchema: {
      orderId: z.string().min(1).max(100)
    }
  },
  async ({ orderId }) => {
    const result = cancelOrder(user, orderId);

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result.body)
        }
      ],
      isError: result.status >= 400
    };
  }
);










  server.registerTool(
    "view_cart",
    {
      description: "View the authenticated user's current shopping cart.",
      inputSchema: {}
    },
    async () => {
      const cart = getCart(user.userId);

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(cart)
        }]
      };
    }
  );


  return server;
}

app.post("/mcp", authenticate, async (req, res) => {
  const user = res.locals.authenticatedUser as AuthenticatedUser;
  const server = createTwiggyMcpServer(user);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);

    res.on("close", () => {
      void transport.close();
      void server.close();
    });
  } catch (error) {
    console.error("MCP request failed:", error);

    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error"
        },
        id: null
      });
    }

    void transport.close();
    void server.close();
  }
});

const chatRequestSchema = z.object({
  conversationId: z.string().min(1).max(100),
  message: z.string().trim().min(1).max(4000),
}).strict();

app.post("/api/chat", authenticate, async (req, res) => {
  const parsed = chatRequestSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid chat request",
      details: parsed.error.flatten(),
    });
  }

  const authorization = req.headers.authorization;
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

  if (!token) {
    return res.status(401).json({ error: "Bearer token required" });
  }

  try {
    const result = await runGenieTurn(
      token,
      parsed.data.conversationId,
      parsed.data.message,
    );

    return res.status(200).json(result);
  } catch (error) {
    console.error(
      "Genie request failed:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return res.status(502).json({
      error: "Genie could not complete the request. Please try again.",
    });
  }
});



if (process.env.NODE_ENV !== "test") {
  app.listen(port, () => {
    console.log(`Twiggy Genie API listening on http://localhost:${port}`);
  });
}

export { app };
