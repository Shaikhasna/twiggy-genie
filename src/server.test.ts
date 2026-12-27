
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "./server.js";
import { db } from "./db.js";


describe("Twiggy Genie API and MCP", () => {
  let token = "";

  const profile = {
    diet: "veg",
    allergens: ["peanuts"],
    city: "Chennai",
    budget: 500
  };

  beforeAll(async () => {
    const response = await request(app)
      .post("/api/eval/token")
      .send(profile);

    expect(response.status).toBe(201);
    expect(response.body.token).toBeTypeOf("string");

    token = response.body.token;
  });

  afterAll(() => {
    db.close();
  });

  it("reports API health", async () => {
    const response = await request(app).get("/health");

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("ok");
  });

  it("rejects requests without authentication", async () => {
    const response = await request(app).get("/api/me");

    expect(response.status).toBe(401);
  });

  it("returns the authenticated user's profile", async () => {
    const response = await request(app)
      .get("/api/me")
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.profile.city).toBe("Chennai");
  });

  it("returns restaurants in the user's city", async () => {
    const response = await request(app)
      .get("/api/restaurants")
      .query({ city: "Chennai" })
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.restaurants.length).toBeGreaterThan(0);

    expect(
      response.body.restaurants.every(
        (restaurant: { city: string }) =>
          restaurant.city === "Chennai"
      )
    ).toBe(true);
  });

  it("rejects a malformed profile", async () => {
    const response = await request(app)
      .post("/api/eval/token")
      .send({
        ...profile,
        budget: -1
      });

    expect(response.status).toBe(400);
  });

  it("registers all eight required MCP tools", async () => {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {}
      });

    expect(response.status).toBe(200);

    const toolNames = [
      "search_restaurants",
      "get_menu",
      "add_to_cart",
      "view_cart",
      "preview_order",
      "place_order",
      "track_order",
      "cancel_order"
    ];

    for (const name of toolNames) {
      expect(response.text).toContain(`"name":"${name}"`);
    }
  });

  it("adds an eligible dish to the cart", async () => {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "add_to_cart",
          arguments: {
            dishId: "D0442",
            quantity: 1
          }
        }
      });

    expect(response.status).toBe(200);
    expect(response.text).toContain('"isError":false');
  });

  it("rejects a cart addition that exceeds the budget", async () => {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "add_to_cart",
          arguments: {
            dishId: "D0442",
            quantity: 2
          }
        }
      });

    expect(response.status).toBe(200);
    expect(response.text).toContain('"isError":true');
    expect(response.text).toContain('\\"budget\\":500');
  });

  it("creates an order preview with a confirmation ID", async () => {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "preview_order",
          arguments: {}
        }
      });

    expect(response.status).toBe(200);
    expect(response.text).toContain("confirmationId");
    expect(response.text).toContain("expiresAt");
    expect(response.text).not.toContain('"isError":true');
  });

  it("rejects an invalid order confirmation", async () => {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: {
          name: "place_order",
          arguments: {
            confirmationId: "invalid-confirmation-id-123456"
          }
        }
      });

    expect(response.status).toBe(200);
    expect(response.text).toContain('"isError":true');
    expect(response.text).toContain("Confirmation is invalid");
  });

  it("rejects a dish containing a declared allergen", async () => {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: {
          name: "add_to_cart",
          arguments: {
            dishId: "D0428",
            quantity: 1
          }
        }
      });

    expect(response.status).toBe(200);
    expect(response.text).toContain('"isError":true');
  });

it("rejects access to a closed restaurant menu", async () => {
  const response = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 25,
      method: "tools/call",
      params: {
        name: "get_menu",
        arguments: {
          restaurantId: "R078"
        }
      }
    });

  expect(response.status).toBe(200);
  expect(response.text).toContain('"isError":true');
});

it("rejects a restaurant outside the user's city", async () => {
  const response = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 26,
      method: "tools/call",
      params: {
        name: "get_menu",
        arguments: {
          restaurantId: "R001"
        }
      }
    });

  expect(response.status).toBe(200);
  expect(response.text).toContain('"isError":true');
  expect(response.text).toContain("Restaurant not found");
});

it("rejects an order confirmation after the cart changes", async () => {
  const previewResponse = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 27,
      method: "tools/call",
      params: {
        name: "preview_order",
        arguments: {}
      }
    });


  expect(previewResponse.status).toBe(200);
  expect(previewResponse.text).not.toContain('"isError":true');

  const confirmationMatch =
    previewResponse.text.match(/\\"confirmationId\\":\\"([^\\"]+)\\"/);

  expect(confirmationMatch).not.toBeNull();

  const confirmationId = confirmationMatch![1];

  // Change the existing cart directly in the test database.
  const tokenHash = createHash("sha256")
  .update(token)
  .digest("hex");

const cart = db.prepare(`
  SELECT carts.id
  FROM carts
  JOIN api_tokens ON api_tokens.user_id = carts.user_id
  WHERE api_tokens.token_hash = ?
  ORDER BY carts.rowid DESC
  LIMIT 1
`).get(tokenHash) as { id: string } | undefined;

  expect(cart).toBeDefined();

  const mutation = db.prepare(
    "UPDATE cart_items SET quantity = quantity + 1 WHERE cart_id = ?"
  ).run(cart!.id);

  expect(Number(mutation.changes)).toBeGreaterThan(0);

  const placeResponse = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 28,
      method: "tools/call",
      params: {
        name: "place_order",
        arguments: { confirmationId }
      }
    });

  expect(placeResponse.status).toBe(200);
  expect(placeResponse.text).toContain('"isError":true');
  // Restore the cart quantity for subsequent tests.
db.prepare(`
  UPDATE cart_items
  SET quantity = quantity - 1
  WHERE cart_id = ?
`).run(cart!.id);
});

it("rejects an expired order confirmation", async () => {
  const previewResponse = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 29,
      method: "tools/call",
      params: {
        name: "preview_order",
        arguments: {}
      }
    });

  expect(previewResponse.status).toBe(200);
  expect(previewResponse.text).not.toContain('"isError":true');

  const confirmationMatch =
    previewResponse.text.match(/\\"confirmationId\\":\\"([^\\"]+)\\"/);

  expect(confirmationMatch).not.toBeNull();

  const confirmationId = confirmationMatch![1];

  const tokenHash = createHash("sha256")
    .update(token)
    .digest("hex");

  const update = db.prepare(`
    UPDATE order_confirmations
    SET expires_at = ?
    WHERE confirmation_id = ?
      AND user_id = (
        SELECT user_id
        FROM api_tokens
        WHERE token_hash = ?
      )
  `).run(
    new Date(Date.now() - 60_000).toISOString(),
    confirmationId,
    tokenHash
  );

  expect(Number(update.changes)).toBe(1);

  const placeResponse = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "place_order",
        arguments: { confirmationId }
      }
    });



  expect(placeResponse.status).toBe(200);
  expect(placeResponse.text).toContain('"isError":true');
  expect(placeResponse.text.toLowerCase()).toContain("expir");
});

it("does not allow an order confirmation to be reused", async () => {
  const previewResponse = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "preview_order",
        arguments: {}
      }
    });

  expect(previewResponse.status).toBe(200);
  expect(previewResponse.text).not.toContain('"isError":true');

  const confirmationMatch =
    previewResponse.text.match(/\\"confirmationId\\":\\"([^\\"]+)\\"/);

  expect(confirmationMatch).not.toBeNull();

  const confirmationId = confirmationMatch![1];

  const firstPlacement = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "place_order",
        arguments: { confirmationId }
      }
    });

  expect(firstPlacement.status).toBe(200);
  expect(firstPlacement.text).not.toContain('"isError":true');

  const secondPlacement = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: {
        name: "place_order",
        arguments: { confirmationId }
      }
    });

  expect(secondPlacement.status).toBe(200);
  expect(secondPlacement.text).toContain('"isError":true');
});
it("keeps one user's cart isolated from another user", async () => {
  const secondUserResponse = await request(app)
    .post("/api/eval/token")
    .send({
      diet: "veg",
      allergens: [],
      city: "Chennai",
      budget: 500
    });

  expect(secondUserResponse.status).toBe(201);

  const secondToken = secondUserResponse.body.token as string;

  const secondCartResponse = await request(app)
    .get("/api/cart")
    .set("Authorization", `Bearer ${secondToken}`);

  expect(secondCartResponse.status).toBe(200);
  expect(secondCartResponse.body.items).toEqual([]);
  expect(secondCartResponse.body.total).toBe(0);
});

it("rejects another user's order confirmation", async () => {
  const addDishResponse = await request(app)
  .post("/mcp")
  .set("Authorization", `Bearer ${token}`)
  .set("Accept", "application/json, text/event-stream")
  .send({
    jsonrpc: "2.0",
    id: 39,
    method: "tools/call",
    params: {
      name: "add_to_cart",
      arguments: {
        dishId: "D0442",
        quantity: 1
      }
    }
  });

expect(addDishResponse.status).toBe(200);
expect(addDishResponse.text).toContain('"isError":false');
  const previewResponse = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: {
        name: "preview_order",
        arguments: {}
      }
    });

  expect(previewResponse.status).toBe(200);
  expect(previewResponse.text).not.toContain('"isError":true');

  const confirmationMatch =
    previewResponse.text.match(/\\"confirmationId\\":\\"([^\\"]+)\\"/);

  expect(confirmationMatch).not.toBeNull();

  const confirmationId = confirmationMatch![1];

  const secondUserResponse = await request(app)
    .post("/api/eval/token")
    .send({
      diet: "veg",
      allergens: [],
      city: "Chennai",
      budget: 500
    });

  expect(secondUserResponse.status).toBe(201);

  const secondToken = secondUserResponse.body.token as string;

  const placementResponse = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${secondToken}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: {
        name: "place_order",
        arguments: { confirmationId }
      }
    });

  expect(placementResponse.status).toBe(200);
  expect(placementResponse.text).toContain('"isError":true');
});
it("prevents another user from tracking an order", async () => {
  const secondUserResponse = await request(app)
    .post("/api/eval/token")
    .send({
      diet: "veg",
      allergens: [],
      city: "Chennai",
      budget: 500
    });

  expect(secondUserResponse.status).toBe(201);
  const secondToken = secondUserResponse.body.token as string;

  // Find an order belonging to the first user.
  const tokenHash = createHash("sha256")
    .update(token)
    .digest("hex");

  const firstUser = db.prepare(
    "SELECT user_id FROM api_tokens WHERE token_hash = ?"
  ).get(tokenHash) as { user_id: string };

  const order = db.prepare(
    "SELECT id FROM orders WHERE user_id = ? ORDER BY rowid DESC LIMIT 1"
  ).get(firstUser.user_id) as { id: string } | undefined;

  // Skip no security check: create an order if the test database has none.
  if (!order) {
    const addResponse = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: {
          name: "add_to_cart",
          arguments: { dishId: "D0442", quantity: 1 }
        }
      });

    expect(addResponse.text).toContain('"isError":false');

    const preview = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: {
          name: "preview_order",
          arguments: {}
        }
      });

    const match = preview.text.match(
      /\\"confirmationId\\":\\"([^\\"]+)\\"/
    );
    expect(match).not.toBeNull();

    const placement = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 52,
        method: "tools/call",
        params: {
          name: "place_order",
          arguments: { confirmationId: match![1] }
        }
      });

    expect(placement.text).not.toContain('"isError":true');
  }

  const latestOrder = db.prepare(
    "SELECT id FROM orders WHERE user_id = ? ORDER BY rowid DESC LIMIT 1"
  ).get(firstUser.user_id) as { id: string } | undefined;

  expect(latestOrder).toBeDefined();

  const response = await request(app)
    .get(`/api/orders/${latestOrder!.id}`)
    .set("Authorization", `Bearer ${secondToken}`);

  expect(response.status).toBe(404);
});




});

