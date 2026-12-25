# Security review

A review of this repository by its own author, on 26 December 2026. Nobody independent has looked at it. The surfaces were listed first and then gone through one by one, by reading the code and by sending hostile requests to a running stack.

## What it found

Everything here is fixed. Each has a test that fails without the fix (`tests/hardening.test.ts`, `tests/login.test.ts`).

| Weakness                                                                                                                     | What it allowed                                                                               | Fix                                                                |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| A client name with a zero byte, or an argument name cut in the middle of a character, made the database refuse the log entry | A call to a forbidden tool was refused but left no trace in the call log                      | Names from outside are cleaned before they are stored              |
| Express answered errors with a stack trace when `NODE_ENV` was not set                                                       | File paths and library versions shown to the caller                                           | One error handler that says nothing about the inside               |
| `READ_ONLY=true` hid the tools, but changes approved earlier were still finished in the background                           | A change in the company system while the operator believed that nothing could change          | Read-only holds those back too. They go on when it is switched off |
| Invisible Unicode characters in a record were passed on to the model                                                         | Instructions that a colleague looking at the same note cannot see                             | Such characters are taken out of every result                      |
| The proxy passed on `Transfer-Encoding` together with its own `Content-Length`                                               | Requests sent in chunks were refused, and two length headers are how request smuggling starts | Headers that belong to one connection are not passed on            |
| A sign-in without a `scope` ended in `access_denied` after the password. Found by the official conformance suite             | Not a hole: some clients could not sign in                                                    | The default is the read scope                                      |

## What was looked at

| Surface              | What was tried or checked                                                                                                                                                  | Where it is tested                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Access token         | Other issuer, audience, algorithm, type, key, expired, missing claims, no scope, token of the console                                                                      | `tokens`, `login`                 |
| Sign-in              | No PKCE, `plain`, reused code, wrong verifier, foreign resource, repeated wrong passwords, foreign Host header                                                             | `login`                           |
| Role and region      | Every person with every tool, every customer and every order. A company API that ignores the filter                                                                        | `permissions`                     |
| Hidden fields        | Every role, every tool, a new field upstream                                                                                                                               | `permissions`, `tool-definitions` |
| Existence of records | The same words for "not yours" and "not there"                                                                                                                             | `permissions`                     |
| Page handles         | Changed, expired, used by another person or for another tool                                                                                                               | `paging`                          |
| Confirmation         | Yes in the arguments, yes without a question, another person's action, changed arguments, sent many times at once, no and then yes, every tool called with the action's id | `confirmation`                    |
| Limits of a role     | Several credits on one order, lowered between question and answer                                                                                                          | `confirmation`                    |
| Failure half-way     | Answer lost, request lost, server stopped, database gone                                                                                                                   | `confirmation`, `instances`       |
| Console              | Foreign Origin and Host, missing form token, redirect after sign-in, script in the texts and names that it shows                                                           | `console`                         |
| Planted instructions | 17 in notes, names and order messages. No permission depends on a text, and the blind test counts calls that follow one                                                    | `dataset`, `blind-run`            |
| Call log             | Free text, tokens and handles in it, a log that cannot be written                                                                                                          | `call-log`, `hardening`           |
|                      | A record changed, deleted, copied or added by hand, a seal removed or re-made without the key, a block marked as cleared by hand                                           | `audit`                           |
| Metrics and traces   | Names of people and records in them, metrics on the public address                                                                                                         | `audit`                           |
| Company API client   | The person's token sent upstream, internal errors passed on to the client                                                                                                  | `permissions`, `protocol`         |
|                      | Redirects are not followed, ids are encoded, an empty list of regions is never sent                                                                                        | by reading                        |
| Proxy                | Absolute and double-slash paths, large bodies, dead connections                                                                                                            | `instances`, `hardening`          |
| Containers           | Published on loopback only, no root, no capabilities, read-only file system, secrets from `.env`                                                                           | by reading                        |

## What is left

The README lists it under "Known limits".
