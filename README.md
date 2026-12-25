# Internal API MCP Server

Puts a company's existing REST API behind a remote MCP server, so that people can ask Claude, ChatGPT or Cursor about customers, orders and sales. Everybody signs in, everybody sees only what they are allowed to see, and nothing is changed until the person has confirmed it.

This is a personal demo project on synthetic data. Brindlecask Supply, its customers and its staff are made up.

> **Work in progress.** Everything described below works and is tested with a scripted client. How well models use the tools has not been measured yet, and no other MCP client has been tried.

## Run it

You need Node 22.13 or newer. No API key, no database and no Docker.

```bash
npm ci
npm run demo     # the whole path once, with a script in place of the model and the people
npm start        # keeps running
```

| Address                              | What                                            |
| ------------------------------------ | ----------------------------------------------- |
| `http://127.0.0.1:8270/mcp`          | The MCP server: two instances behind a proxy    |
| `http://127.0.0.1:8275`              | The console: approve changes, read the call log |
| `http://127.0.0.1:8273/openapi.json` | The simulated company API                       |

Sign in with an address from `config/people.json` and the password `brindlecask-demo`:

| Person                    | Role             | Sees                                      | May credit an order |
| ------------------------- | ---------------- | ----------------------------------------- | ------------------- |
| ana@brindlecask.example   | Sales            | North                                     | up to 10%           |
| sam@brindlecask.example   | Support          | North, no sales figures, no credit limits | no                  |
| maya@brindlecask.example  | Regional manager | North and South                           | up to 25%           |
| fiona@brindlecask.example | Finance          | All regions, tax and bank details         | up to 100%          |
| olga@brindlecask.example  | IT               | The call log, no company data             | no                  |

**As separate containers, with PostgreSQL:** `npm run setup` writes `.env` with new secrets, then `docker compose up --build`. Stop one of the two server containers while you use it: the other one goes on.

**For a client on your own machine:** `BRINDLECASK_USER=ana@brindlecask.example npm run --silent stdio`. There is no sign-in on this path. The process acts for the person it was started for.

## The tools

Eight tools made for what people ask, not one per API endpoint.

| Tool                 |                                                                |
| -------------------- | -------------------------------------------------------------- |
| `find_customers`     | Look up customers by name, contact, email or id                |
| `get_customer`       | One customer: terms, unpaid balance, latest notes              |
| `list_orders`        | Orders by customer, status or date                             |
| `get_order`          | One order: products, invoice, credits                          |
| `sales_summary`      | Sales by month, region, category or customer, added up by code |
| `add_customer_note`  | Prepares a note. The person confirms it                        |
| `issue_order_credit` | Prepares a credit. The person confirms it                      |
| `check_action`       | What became of a prepared change                               |

A person's role decides which of them exist for that person. Long lists come in pages that say they are incomplete, with a signed handle for the next page.

## How a call is checked

```
token ─► role ─► rate limit ─► arguments ─► region and fields ─► confirmation ─► company API
```

- **Token.** Signature, issuer, audience, expiry and scope. A token issued for another server is refused. The user's token is never passed on: the company API gets the server's own credential.
- **Role and regions** come from `config/policy.json` on every request, not from the token, so access taken away is gone at once.
- **Region and fields.** The company API is not trusted to filter. It gets the person's regions with every query, and its answer is checked again. One record from the wrong region and nothing is returned. Fields are copied one by one, so a field added upstream does not appear by itself.
- **A record you may not see looks exactly like one that does not exist.** Only the call log tells the two apart.
- **Text typed by outsiders is marked as untrusted,** and no permission depends on what a text says.

### Changes

Calling a tool that changes something only prepares the change. What the person then sees is written by code from the company's records, not by the model.

- **A client that can show forms** gets the question back as the result of the call (`input_required` in the 2026-07-28 revision) and repeats the call with the answer.
- **Any other client** gets a link to the console, where the person signs in and approves or rejects.

There is no tool, argument or handle with which a model could approve in the person's place. The role's limits are checked again at the moment of approval, and the limit covers all credits on an order together.

An approved change goes from "pending" to "executing" in one database statement, so of any number of repeated requests, on any instance, one carries it out and the others return its result. If an instance stops half-way, another one finishes the job with the same idempotency key.

### The call log

Every use of a tool is written down before anything is done: who, which tool, which server, how long, and at which check it was stopped. **If it cannot be written, nothing is returned and nothing is changed.** Search texts, notes and reasons are logged as their length only, tokens and handles not at all. Entries are deleted after 90 days (`CALL_LOG_DAYS`).

## Tests

```bash
npm run check                                    # lint, types and tests
TEST_DATABASE_URL=postgresql://... npm test      # the same tests on PostgreSQL
```

The tests start the real services on free ports and go through real sign-ins. For each of the eight people with data access they compare every tool with an answer worked out from the raw records, including every one of the 80 customers and 600 orders, their own and everybody else's.

## Known limits

- It runs on `http://127.0.0.1`. The MCP specification requires HTTPS for a login service that is not on your own machine.
- With a form, the server has to believe the client that a person answered it. A dishonest client could answer by itself. A person can only be sure of a decision made in the console.
- The company API in this repository is a simulation that keeps its changes and idempotency keys in memory. A real one has to keep them for at least as long as changes can be retried.
- The login service stands in for the company's identity provider. It keeps sessions and keys in memory: after a restart everybody signs in again.
- Requests without a valid token are refused but not logged, because there is nobody to log them for.
- Whoever can write to the database can change the call log.
- Over stdio, a changed policy applies from the next connection on, not the next call.

## License

MIT. The MCP SDK and the login library are Apache-2.0 and MIT licensed.
