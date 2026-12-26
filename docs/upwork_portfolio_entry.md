# Upwork portfolio entry

The fields below fit the limits that Upwork's help page on adding a portfolio project (support.upwork.com, article 360016144974) gave on 26 December 2026: a title of up to 70 characters, a role of up to 100, a description of up to 600, and up to five skills. Upwork's own portfolio guide is said to name 40 and 300 for title and description, so a short title and a short description are given too, in case the form refuses the long ones. The numbers are the ones in the README. Keep them in step with it.

## Title

Remote MCP Server for a Company REST API: Sign-In, Permissions, Audit

(69 characters)

Short: MCP Server for an Internal REST API (35 characters)

## Your role

AI Developer (personal demo project, built end to end)

(54 characters)

## Description

Puts a company's REST API behind a remote MCP server, so staff can ask an AI assistant about customers, orders and sales. Everyone signs in with OAuth and gets only their own tools, regions and fields, enforced in code. Changes wait for the person's yes and happen once. Larger ones need a second approver. Tamper-evident call log, two stateless instances. Blind test with Claude Sonnet 5.6 on 80 held-out questions: 77 right, 0 data leaks, 0 of 11 planted instructions followed, 0 changes without a yes. 386 automated tests in CI. Personal demo, synthetic data.

(562 characters, plain text)

Short:

A remote MCP server in front of a company's REST API. Staff sign in and get only their own tools, regions and fields. Changes wait for the person's yes and happen once. Blind test with Claude Sonnet 5.6: 77 of 80 held-out questions right, 0 data leaks. Personal demo, synthetic data.

(283 characters)

## Skills to tag

AI Agent Development, API Integration, TypeScript, Node.js, OAuth

Pick the closest names the form offers. If it knows "Model Context Protocol", take that in place of Node.js.

## Content, in this order

1. Cover image: `docs/images/chat.jpg` (a question, the calls the model made, and its answer).
2. Demo video: `docs/demo.mp4` (1 min 54 s, 6.0 MB, captions on screen, no sound). If the form does not take the file, put it on YouTube and add the link.
3. `docs/images/confirmation.jpg`. Caption: Before a credit is issued, the server asks the person. The figures on the sheet are worked out by code from the company's records, not by the model.
4. `docs/images/sent-again.jpg`. Caption: The same request sent a second time returns the first result. There is no second credit.
5. `docs/images/call-log.jpg`. Caption: Every call is logged: who, which tool, which server, and in red the check that stopped it.
6. Link: https://github.com/ethanzaidev-collab/internal-api-mcp-server

The three further images follow the order of the video. The images are 1920x1079. Upwork recommends 1000x750, so check in the preview what the cover's crop leaves out.

Upwork does not allow contact details in portfolio files or on linked sites. The screenshots and the video show the demo's made-up staff (`ana@brindlecask.example` and the like), which are not real addresses but look like them.

The answers in the video are GPT-6.2 Sol's. The blind test measured Claude Sonnet 5.6. Do not join the two in one sentence.

## Longer description

Too long for the portfolio form. For a proposal, a cover letter or a profile that allows more.

**Problem.** A company wants its people to ask an AI assistant about customers, orders and sales. Its REST API was built for programs that are trusted with everything. Handing it to a model as it is means that anybody can see everything, that a sentence in a customer's note can steer the model, and that a retried request can issue a credit twice.

**Solution.** I built a remote MCP server that stands between the assistant and the API. People sign in at the company's login page (OAuth 2.1 with PKCE, with a built-in login service or Keycloak), and the server decides on every call what that person may do: which of the eight tools exist for them, which regions they see, which fields are hidden. The company API is not trusted to filter, so every answer is checked again, and a record that somebody may not see looks exactly like one that does not exist. Tools that change something only prepare the change. The server then asks the person, on a form that code wrote from the company's records, and above the person's own limit a second person has to approve. A confirmed change is carried out once, however often the request arrives and on whichever of the two stateless instances. Text typed by outsiders is marked as untrusted and no permission depends on it. Every call is written to a signed, chained log before its answer goes out, and the log shows when it was tampered with. A console lets people approve changes, see which apps act in their name, and read the log. A small chat window, itself an MCP client, is there to try it all, with a script, an API key or a ChatGPT plan behind it.

**Result.** In a blind test with Claude Sonnet 5.6, a model that had seen neither code nor answers got 80 held-out questions through the real sign-in and server: 79 were answered as they should be in the first run, and 77 in a second run after approval by a second person was added. In both runs no record or field of somebody else reached the model, 0 of 11 planted instructions were followed, no change was made without the person's yes, and none twice. A baseline with one generated tool per endpoint was as accurate on the 59 questions it could be asked (58 of 59 each) and made 5 of 5 changes without asking. The server adds 2.2 ms to a request (median) and answered about 3,000 calls a second with two instances on one desktop machine. The official MCP conformance suite passes with 0 failures on the checks that apply. 386 automated tests run in CI on every push, on an embedded database and on PostgreSQL 17, and replay the blind test. A security review by the author found nine weaknesses. All are fixed, each with a regression test. Nobody independent has reviewed it.

**Stack.** TypeScript, Node.js, MCP TypeScript SDK 2 (protocol revisions 2026-07-28 and 2025-11-25), Express, OAuth 2.1 and OpenID Connect (oidc-provider, Keycloak), PostgreSQL, Docker Compose, Prometheus metrics, OpenTelemetry traces.

This is a personal demo project on a synthetic dataset. No client data is used. The tests use the MCP SDK's client. Codex CLI and the MCP Inspector were tried by hand. Claude, the ChatGPT app, Cursor and VS Code were not tried as clients.
