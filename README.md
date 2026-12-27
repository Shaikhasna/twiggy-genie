# Twiggy Genie

**Constraint-aware food discovery and ordering through an AI agent and Model Context Protocol (MCP).**

Twiggy Genie is a food-ordering prototype built around a practical problem: a useful recommendation is not simply a popular dish. It must fit the user's location, dietary preference, allergen restrictions, and spending limit—and the ordering workflow must preserve those constraints as the user moves from discovery to checkout.

[**Open the web preview**](https://twiggy-genie-ai-demo.netlify.app/) · [**Source code**](https://github.com/Shaikhasna/twiggy-genie)

## Product thesis

Most food discovery flows optimise for finding something to eat. Twiggy Genie treats discovery and ordering as one connected decision flow: gather constraints, search the catalogue, validate cart changes, preview the order, and require explicit confirmation before placement.

The project explores how an AI interface can make this flow conversational without making the backend's business rules optional.

## Capabilities

| Area | Implementation focus |
|---|---|
| Personal food context | City, diet, allergens, and default budget associated with an authenticated user |
| Catalogue discovery | Restaurant and dish data seeded from the included six-city dataset |
| Cart integrity | Quantity and budget checks, with a single restaurant per cart |
| Order confirmation | Short-lived confirmation tied to the user and cart state before placement |
| Order lifecycle | API workflows for placing, tracking, and cancelling eligible orders |
| Agent-tool boundary | Gemini-powered agent connected to backend capabilities through MCP |
| Verification | Vitest and Supertest coverage for API routes and order workflows, plus evaluation cases |

> **Prototype boundary:** Twiggy Genie is a simulated ordering environment. It does not submit real orders to a commercial food-delivery provider.

## Architecture at a glance

```mermaid
flowchart LR
    U[User] --> W[Web interface]
    W --> A[Express API]
    G[Gemini agent] --> M[MCP client]
    M --> A
    A --> I[Authentication and rule checks]
    I --> D[(SQLite)]
    S[Restaurant and dish dataset] --> SE[Seed script]
    SE --> D
```

The web interface and agent use the backend as the enforcement boundary. The server—not just the UI or the language model—must validate user scope, cart changes, and order confirmation. See [ARCHITECTURE.md](ARCHITECTURE.md) for component responsibilities, request flows, data model, and deployment considerations.

## Technology

- **Runtime and API:** Node.js, TypeScript, Express
- **Agent integration:** Google GenAI SDK (Gemini)
- **Tool interface:** Model Context Protocol (MCP) SDK
- **Persistence:** SQLite in the current local implementation
- **Testing:** Vitest, Supertest
- **Interface:** HTML/CSS/JavaScript in `public/index.html`

## Repository map

```text
.
├── public/index.html       # Browser interface
├── src/
│   ├── server.ts           # HTTP routes, auth, MCP endpoint and tool handlers
│   ├── db.ts               # SQLite schema and database access
│   ├── seed.ts             # Loads catalogue data into the database
│   ├── agent.ts            # Gemini agent and MCP client integration
│   ├── eval-agent.ts       # Agent evaluation helpers
│   ├── server.test.ts      # API and order-workflow tests
│   └── eval.test.ts        # Evaluation tests
├── data/dataset/           # Restaurant, dish and intent data
├── reports/                # Saved evaluation output
├── ARCHITECTURE.md         # Detailed system design
└── package.json
```

## Run locally

### Prerequisites

- A Node.js version compatible with the dependencies in `package.json`
- npm
- A Gemini API key for Gemini-powered agent requests

### Setup

```bash
git clone https://github.com/Shaikhasna/twiggy-genie.git
cd twiggy-genie
npm install
```

Create a `.env` file in the repository root:

```env
GEMINI_API_KEY=your_gemini_api_key
PORT=3000
```

Then build, seed the local catalogue, and start the service:

```bash
npm run build
npm run seed
npm run dev
```

The API health endpoint is available at `http://localhost:3000/health`. For a production-style start, use `npm run start` after building.

> The local SQLite database is generated at runtime and is not committed. Run the seed command for a fresh local database.

## Tests and evaluation

Run the project's test suite:

```bash
npm test
```

On Windows, if the npm script wrapper fails in the local shell, invoke the installed binaries directly:

```powershell
& ".\node_modules\.bin\tsc.cmd"
& ".\node_modules\.bin\vitest.cmd" run src --no-file-parallelism
```

The repository's `reports/` directory contains saved evaluation snapshots. Treat those as results from the recorded run, not as a live benchmark. To make a fair comparison after code changes, rerun the tests and evaluation in the same environment and report the test scope, pass/fail counts, latency measurement method, and any unsupported cases.

## Configuration and secret handling

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` | Enables Gemini-powered agent requests |
| `PORT` | HTTP port; hosting providers may inject their own value |
| `DATABASE_URL` | Reserved for a PostgreSQL deployment/migration; the current local database implementation uses SQLite |

Never commit `.env`, API keys, database credentials, or raw authentication tokens. Configure secrets through the runtime's environment-variable settings.

## Deployment status

The public URL above currently serves the web preview. The backend's verified development path is local, using SQLite. A complete hosted deployment requires the API to run in a compatible Node environment, a database that remains available across restarts, correct frontend-to-API routing, and end-to-end verification of profile, catalogue, cart, and order actions. A page loading successfully is not by itself proof that those API flows work in production.

## Dataset

The included dataset describes 120 restaurants across Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune, along with dish records and intent examples. See [`data/dataset/README.md`](data/dataset/README.md) for field definitions and dataset notes.

## Design principles

1. **Constraints travel with the user.** Diet, allergens, and budget are part of the ordering context, not merely search keywords.
2. **The model proposes; the server validates.** Natural-language interpretation should not replace deterministic business-rule checks.
3. **Confirmation is a state transition.** Checkout should verify that the confirmed cart still matches the cart being placed.
4. **Evaluation must be reproducible.** Saved results are useful only when their test scope and execution context are clear.

## License and dataset terms

No software license is implied by this repository. Add a license only after confirming the rights to the code and included dataset.
