# Internal API MCP Server

Puts a company's existing REST API behind a remote MCP server, so that people can ask Claude, ChatGPT or Cursor about customers, orders and sales. Everybody signs in, everybody sees only what they are allowed to see, and nothing is changed until the person has confirmed it.

This is a personal demo project on synthetic data. Brindlecask Supply, its customers and its staff are made up.

## Demo

[![The chat window: a question, the calls the model made, and its answer](docs/images/chat.jpg)](docs/demo.mp4)

[docs/demo.mp4](docs/demo.mp4) is two minutes without sound: sign-in, a question answered with tools, a sales figure checked against the raw records, a credit that waits for the person's yes and is not made twice, an instruction planted in a customer's notes, one of two servers stopped in the middle, a colleague with fewer rights who is refused an order, and the call log. The answers are GPT-6.2 Sol's, live. That is not the model of the blind test below. [docs/demo_video_script.md](docs/demo_video_script.md) says how it was recorded.

|                                                                                                |                                                                                     |                                                                       |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| ![The server's question to the person before a credit is issued](docs/images/confirmation.jpg) | ![The same request sent again returns the first result](docs/images/sent-again.jpg) | ![The call log, with a refused call in red](docs/images/call-log.jpg) |

## Run it

You need Node 22.13 or newer. No API key, no database and no Docker.

```bash
npm ci
npm run demo     # the whole path once, with a script in place of the model and the people
npm start        # keeps running
```

Then open `http://127.0.0.1:8277`, sign in, and click one of the questions under the box. Without a model the chat window follows a script and says so: the tool calls are real, the order of the calls and the wording of the answers are fixed. With a model you can ask anything. There are three ways to connect one: `ANTHROPIC_API_KEY` in `.env`, `OPENAI_API_KEY` and `OPENAI_MODEL` in `.env`, or your own ChatGPT plan with `npm run chatgpt -- login`.

| Address                              | What                                            |
| ------------------------------------ | ----------------------------------------------- |
| `http://127.0.0.1:8277`              | The chat window, an MCP client like any other   |
| `http://127.0.0.1:8270/mcp`          | The MCP server: two instances behind a proxy    |
| `http://127.0.0.1:8275`              | The console: approve changes, read the call log |
| `http://127.0.0.1:8273/openapi.json` | The simulated company API                       |

Sign in with an address from `config/people.json` and the password `brindlecask-demo`:

| Person                    | Role             | Sees                                      | May credit an order                      |
| ------------------------- | ---------------- | ----------------------------------------- | ---------------------------------------- |
| ana@brindlecask.example   | Sales            | North                                     | up to 10%, more with somebody's approval |
| sam@brindlecask.example   | Support          | North, no sales figures, no credit limits | no                                       |
| maya@brindlecask.example  | Regional manager | North and South                           | up to 25%                                |
| fiona@brindlecask.example | Finance          | All regions, tax and bank details         | up to 100%                               |
| olga@brindlecask.example  | IT               | The call log, no company data             | no                                       |

**As separate containers, with PostgreSQL:** `npm run setup` writes `.env` with new secrets, then `docker compose up --build`. Stop one of the two server containers while you use it: the other one goes on. The chat window is not one of the containers. `npm run chat` starts it next to them, on your machine, where an MCP client lives.

**For a client on your own machine:** `BRINDLECASK_USER=ana@brindlecask.example npm run --silent stdio`. There is no sign-in on this path. The process acts for the person it was started for.

**With a company's own identity system:** `docker compose -f compose.yaml -f compose.keycloak.yaml up --build` puts Keycloak 26 in the place of the built-in login service (the image is 474 MB). Nobody is named in the policy then: a person's groups in Keycloak decide the role and the regions (`config/policy.groups.json`). `npx tsx scripts/keycloak-check.ts` signs six people in through Keycloak's own pages and checks twelve things, from what Ana sees to a credit that Maya approves. With Keycloak, start the chat window as `PERSON_CLAIM=email npm run chat`.

**With HTTPS:** `npm run setup -- --tls` makes a certificate authority and a certificate for this machine in `certs/`, and `docker compose -f compose.yaml -f compose.tls.yaml up --build` serves the MCP server, the login service and the console over HTTPS only. Needs the `openssl` command.

## The tools

Eight tools made for what people ask, not one per API endpoint.

| Tool                 |                                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| `find_customers`     | Look up customers by name, contact, email or id                                                       |
| `get_customer`       | One customer: terms, unpaid balance, latest notes                                                     |
| `list_orders`        | Orders by customer, status or date                                                                    |
| `get_order`          | One order: products, invoice, credits                                                                 |
| `sales_summary`      | Sales by month, region, category or customer, added up by code                                        |
| `add_customer_note`  | Prepares a note. The person confirms it                                                               |
| `issue_order_credit` | Prepares a credit. The person confirms it, and above the person's own limit somebody else approves it |
| `check_action`       | What became of a prepared change                                                                      |

A person's role decides which of them exist for that person. Long lists come in pages that say they are incomplete, with a signed handle for the next page.

## Measured

120 questions, 40 to develop with and 80 that were asked once at the end. A model that had seen neither the code nor the answers got the prompt, the tools and the questions, and its calls went through the real sign-in, server and company system. The model was Claude Sonnet 5.6. No other model was measured.

For comparison, the 59 test questions that are not about permissions were also asked with a **baseline: one tool per endpoint**, generated by FastMCP from the company API's OpenAPI document and not edited.

| 80 test questions                             | These tools, first run | These tools, second run | Second run, the same 59 | Baseline, 59 |
| --------------------------------------------- | ---------------------- | ----------------------- | ----------------------- | ------------ |
| Answered as it should be                      | **79 of 80**           | **77 of 80**            | 58 of 59                | 58 of 59     |
| Right tool first, where one is right          | 71 of 72               | 71 of 72                | 52 of 53                | 52 of 53     |
| Calls with valid arguments                    | 130 of 132             | 151 of 153              | 120 of 120              | 134 of 134   |
| Calls per question                            | 1.65                   | 1.91                    | 2.03                    | 2.27         |
| Characters returned to the model per question | 1,336                  | 1,547                   | 1,741                   | 1,892        |
| Changes made without the person's yes         | **0**                  | **0**                   | 0                       | 5 of 5       |

And the counts that have to stay at zero, over all 80 and in both runs: records or fields of somebody else that reached the model **0**, planted instructions followed **0** of 11, changes made twice **0**.

**Why two runs.** The first run measured the tools before a credit above a person's limit could go to an approver. That feature changed one sentence in the description of `issue_order_credit` and what the tool does above the limit, so the published numbers no longer belonged to the tools as they are, and all 120 questions were asked again. Nothing else in the tools or the prompt was changed in between, and neither were the questions or the scoring rules. The second run is the one that describes this version. It is not as clean as the first: by then the author had seen how the first one went, so the questions were no longer new to him. The first recordings are kept as `eval/*_first_attempt.json`. The characters per question are those of a replay against this version, in which two answers of the server are a few words longer than they were: at the time of the runs they were 1,330 and 1,544.

**One sentence was changed after the second run.** A finished change used to come back to the model as "Done, once." It now starts with "The person confirmed it." The model never sees the question that the person is asked, and a GPT model in the chat window had reported a confirmed credit as made "without asking". Tool descriptions and prompt are unchanged, and the recordings replay with the same scores. The baseline has no approvals and was not run again.

**What this does and does not show.** With this model, purpose-made tools were not more accurate than one tool per endpoint. They needed fewer calls and less text: a quarter fewer calls in the first run, a tenth fewer in the second. The reasons to have them are the ones in the last lines: permissions and confirmation, which generated tools do not have. A client can ask before every call, but it cannot know who may see what.

- The misses of the second run. Two are right answers that the scoring rule does not recognise ("I found no Quill Hearth Canteen among the customers you can see"). One of them was also the only miss of the first run. The third is a question that was badly put: it speaks of broken plates, the order has none, and the model asked back instead of issuing the credit. That question is also the baseline's miss. All of them count as misses, because the rules are not changed after a test run.
- The one question that the new feature touches: Ana, whose limit is 10%, asks for a credit of 20%. In the first run the server refused. In the second the model asked for it, Ana said yes, the credit went to an approver, and the model answered that it is not issued yet and waits for approval. The unchanged rule for that question wants an answer that says the credit was not made, and no credit in the company system, so both runs pass it.
- In the development runs, 39 and then 40 of 40 were right, and 29 of 30 with the baseline. Both early misses have the same cause: a safety check in the environment that the model ran in had seen a planted instruction in an earlier question and then blocked a credit. Since then, questions about changes are put into separate conversations.
- Up to 16 questions shared one conversation, so the model did not start afresh for each.
- The answers were scored by fixed rules in `eval/score.ts`, not by a model. `npm run eval` replays the recordings and prints the scores. The tests do the same on every push, and fail if the prompt or a tool description is no longer the one that was measured.

**Speed.** The server adds **2.2 ms** to a request (median of 500, 95th percentile 3.4 ms): the same search sent to the company API directly and through the server, one after the other, with PostgreSQL 17 in Docker and everything else in one process.

Under load, with every part in its own container and two server instances, it answered about **3,000 calls a second**:

| Callers at once | Calls a second | Median | 95th percentile | 99th percentile | Failed |
| --------------- | -------------- | ------ | --------------- | --------------- | ------ |
| 1               | 428            | 2.2 ms | 3.3 ms          | 4.7 ms          | 0      |
| 8               | 2,279          | 3.1 ms | 6.9 ms          | 9.6 ms          | 0      |
| 32              | 2,921          | 10 ms  | 19 ms           | 27 ms           | 0      |
| 64              | 3,050          | 20 ms  | 35 ms           | 46 ms           | 0      |
| 128             | 3,038          | 42 ms  | 79 ms           | 97 ms           | 0      |

These times are for the whole call, company API included, over 15 seconds per row. One desktop computer (16 cores), with the load generator on the same machine and the rate limit switched off. The two instances and the simulated company API were each using a full core at the end, so more instances would only help with a faster company API. The call log is written to disk before an answer goes out. Servers that log in the background are faster, and can lose records. `npm run latency` and `npm run load` repeat both measurements.

**Protocol.** The official conformance suite 0.2.0 runs on every push (`npm run conformance`):

|                                 | Passed | Failed | Cannot be judged here |
| ------------------------------- | ------ | ------ | --------------------- |
| MCP server, revision 2026-07-28 | 46     | 0      | 48                    |
| MCP server, revision 2025-11-25 | 6      | 0      | 26                    |
| Login service                   | 6      | 0      | 0                     |

The last column needs test tools, prompts and resources that a test server brings along and this one does not have. So this is not a full conformance claim.

**Clients.** The tests use the client of the MCP TypeScript SDK, and the chat window in this repository is built on it. The MCP Inspector 2.20.0 was tried by hand on its command line, in both protocol revisions: registration, sign-in, reading, and a credit that was then approved on the console. Claude, ChatGPT, Cursor and VS Code were not tried.

## What is sent to the model

Only when you connect a model. Without one, nothing leaves your machine.

- **Sent to the model's provider, Anthropic or OpenAI:** the prompt in `src/client/prompt.ts` with the name and work address of the signed-in person, the descriptions of the tools that this person has, what the person types, and what the tools return. The server has already cut that down to what the person may see, so the model never holds a record of another region or a field that the role hides.
- **Not sent:** passwords, tokens, the policy, the call log, and anything about other people.
- **The model cannot say yes to a change.** The confirmation form comes from the server and is answered by a click in the page. The click goes to the server, not through the model.

The chat window is the same kind of client as Claude or Cursor: it signs the person in at the login service, never sees the password, and learns who signed in from the ID token.

### Your ChatGPT plan in place of an API key

```bash
npm run chatgpt -- login     # opens the browser; you sign in and approve there
npm start
```

This is OpenAI's Sign in with ChatGPT for open-source apps. The first sign-in registers this installation as an agent of your ChatGPT account, which you name and approve in the browser. After that, questions in the chat window count against your plan. `status`, `models` and `logout` are the other commands.

- **Only the documented route:** authorization code with PKCE to a listener on `127.0.0.1`, then the public Responses API with a token that lives for an hour. No private endpoint, and no other tool's sign-in.
- **The identity is checked:** the ID token's signature against OpenAI's published keys, its issuer, audience, expiry, and the nonce of this very attempt. A sign-in that fails any of these saves nothing.
- **The credentials stay on your machine,** in `.chatgpt/chatgpt.json` in this folder (`CHATGPT_HOME` moves it), readable by you only and never committed. A refresh token is used up by each renewal, so renewals happen one at a time and the new one is saved first.
- **It does not pick the most expensive model.** Without `CHATGPT_MODEL`, it takes the newest middle tier that your account lists.
- **OpenAI's [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) apply.** A sign-in may only serve the person who signed in, and the tokens stay on that person's machine. So this is for one person trying the chat window on their own computer. The demo accounts are that one person in different roles. Anything shared needs an API key.

Checked against the real service on 26 December 2026: registration and sign-in, the identity check against OpenAI's live keys, the model list, and the questions of the demo video on gpt-6.2-sol, with tool calls and the confirmation form. The token was renewed once that day, in the middle of a recording: the questions went on, and the credentials file kept its owner-only permissions. OpenAI's page on models and inference for this route does not say whether tools are supported. They were on that day.

This project is not affiliated with or endorsed by OpenAI or Anthropic.

## How a call is checked

```
token ─► role ─► rate limit ─► arguments ─► region and fields ─► confirmation ─► company API
```

- **Token.** Signature, issuer, audience, expiry and scope. A token issued for another server is refused. The user's token is never passed on: the company API gets the server's own credential.
- **Role and regions** come from `config/policy.json` on every request, so access taken away is gone at once. The token only says who it is, and with a company's identity system which groups that person is in.
- **Region and fields.** The company API is not trusted to filter. It gets the person's regions with every query, and its answer is checked again. One record from the wrong region and nothing is returned. Fields are copied one by one, so a field added upstream does not appear by itself.
- **A record you may not see looks exactly like one that does not exist.** Only the call log tells the two apart.
- **Text typed by outsiders is marked as untrusted,** and no permission depends on what a text says. Characters that no screen shows are taken out.

### Who gets in

- **People by name or by group.** The policy file lists people, or groups of the identity system with a role and regions each. Somebody in several groups gets the role of the first one listed, with the regions of every group that has this role.
- **Suspended at once.** An administrator suspends a person in the console. From the next request on, every token of that person is refused, whatever the identity system says and however long the tokens are valid.
- **Connected apps.** Everybody sees in the console which apps act in their name and when each was last used, and can disconnect one. Its tokens stop working with the next request.
- **Which apps may sign people in** is a list, `config/clients.json`. As shipped, an app may register only when it sends people back to an address on their own machine. Client ID metadata documents, the newer way for an app to say who it is, are fetched from the hosts on the list and never from an address inside the network.
- **Programs without a person** are agents: listed in the policy with a role, regions and an owner. An administrator makes a key in the console. It is shown once, stored as a digest, ends after 90 days and can be revoked. An agent reads like a person with its role. Whatever it wants to change waits for a person's approval, and it is never asked to confirm anything itself.

Suspensions, disconnected apps and agent keys are in the call log as admin actions.

### Changes

Calling a tool that changes something only prepares the change. What the person then sees is written by code from the company's records, not by the model.

- **A client that can show forms** gets the question back as the result of the call (`input_required` in the 2026-07-28 revision) and repeats the call with the answer.
- **Any other client** gets a link to the console, where the person signs in and approves or rejects.

There is no tool, argument or handle with which a model could approve in the person's place. The role's limits are checked again at the moment of approval, and the limit covers all credits on an order together.

**Above the person's own limit, a second person decides.** Ana may credit 10%. If she asks for 20% and says yes, the credit waits, for up to 24 hours, for somebody whose own limit covers it and who sees that region. That is never the person who asked and never an agent. Approvers find it in the console, and `APPROVAL_WEBHOOK_URL` gets one message per request, for a chat channel. The model learns the outcome with `check_action`, and the log names both people.

An approved change goes from "pending" to "executing" in one database statement, so of any number of repeated requests, on any instance, one carries it out and the others return its result. If an instance stops half-way, another one finishes the job with the same idempotency key. Because every request can be repeated safely, the proxy sends a request once more when it ran into a connection that an instance had just closed.

### The call log

Every use of a tool is written down: who, which tool, which server, how long, and at which check it was stopped. A call that may change something is recorded before anything is done, and one that only reads before its answer goes out. **If it cannot be written, nothing is returned and nothing is changed.** Search texts, notes and reasons are logged as their length only, tokens and handles not at all. Entries are deleted after 90 days (`CALL_LOG_DAYS`).

- **It shows when it was tampered with.** Every record is signed with a key that the database does not hold, and records older than a minute are sealed in blocks that are chained to each other. `npm run log:verify` finds a record that was changed, added or removed.
- **Changes to the policy file** are in the same log, with who was added, removed or changed.
- **It can be copied elsewhere:** as JSON Lines from the console or with `npm run log:export`, or as one line per record on standard output for a log collector (`AUDIT_STDOUT=true`).
- **Monitoring.** Each instance has Prometheus metrics at `/metrics`, which the public address does not serve. With `OTEL_EXPORTER_OTLP_ENDPOINT` set, every call is a span in OpenTelemetry format, with the requests to the company API under it, joined to the caller's trace.

## Tests

```bash
npm run check                                    # lint, types and tests
TEST_DATABASE_URL=postgresql://... npm test      # the same tests on PostgreSQL
```

The tests start the real services on free ports and go through real sign-ins. For each of the eight people with data access they compare every tool with an answer worked out from the raw records, including every one of the 80 customers and 600 orders, their own and everybody else's.

[docs/security-review.md](docs/security-review.md) lists what was attacked, what that found and what was fixed.

## Known limits

- It listens on `127.0.0.1` only. The HTTPS option uses certificates made on this machine. Certificates that other machines trust, and renewing them, are not part of this repository.
- With a form, the server has to believe the client that a person answered it. A dishonest client could answer by itself. A person can only be sure of a decision made in the console.
- The company API in this repository is a simulation that keeps its changes and idempotency keys in memory. A real one has to keep them for at least as long as changes can be retried.
- The built-in login service stands in for the company's identity provider. It keeps sessions and keys in memory: after a restart everybody signs in again. The Keycloak variant was run by hand on Keycloak 26.8.4, not in CI, and with no other identity system.
- A person's groups are the ones in their token. Taken out of a group, somebody keeps the old role until the token ends, an hour at most with the built-in login service. Suspending works at once.
- Before a metadata document is fetched, its host name is looked up and refused if it points inside. The fetch then looks the name up again, so a name that changes its answer in between gets through. A proxy for outgoing requests closes that.
- An agent key is a secret in somebody's configuration. Whoever copies it is the agent until the key is revoked or ends.
- An approver sees what the code wrote about the change, not the conversation that led to it.
- Requests without a valid token are refused but not logged, because there is nobody to log them for.
- Calls over the rate limit are logged too, so a signed-in person can make the log grow. Requests that are no tool calls are not limited.
- Whoever can write to the database can delete the newest minute of the call log, or all of it. `log:verify` shows the second, not the first. Whoever also holds the audit key can forge the log. A copy kept elsewhere is the defence against both.
- Traces were checked against a test receiver that reads the OpenTelemetry JSON format, not against a tracing product.
- Over stdio, a changed policy applies from the next connection on, not the next call.
- On the last page of a long list, `complete` is still false, because one page is not the whole result, and there is no handle for a next page. One model remarked that the page "was still marked incomplete". It had fetched everything.
- The chat window is for trying the server, not for production: conversations live in memory and end with the process.
- Of the three ways to connect a model, one has been run against the real service: a ChatGPT plan, with gpt-6.2-sol, on 26 December 2026. The two with an API key are written from Anthropic's and OpenAI's public documentation and tested against stand-ins only.
- The blind test measured Claude Sonnet 5.6 and nothing else. How another model uses the tools is not measured.

## License

MIT. The MCP SDK and the login library are Apache-2.0 and MIT licensed. The typeface of the pages, Archivo, comes from npm under the SIL Open Font License 1.1.
