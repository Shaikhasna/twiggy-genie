import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const orderId = "e5a4e35c-64cd-49b6-9344-e44ab3686941";
const db = new DatabaseSync("data/twiggy.sqlite");

try {
  const order = db.prepare(
    "SELECT user_id FROM orders WHERE id = ?"
  ).get(orderId);

  if (!order) {
    throw new Error("Order not found. No token was created.");
  }

  const existing = db.prepare(
    "SELECT profile_json FROM api_tokens WHERE user_id = ? LIMIT 1"
  ).get(order.user_id);

  if (!existing) {
    throw new Error("Original user profile not found. No token was created.");
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");

  db.prepare(`
    INSERT INTO api_tokens (token_hash, user_id, profile_json, created_at)
    VALUES (?, ?, ?, ?)
  `).run(
    tokenHash,
    order.user_id,
    existing.profile_json,
    new Date().toISOString()
  );

  console.log("Replacement token created for the existing order owner.");
  console.log("Save this token privately:");
  console.log(token);
} finally {
  db.close();
}
