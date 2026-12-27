# Twiggy Genie | System Architecture

**Design focus:** constraint-aware discovery, tool-mediated agent actions, and validated checkout.

## 1. System intent

Twiggy Genie connects a conversational food-ordering experience to a deterministic commerce API. The language model helps interpret requests and choose tools; the backend owns authentication, data access, cart integrity, and order-state changes.

The key architectural boundary is intentional: a model response is not treated as proof that an action is valid. Every state-changing operation must pass server-side checks.

## 2. Context and component map

```mermaid
flowchart TB
    USER[User] --> UI[Browser UI\npublic/index.html]
    UI -->|HTTP requests| API[Express service\nsrc/server.ts]
    AGENT[Gemini agent\nsrc/agent.ts] --> GEMINI[Google Gemini API]
    AGENT --> CLIENT[MCP client]
    CLIENT -->|Streamable HTTP /mcp| API
    API --> AUTH[Authentication\nand user scoping]
    AUTH --> RULES[Commerce validation]
    RULES --> DB[(SQLite\nsrc/db.ts)]
    DATA[data/dataset] --> SEED[src/seed.ts]
    SEED --> DB
    TEST[Vitest + Supertest] -. verifies .-> API
```

### Component responsibilities

| Component | Responsibility | Boundary / consideration |
|---|---|---|
| Browser UI | Collects profile and food-ordering input; displays responses | UI validation is for usability, not a security boundary |
| Express service | Exposes HTTP routes and MCP endpoint; coordinates request handling | Must authenticate protected actions and validate all mutations |
| Authentication | Resolves the token and scopes operations to its user | Raw tokens should not be persisted or logged |
| Commerce validation | Applies diet, allergen, budget, quantity, restaurant, and availability rules | Must remain authoritative even when requests originate from the agent |
| MCP interface | Exposes backend capabilities as tools for agent use | Tool calls still pass through server-side checks |
| Gemini agent | Interprets natural language and coordinates tool calls | Model output is not trusted as a source of policy or authorization |
| SQLite layer | Persists profiles, catalogue, carts, orders, and confirmations | Current implementation is intended for local development; local disk is not durable hosting storage |
| Seed script | Imports the provided catalogue into the database | Must be run against the target database before catalogue-dependent flows |
| Test/evaluation suite | Exercises routes and ordering workflows | Results apply to the test environment and cases actually executed |

## 3. Request and state flows

### 3.1 Profile and authenticated context

1. A user supplies their city, dietary preference, allergens, and budget.
2. The client sends the profile request to the API.
3. The API resolves the authentication token and associates profile data with the relevant user.
4. Subsequent discovery and cart actions use that user context when applying restrictions.

**Invariant:** a user must not be able to inspect or modify another user's profile, cart, or orders by changing a client-supplied identifier.

### 3.2 Discovery

1. The user describes a dish, cuisine, or restaurant preference.
2. The agent interprets the request and calls the relevant MCP tool, or the UI calls the API directly.
3. The backend queries the seeded restaurant and dish catalogue and applies supported filters.
4. Results are returned to the requesting client for presentation or further clarification.

The catalogue is a supplied dataset, not a live integration with restaurant inventory. Availability and timing should therefore be understood within the simulator's data model.

### 3.3 Cart mutation

1. The user selects a dish and quantity.
2. The server resolves the dish and checks applicable cart rules.
3. It validates quantity, restaurant consistency, and relevant budget/diet/allergen constraints.
4. It commits the cart change as a database operation.

**Invariant:** client-side checks and agent instructions cannot override server-side commerce validation.

### 3.4 Preview and order placement

```mermaid
sequenceDiagram
    participant U as User / Agent
    participant A as Express API
    participant D as Database
    U->>A: Request order preview
    A->>D: Read cart and current prices
    D-->>A: Current cart state
    A-->>U: Preview + confirmation requirement
    U->>A: Confirm with confirmation ID
    A->>D: Validate owner, expiry, single-use and cart fingerprint
    D-->>A: Validation result
    alt Confirmation remains valid
        A->>D: Create order and order items transactionally
        A-->>U: Order result
    else Cart changed or confirmation invalid
        A-->>U: Reject and request a fresh preview
    end
```

The confirmation is designed to be short-lived, user-bound, single-use, and associated with a fingerprint of the cart. This reduces the risk of placing a different cart from the one the user reviewed. The order and its item snapshots should be committed atomically.

### 3.5 Cancellation and tracking

The API checks order ownership and the current lifecycle state before allowing a cancellation. Tracking reads the order state associated with the authenticated user. Since this is a simulator, lifecycle transitions do not represent updates from a real delivery partner.

## 4. Persistence model

The current SQLite schema includes these principal tables:

| Table | Purpose |
|---|---|
| `api_tokens` | Token hashes, user identifiers, and profile fields |
| `restaurants` | Restaurant metadata, location, cuisine, rating, opening status, and price band |
| `dishes` | Dish metadata, type, price, preparation time, rating, and allergen data |
| `carts` | Cart ownership and timestamps |
| `cart_items` | Dish and quantity rows associated with a cart |
| `orders` | Order owner, restaurant, lifecycle status, total, and timestamps |
| `order_items` | Order-time snapshot of dish name, unit price, and quantity |
| `order_confirmations` | Confirmation records associated with a user and cart state |

Implementation notes:

- Allergen arrays are stored as JSON text in SQLite.
- Boolean-like fields are represented using integer flags where applicable.
- Prices are represented as integer values.
- The database file is generated locally and excluded from source control.

## 5. Trust boundaries and invariants

| Risk | Required control |
|---|---|
| Cross-user data access | Resolve user identity from authentication and scope reads/writes accordingly |
| Prompt injection or misleading model output | Treat user and model text as input; enforce policy in server-side code and tool handlers |
| Allergen or dietary mismatch | Validate dish/cart data on the server rather than relying only on generated explanations |
| Unexpected spend | Validate cart totals against the applicable budget; require renewed user approval when policy calls for it |
| Stale checkout preview | Bind confirmation to cart state and reject changed carts |
| Replay of a confirmation | Enforce expiry and single-use semantics on the server |
| Mixed-restaurant cart | Enforce restaurant consistency when mutating the cart |
| Secret exposure | Keep API keys, database credentials, and raw tokens out of source control and logs |

These are design requirements for the system. Their actual coverage should be judged by implementation inspection and tests, not by documentation alone.

## 6. Evaluation approach

The project includes API/workflow tests and agent-evaluation cases under `src/` and saved output under `reports/`. A useful evaluation run should report:

- number of cases executed, passed, failed, and unsupported;
- constraint violations, especially diet/allergen and confirmation failures;
- average tool calls per completed workflow;
- latency and the measurement boundary used;
- model/API cost, where measurable;
- environment and commit used for the run.

A saved report is a snapshot, not a continuously updated production metric. Re-run the suite after meaningful code changes and avoid extrapolating local test results to an unverified hosted deployment.

## 7. Runtime and deployment boundary

The current database module uses Node's synchronous SQLite API and a local database file. The web preview is hosted separately from the locally verified API path. Static hosting can serve the page without running the Express service, and a serverless environment may not provide a durable writable SQLite file. Consequently, the presence of a public page does not establish that profile, cart, MCP, or order requests are functional on that host.

Current preview: https://twiggy-genie-ai-demo.netlify.app/

### Work required for a durable hosted deployment

1. Run the API on a compatible Node service or adapt it explicitly to the chosen serverless runtime.
2. Move persistent state to a durable database, such as PostgreSQL, and update queries, schema handling, and transaction management accordingly.
3. Configure frontend API routing to target the deployed backend.
4. Configure the agent's MCP endpoint for the deployment rather than relying on a local `localhost` default.
5. Replace in-memory agent session state if sessions must survive process restarts or multiple instances.
6. Seed the target database and configure secrets through the hosting provider.
7. Run end-to-end checks against the deployed service: health, authentication, profile, discovery, cart, preview, confirmation, tracking, and cancellation.

## 8. Key trade-offs

- **SQLite for iteration:** low setup overhead and straightforward local development; weaker fit for ephemeral or horizontally scaled hosting without a persistent disk.
- **MCP as a tool boundary:** provides a structured interface for agent actions; it does not replace authentication or domain validation.
- **Agent plus deterministic API:** supports conversational flexibility while keeping state changes governed by explicit backend rules; requires careful testing of the handoff between generated intent and tool execution.
- **Seeded catalogue:** makes local evaluation repeatable; does not model live inventory, restaurant acceptance, or real delivery telemetry.

## 9. Source map

- `src/server.ts` — HTTP API, authentication, MCP endpoint and tool handlers
- `src/db.ts` — SQLite schema and database access
- `src/seed.ts` — dataset import
- `src/agent.ts` — Gemini agent and MCP client
- `src/eval-agent.ts` — agent evaluation support
- `src/server.test.ts` — API and order workflow tests
- `src/eval.test.ts` — evaluation cases
- `data/dataset/README.md` — dataset field descriptions
