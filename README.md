# Internal API MCP Server

Puts a company's existing REST API behind a remote MCP server, so that people can ask Claude, ChatGPT or Cursor about customers and orders. Everybody signs in, and everybody sees only what they are allowed to see.

This is a personal demo project on synthetic data. Brindlecask Supply, its customers and its staff are made up.

> **Work in progress.** Sign-in, two read-only tools and the permission checks work today. Changes that a person confirms, the call log, rate limits and running several instances are not built yet.

## Run it

You need Node 22.13 or newer. No API key, no database and no Docker.

```bash
npm ci
npm run demo     # the whole path once: sign in, list tools, ask, page, get refused
npm start        # keeps running: MCP server on http://127.0.0.1:8270/mcp
```

Sign in with any address from `config/people.json` and the password `brindlecask-demo`. What each person may do is in `config/policy.json`: Ana sells in the North, Priya supports the East, Fiona in finance sees all regions.

## How a request is checked

```
MCP client ──► /mcp ──► token ──► role ──► region and fields ──► company API
                         401       tool      record looks like     service credential,
                                   absent    it does not exist     never the user's token
```

- **Token.** Signature, issuer, audience, expiry and scope. A token issued for another server is refused.
- **Role and regions** come from the policy file on every request, not from the token, so access taken away is gone at once.
- **The company API is not trusted to filter.** It gets the person's regions with every query, and its answer is checked again. One record from the wrong region and nothing is returned.
- **A record you may not see looks exactly like one that does not exist.**
- **Long lists come in pages** that say they are incomplete, with a signed handle for the next page. The server keeps no state between calls.

## Tests

```bash
npm run check    # lint, types and tests
```

The tests start the real services on free ports and go through real sign-ins. They compare every person's results with an answer worked out from the raw data, including all 80 customers for each of the eight people.

## Known limits so far

- It runs on `http://127.0.0.1`. The MCP specification requires HTTPS for a login service that is not on your own machine.
- The login service keeps its sessions and keys in memory: after a restart everybody signs in again.
- Only the scripted client in this repository has been tried. Other MCP clients: not measured.

## License

MIT
