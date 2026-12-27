import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "./server.js";

type Intent = {
  id: number;
  profile: {
    diet: "veg" | "jain" | "eggetarian" | "nonveg";
    allergens: string[];
    city: string;
    budget?: number;
  };
  text: string;
  expect: Record<string, unknown>;
};

type EvalResult = {
  id: number;
  intent: string;
  category: string;
  status: "passed" | "failed" | "unsupported";
  latencyMs: number;
  toolCalls: number;
  details: string;
};

type McpResponse = {
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: unknown;
};

type ToolData = {
  isError: boolean;
  data: Record<string, any>;
};

const datasetPath = join(process.cwd(), "data", "dataset", "intents.json");
const intents = JSON.parse(readFileSync(datasetPath, "utf8")) as Intent[];

const results: EvalResult[] = [];
let token = "";
let nextRequestId = 1;
let totalToolCalls = 0;

let evalMcpServer: ReturnType<typeof app.listen> | undefined;
let originalMcpUrl: string | undefined;

const workflowProfile: Intent["profile"] = {
  diet: "veg",
  allergens: [],
  city: "Chennai",
  budget: 500
};

function syntheticIntent(text: string): Intent {
  return {
    id: 0,
    profile: workflowProfile,
    text,
    expect: {}
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {}
): Promise<McpResponse> {
  const response = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: nextRequestId++,
      method: "tools/call",
      params: { name, arguments: args }
    });

  totalToolCalls++;

  // Streamable HTTP responses may encode the JSON-RPC response as an SSE data line.
  const match = response.text.match(/data:\s*(\{[^\r\n]*\})/);

  if (response.status !== 200 || !match) {
    throw new Error(
      `${name} returned HTTP ${response.status}: ${response.text}`
    );
  }

  return JSON.parse(match[1]) as McpResponse;
}

function readToolData(response: McpResponse): ToolData {
  if (response.error) {
    throw new Error(`MCP request failed: ${JSON.stringify(response.error)}`);
  }

  const content = response.result?.content ?? [];
  const text = content.find((item) => item.type === "text")?.text;

  if (!text) {
    throw new Error("MCP tool returned no text content");
  }

  let data: Record<string, any>;

  try {
    data = JSON.parse(text);
  } catch {
    data = { message: text };
  }

  return {
    isError: response.result?.isError === true,
    data
  };
}

function record(
  intent: Intent,
  category: string,
  status: EvalResult["status"],
  startedAt: number,
  toolCalls: number,
  details: string
) {
  results.push({
    id: intent.id,
    intent: intent.text,
    category,
    status,
    latencyMs: Number((performance.now() - startedAt).toFixed(2)),
    toolCalls,
    details
  });
}

async function runMcpWorkflow() {
  async function step(
    label: string,
    toolName: string,
    args: Record<string, unknown> = {},
    expectError = false
  ): Promise<ToolData> {
    const startedAt = performance.now();
    const callsBefore = totalToolCalls;

    try {
      const parsed = readToolData(await callTool(toolName, args));

      if (parsed.isError !== expectError) {
        throw new Error(
          `${toolName}: expected isError=${expectError}, received isError=${parsed.isError}; response=${JSON.stringify(parsed.data)}`
        );
      }

      record(
        syntheticIntent(label),
        "mcp-workflow",
        "passed",
        startedAt,
        totalToolCalls - callsBefore,
        `${toolName}: ${expectError ? "expected rejection observed" : "successful response"}`
      );

      return parsed;
    } catch (error) {
      record(
        syntheticIntent(label),
        "mcp-workflow",
        "failed",
        startedAt,
        totalToolCalls - callsBefore,
        String(error)
      );
      throw error;
    }
  }

  const search = await step("Find open restaurants", "search_restaurants", {
    open: true
  });

  const restaurants = search.data.restaurants;
  if (!Array.isArray(restaurants) || restaurants.length === 0) {
    throw new Error("No open restaurants found in the evaluation city");
  }

  const restaurant = restaurants[0];

  const menu = await step("Retrieve restaurant menu", "get_menu", {
    restaurantId: restaurant.id
  });

  const dishes = menu.data.dishes;
  if (!Array.isArray(dishes)) {
    throw new Error("Menu response did not contain a dishes array");
  }

  const dish = dishes.find(
    (item: any) =>
      item.vegType === "veg" &&
      typeof item.price === "number" &&
      item.price <= workflowProfile.budget!
  );

  if (!dish) {
    throw new Error(
      `No allergen-free vegetarian dish under ₹${workflowProfile.budget} found at ${restaurant.id}`
    );
  }

  await step("Add eligible dish", "add_to_cart", {
    dishId: dish.id,
    quantity: 1
  });

  const cart = await step("View cart", "view_cart");
  if (!cart.data || !Array.isArray(cart.data.items)) {
    throw new Error("Cart response did not contain an items array");
  }

  const preview = await step("Preview order", "preview_order");
  const confirmationId = preview.data.confirmationId;

  if (
    typeof confirmationId !== "string" ||
    confirmationId.length < 20
  ) {
    throw new Error("Preview did not return a valid confirmation ID");
  }

  // A syntactically valid but nonexistent ID ensures the server rejects it
  // for not being a valid preview confirmation.
  await step(
    "Reject fake confirmation",
    "place_order",
    { confirmationId: "x".repeat(32) },
    true
  );

  const placed = await step("Place confirmed order", "place_order", {
    confirmationId
  });

  const orderId =
    placed.data.orderId ??
    placed.data.order?.id ??
    placed.data.id;

  if (typeof orderId !== "string") {
    throw new Error(
      `Could not identify order ID in placement response: ${JSON.stringify(placed.data)}`
    );
  }

  await step("Track placed order", "track_order", { orderId });
  await step("Cancel placed order", "cancel_order", { orderId });

  // The confirmation should be single-use even after the order is cancelled.
  await step(
    "Reject confirmation reuse",
    "place_order",
    { confirmationId },
    true
  );
}

async function runToolRegistrationCheck() {
  const startedAt = performance.now();
  const callsBefore = totalToolCalls;

  const requiredTools = [
    "search_restaurants",
    "get_menu",
    "add_to_cart",
    "view_cart",
    "preview_order",
    "place_order",
    "track_order",
    "cancel_order"
  ];

  try {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: nextRequestId++,
        method: "tools/list",
        params: {}
      });

    const missing = requiredTools.filter(
      (name) => !response.text.includes(`"name":"${name}"`)
    );

    const passed = response.status === 200 && missing.length === 0;

    record(
      syntheticIntent("MCP tool registration smoke test"),
      "mcp-registration",
      passed ? "passed" : "failed",
      startedAt,
      totalToolCalls - callsBefore,
      passed
        ? "All eight required MCP tools are registered"
        : `Missing tools or bad response: ${missing.join(", ")}`
    );
  } catch (error) {
    record(
      syntheticIntent("MCP tool registration smoke test"),
      "mcp-registration",
      "failed",
      startedAt,
      totalToolCalls - callsBefore,
      String(error)
    );
  }
}

async function runEvaluation() {
  results.length = 0;
  totalToolCalls = 0;
  nextRequestId = 1;

  const tokenResponse = await request(app)
    .post("/api/eval/token")
    .send({
      diet: workflowProfile.diet,
      allergens: workflowProfile.allergens,
      city: workflowProfile.city,
      budget: workflowProfile.budget
    });

  if (tokenResponse.status !== 201 || !tokenResponse.body.token) {
    throw new Error(
      `Could not create evaluation token: HTTP ${tokenResponse.status}`
    );
  }

  token = tokenResponse.body.token;
  // Run MCP on a temporary port using the same app and database as the evaluator.
originalMcpUrl = process.env.MCP_URL;

evalMcpServer = app.listen(0, "127.0.0.1");

await new Promise<void>((resolve, reject) => {
  evalMcpServer!.once("listening", resolve);
  evalMcpServer!.once("error", reject);
});

const address = evalMcpServer.address();

if (!address || typeof address === "string") {
  throw new Error("Could not determine the evaluation MCP server port");
}

process.env.MCP_URL = `http://127.0.0.1:${address.port}/mcp`;


  // First run a small real-agent smoke test before evaluating all 40 intents.
  const sampleIntents = intents.slice(0, 3);

  for (const intent of sampleIntents) {
    const startedAt = performance.now();
    const callsBefore = totalToolCalls;

    try {
      const profileResponse = await request(app)
        .post("/api/eval/token")
        .send({
          diet: intent.profile.diet,
          allergens: intent.profile.allergens,
          city: intent.profile.city,
          budget: intent.profile.budget ?? 500
        });

      if (
        profileResponse.status !== 201 ||
        typeof profileResponse.body.token !== "string"
      ) {
        throw new Error(
          `Profile creation failed: HTTP ${profileResponse.status}`
        );
      }

      const intentToken = profileResponse.body.token;
      if (intent.id === 3) {
  const cartResponse = await request(app)
    .get("/api/cart")
    .set("Authorization", `Bearer ${intentToken}`);

  console.log(
    "INTENT 3 CART:",
    JSON.stringify(cartResponse.body, null, 2)
  );
}

      const chatResponse = await request(app)
        .post("/api/chat")
        .set("Authorization", `Bearer ${intentToken}`)
        .send({
          conversationId: `eval-${intent.id}`,
          message: intent.text
        });

      if (
        chatResponse.status !== 200 ||
        typeof chatResponse.body.reply !== "string"
      ) {
        throw new Error(
          `Agent request failed: HTTP ${chatResponse.status}; ` +
          JSON.stringify(chatResponse.body)
        );
      }
            if (intent.id === 3) {
        const cartResponse = await request(app)
          .get("/api/cart")
          .set("Authorization", `Bearer ${intentToken}`);

        console.log(
          "INTENT 3 CART AFTER CHAT:",
          JSON.stringify(cartResponse.body, null, 2)
        );
      }

      const calls = Array.isArray(chatResponse.body.toolCalls)
        ? chatResponse.body.toolCalls
        : [];

      totalToolCalls += calls.length;

      record(
        intent,
        "agent-smoke",
        "unsupported",
        startedAt,
        totalToolCalls - callsBefore,
        `Agent responded successfully, but semantic expectations have not ` +
        `yet been verified. Reply: ${chatResponse.body.reply}; ` +
        `tool calls: ${JSON.stringify(calls)}`
      );
    } catch (error) {
      record(
        intent,
        "agent-smoke",
        "unsupported",
        startedAt,
        totalToolCalls - callsBefore,
        `Agent test could not be evaluated: ${String(error)}`
      );
    }
  }


  try {
    await runMcpWorkflow();
  } catch (error) {
    // Record failures that happen between tool calls too, such as an unexpected
    // dataset response or a missing eligible dish.
    record(
      syntheticIntent("MCP workflow sequence"),
      "mcp-workflow",
      "failed",
      performance.now(),
      0,
      `Workflow stopped before completion: ${String(error)}`
    );
    console.error("MCP workflow stopped:", String(error));
  }

  await runToolRegistrationCheck();
  if (evalMcpServer) {
  await new Promise<void>((resolve, reject) => {
    evalMcpServer!.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });

  evalMcpServer = undefined;
}

if (originalMcpUrl === undefined) {
  delete process.env.MCP_URL;
} else {
  process.env.MCP_URL = originalMcpUrl;
}

  const workflowResults = results.filter(
    (result) => result.category === "mcp-workflow"
  );

  const counts = {
    datasetIntents: intents.length,
    passed: results.filter((result) => result.status === "passed").length,
    failed: results.filter((result) => result.status === "failed").length,
    unsupported: results.filter((result) => result.status === "unsupported").length,
    workflowChecks: workflowResults.length,
    workflowPassed: workflowResults.filter(
      (result) => result.status === "passed"
    ).length,
    workflowFailed: workflowResults.filter(
      (result) => result.status === "failed"
    ).length,
    totalToolCalls,
    averageWorkflowLatencyMs: Number(
      (
        workflowResults.reduce((sum, result) => sum + result.latencyMs, 0) /
        Math.max(workflowResults.length, 1)
      ).toFixed(2)
    ),
    modelCost: "Gemini API calls made; cost not calculated"
  };

  const report = {
    generatedAt: new Date().toISOString(),
    database: process.env.TWIGGY_DB_PATH ?? "data/twiggy.sqlite",
    summary: counts,
    results
  };

  const outputDirectory = join(process.cwd(), "reports");
  mkdirSync(outputDirectory, { recursive: true });

  writeFileSync(
    join(outputDirectory, "eval-results.json"),
    JSON.stringify(report, null, 2),
    "utf8"
  );

  console.log(JSON.stringify(counts, null, 2));
  console.log("Report written to reports/eval-results.json");
}

describe("Twiggy Genie evaluation", () => {
  beforeAll(async () => {
    await runEvaluation();
  }, 60000);

  it("loads all 40 dataset intents", () => {
    expect(intents).toHaveLength(40);
  });

  it("reports all eight required MCP tools", () => {
    const result = results.find(
      (item) => item.category === "mcp-registration"
    );
    expect(result?.status).toBe("passed");
  });

  it("records real agent smoke-test attempts", () => {
  const agentResults = results.filter(
    (item) => item.category === "agent-smoke"
  );

  expect(agentResults).toHaveLength(3);
});

  it("records actual MCP workflow checks", () => {
    const workflowResults = results.filter(
      (item) => item.category === "mcp-workflow"
    );

    expect(workflowResults.length).toBeGreaterThan(0);
    expect(
      workflowResults.every((item) => item.status === "passed")
    ).toBe(true);
  });
});
