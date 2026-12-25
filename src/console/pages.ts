import { type Action, asRequest } from "../actions/ledger.ts";
import { html, trusted } from "../shared/html.ts";
import type { AgentKey, Connection, Suspension } from "../store/admission.ts";
import type { CallRecord, Gate } from "../store/call-log.ts";

type Html = ReturnType<typeof html>;

const STYLE = `
  :root { font: 15px/1.5 system-ui, sans-serif; color: #1d2521; background: #fbfcfb; --line: #cfd6d1; --stop: #b3341f; --quiet: #56625b; }
  body { margin: 0; } a { color: inherit; }
  header { display: flex; gap: 1.5rem; align-items: baseline; padding: .9rem 2rem; border-bottom: 1px solid var(--line); }
  header strong { margin-right: auto; } header a[aria-current] { font-weight: 600; text-underline-offset: .4rem; }
  header form { margin: 0; } main { padding: 1.5rem 2rem 4rem; max-width: 80rem; }
  h1 { font-size: 1.5rem; margin: 0 0 .25rem; } .quiet { color: var(--quiet); }
  table { border-collapse: collapse; width: 100%; margin-top: 1rem; } th { text-align: left; font-weight: 600; }
  th, td { padding: .5rem .9rem .5rem 0; border-bottom: 1px solid var(--line); vertical-align: top; }
  td { overflow-wrap: anywhere; } .number { text-align: right; font-variant-numeric: tabular-nums; }
  .nowrap { white-space: nowrap; }
  ol.gates { display: flex; list-style: none; margin: .35rem 0 0; padding: 0; width: 13rem; }
  ol.gates li { flex: 1; height: .5rem; border-right: 2px solid #fbfcfb; background: #1d2521; }
  ol.gates li.skipped { background: #aab4ae; } ol.gates li.after { background: none; box-shadow: inset 0 0 0 1px var(--line); }
  ol.gates li.stop { background: var(--stop); } .stopped { color: var(--stop); }
  .slip { border: 1px solid #1d2521; padding: 1.5rem; max-width: 34rem; margin-top: 1rem; }
  .slip h1 { overflow-wrap: anywhere; } dl { display: grid; grid-template-columns: 9rem 1fr; gap: .4rem 1rem; margin: 1.25rem 0; }
  dt { color: var(--quiet); } dd { margin: 0; overflow-wrap: anywhere; }
  button { font: inherit; padding: .55rem 1.1rem; border: 1px solid #1f5a41; background: #1f5a41; color: #fff; margin-right: .75rem; }
  button.plain { background: none; color: #1f5a41; } button.link { border: 0; background: none; color: inherit; padding: 0; margin: 0; text-decoration: underline; }
  h2 { font-size: 1.1rem; margin: 2rem 0 .25rem; } td form { display: inline; margin: 0; } code { overflow-wrap: anywhere; }
  form.row { display: flex; gap: 1rem; align-items: end; flex-wrap: wrap; } form.row label { display: grid; gap: .2rem; }
  input:not([type=hidden]) { font: inherit; padding: .45rem; border: 1px solid #8b9690; min-width: 16rem; }
  nav.filters a { margin-right: 1rem; } nav.filters a[aria-current] { font-weight: 600; text-decoration: none; }
`;

export interface Viewer {
  person: string;
  role: string;
  seesCallLog: boolean;
}

function layout(title: string, viewer: Viewer | null, current: string, body: Html): string {
  const link = (path: string, label: string) =>
    html`<a href="${path}"${path === current && trusted(' aria-current="page"')}>${label}</a>`;
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>${title} · Brindlecask console</title>
<style>${trusted(STYLE)}</style></head><body>
<header><strong>Brindlecask console</strong>${
    viewer &&
    html`${link("/actions", "Your changes")}${link("/approvals", "Approvals")}${link("/connections", "Your apps")}${viewer.seesCallLog && html`${link("/calls", "Calls")}${link("/usage", "Usage")}${link("/people", "People")}${link("/agents", "Agents")}`}
<span class="quiet">${viewer.person}</span><form method="post" action="/logout"><button class="link">Sign out</button></form>`
  }</header><main>${body}</main></body></html>`.text;
}

const time = (date: Date) => `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;

const STATUS_TEXT: Record<Action["status"], string> = {
  pending: "Waiting for your decision",
  awaiting: "Waiting for approval by somebody with more rights",
  expired: "Expired. Nothing was changed",
  executing: "Approved, waiting for the company system",
  done: "Done",
  rejected: "Rejected. Nothing was changed",
  failed: "Not done. The company system refused",
};

export const actionsPage = (viewer: Viewer, actions: Action[]) =>
  layout(
    "Your changes",
    viewer,
    "/actions",
    html`<h1>Your changes</h1><p class="quiet">Changes that an assistant prepared for you. Nobody else can approve them.</p>
${
  actions.length === 0
    ? html`<p>Nothing here yet. When you ask an assistant to change something, it shows up here for you to approve.</p>`
    : html`<table><thead><tr><th>Prepared</th><th>Change</th><th>Status</th></tr></thead><tbody>
${actions.map(
  (a) => html`<tr><td class="nowrap">${time(a.created_at)}</td>
<td><a href="/actions/${a.id}">${a.summary.title}</a></td><td>${STATUS_TEXT[a.status]}</td></tr>`,
)}</tbody></table>`
}`,
  );

const remaining = (action: Action) => {
  const minutes = Math.max(1, Math.ceil((action.expires_at.getTime() - Date.now()) / 60_000));
  const hours = Math.round(minutes / 60);
  return minutes < 90 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${hours} hours`;
};

const facts = (action: Action, mine: boolean) => html`<dl>
${action.summary.lines.map(([label, value]) => html`<dt>${label}</dt><dd>${value}</dd>`)}
${
  mine
    ? html`<dt>Prepared</dt><dd>${time(action.created_at)}, by an assistant on your behalf</dd>`
    : html`<dt>Asked for by</dt><dd>${action.person}, ${action.requested_at && time(action.requested_at)}</dd>`
}
${
  action.decided_at &&
  html`<dt>Decided</dt><dd>${time(action.decided_at)}, ${action.approver ? `by ${action.approver}` : action.decided_via === "client form" ? "in your assistant" : "on this page"}</dd>`
}
${action.result && Object.entries(action.result).map(([name, value]) => html`<dt>${name}</dt><dd>${value}</dd>`)}</dl>`;

/** The page for the person who asked. */
export const actionPage = (viewer: Viewer, action: Action, formToken: string) => {
  const shown = action.needs_approver ? asRequest(action.summary) : action.summary;
  const form = (buttons: Html) =>
    html`<form method="post" action="/actions/${action.id}"><input type="hidden" name="token" value="${formToken}">${buttons}</form>`;
  return layout(
    shown.title,
    viewer,
    "/actions",
    html`<section class="slip"><h1>${action.status === "pending" ? `${shown.title}?` : action.summary.title}</h1>
${facts(action, true)}
${
  action.status === "pending"
    ? html`${form(html`<button name="decision" value="approve">${shown.approve_label}</button>
<button class="plain" name="decision" value="reject">Reject</button>`)}
<p class="quiet">If you did not ask for this, reject it. It expires in ${remaining(action)}.</p>`
    : action.status === "awaiting"
      ? html`<p role="status"><strong>${STATUS_TEXT.awaiting}.</strong> They have ${remaining(action)}.</p>
${form(html`<button class="plain" name="decision" value="reject">Take it back</button>`)}`
      : html`<p role="status"><strong>${STATUS_TEXT[action.status]}.</strong> ${action.failure}</p>`
}</section>`,
  );
};

export const approvalsPage = (viewer: Viewer, actions: Action[]) =>
  layout(
    "Approvals",
    viewer,
    "/approvals",
    html`<h1>Approvals</h1><p class="quiet">Changes that colleagues asked for and may not make alone. You see the ones that you could make yourself.</p>
${
  actions.length === 0
    ? html`<p>Nothing waits for you. A request shows up here when a colleague asks for more than their own limit allows.</p>`
    : html`<table><thead><tr><th>Asked for</th><th>By</th><th>Change</th></tr></thead><tbody>
${actions.map(
  (a) => html`<tr><td class="nowrap">${a.requested_at && time(a.requested_at)}</td><td>${a.person}</td>
<td><a href="/approvals/${a.id}">${a.summary.title}</a></td></tr>`,
)}</tbody></table>`
}`,
  );

/** The page for somebody who is asked to approve what a colleague may not do alone. */
export const approvalPage = (viewer: Viewer, action: Action, formToken: string) =>
  layout(
    action.summary.title,
    viewer,
    "/approvals",
    html`<section class="slip"><h1>${action.summary.title}${action.status === "awaiting" && "?"}</h1>
${facts(action, false)}
${
  action.status === "awaiting"
    ? html`<form method="post" action="/approvals/${action.id}"><input type="hidden" name="token" value="${formToken}">
<button name="decision" value="approve">${action.summary.approve_label}</button>
<button class="plain" name="decision" value="reject">Reject</button></form>
<p class="quiet">${action.person} asked for this and may not do it alone. If you approve, it happens at once, in their name and with yours as the approver. It expires in ${remaining(action)}.</p>`
    : html`<p role="status"><strong>${STATUS_TEXT[action.status]}.</strong> ${action.failure}</p>`
}</section>`,
  );

/** The checks as the log shows them. A refusal over arguments is made where the records are looked at. */
const TRACK: { gate: Gate; label: string }[] = [
  { gate: "token", label: "Token" },
  { gate: "role", label: "Role" },
  { gate: "rate", label: "Rate limit" },
  { gate: "input", label: "Arguments" },
  { gate: "region", label: "Region" },
  { gate: "confirmation", label: "Confirmation" },
  { gate: "company API", label: "Company system" },
];

function track(call: CallRecord): Html {
  const stop = TRACK.findIndex(({ gate }) => gate === call.stopped_at);
  const waiting = call.outcome === "waiting" || call.outcome === "started";
  const state = (gate: Gate, i: number) => {
    if (stop >= 0) return i < stop ? "passed" : i === stop ? "stop" : "after";
    if (waiting && i >= 5) return "after";
    return gate === "confirmation" && !call.action_id ? "skipped" : "passed";
  };
  const text = stop >= 0 ? `Stopped at: ${TRACK[stop]?.label}` : waiting ? "Not finished" : "Passed every check";
  return html`<ol class="gates" role="img" aria-label="${text}" title="${text}">
${TRACK.map(({ gate }, i) => html`<li class="${state(gate, i)}"></li>`)}</ol>`;
}

const OUTCOMES = ["answered", "waiting", "denied", "limited", "invalid", "failed"];
const OUTCOME_TEXT: Record<CallRecord["outcome"], string> = {
  answered: "Answered",
  waiting: "Waiting for a decision",
  denied: "Refused",
  limited: "Over the rate limit",
  invalid: "Wrong arguments",
  failed: "Failed",
  started: "Never finished",
};

export function callsPage(
  viewer: Viewer,
  calls: CallRecord[],
  filter: { outcome?: string; person?: string; kind?: string },
  more: boolean,
) {
  const query = (changes: Record<string, string | number | undefined>) => {
    const entries = Object.entries({ ...filter, ...changes }).filter(([, value]) => value !== undefined);
    return entries.length ? `/calls?${new URLSearchParams(entries as [string, string][])}` : "/calls";
  };
  const option = (outcome: string | undefined, label: string) =>
    html`<a href="${query({ outcome })}"${filter.outcome === outcome && trusted(' aria-current="true"')}>${label}</a>`;
  return layout(
    "Calls",
    viewer,
    "/calls",
    html`<h1>Calls</h1><p class="quiet">Each bar shows the checks from left to right: ${TRACK.map((t) => t.label.toLowerCase()).join(", ")}. Red is where a call was stopped.</p>
<nav class="filters">${option(undefined, "All")}${OUTCOMES.map((o) => option(o, OUTCOME_TEXT[o as CallRecord["outcome"]]))}
<a href="${query({ kind: filter.kind ? undefined : "admin", outcome: undefined })}"${filter.kind && trusted(' aria-current="true"')}>Admin actions</a>
<a href="/audit.jsonl">Download as JSON Lines</a>
${filter.person && html`<a href="${query({ person: undefined })}">Only ${filter.person}. Show everybody</a>`}</nav>
${
  calls.length === 0
    ? html`<p>No calls match. They appear here as soon as somebody uses a tool.</p>`
    : html`<table><thead><tr><th>Time</th><th>Person</th><th>Tool</th><th>Checks</th><th>Outcome</th>
<th class="number">ms</th><th>Server</th></tr></thead><tbody>
${calls.map(
  (c) => html`<tr><td class="nowrap">${time(c.started_at)}</td>
<td><a href="${query({ person: c.person })}">${c.person}</a><br><span class="quiet">${c.role}, ${c.client}</span></td>
<td>${c.tool}<br><span class="quiet">${Object.entries(c.arguments)
    .map(([name, value]) => `${name}: ${value}`)
    .join(", ")}</span></td>
<td>${c.kind === "call" && track(c)}</td>
<td${c.stopped_at && trusted(' class="stopped"')}>${OUTCOME_TEXT[c.outcome]}<br><span class="quiet">${c.reason}</span></td>
<td class="number">${c.duration_ms}</td><td class="nowrap">${c.instance}</td></tr>`,
)}</tbody></table>${more && html`<p><a href="${query({ before: calls.at(-1)?.id })}">Older calls</a></p>`}`
}`,
  );
}

export const usagePage = (
  viewer: Viewer,
  rows: { person: string; calls: number; denied: number; limited: number; writes: number; median_ms: number }[],
) =>
  layout(
    "Usage",
    viewer,
    "/usage",
    html`<h1>Usage</h1><p class="quiet">The last 7 days, per person.</p>
${
  rows.length === 0
    ? html`<p>Nobody has used a tool in the last 7 days.</p>`
    : html`<table><thead><tr><th>Person</th><th class="number">Calls</th><th class="number">Refused</th>
<th class="number">Over the limit</th><th class="number">Changes prepared</th><th class="number">Median ms</th></tr></thead><tbody>
${rows.map(
  (r) => html`<tr><td><a href="/calls?person=${encodeURIComponent(r.person)}">${r.person}</a></td>
${[r.calls, r.denied, r.limited, r.writes, r.median_ms].map((n) => html`<td class="number">${n.toLocaleString("en-US")}</td>`)}</tr>`,
)}</tbody></table>`
}`,
  );

const hidden = (token: string, fields: Record<string, string>) =>
  html`<input type="hidden" name="token" value="${token}">${Object.entries(fields).map(
    ([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`,
  )}`;

export const connectionsPage = (viewer: Viewer, connections: Connection[], token: string) =>
  layout(
    "Your apps",
    viewer,
    "/connections",
    html`<h1>Your apps</h1><p class="quiet">Apps that have used this server in your name. The name is what the app calls itself. A disconnected app is refused at once, whatever sign-in it still holds.</p>
${
  connections.length === 0
    ? html`<p>No app has acted for you yet. One shows up here the first time it does.</p>`
    : html`<table><thead><tr><th>App</th><th>First used</th><th>Last used</th><th></th></tr></thead><tbody>
${connections.map(
  (c) => html`<tr><td>${c.client_name}<br><span class="quiet">${c.client_id}</span></td>
<td class="nowrap">${time(c.first_seen)}</td><td class="nowrap">${time(c.last_seen)}</td>
<td><form method="post" action="/connections">${hidden(token, { client_id: c.client_id })}${
    c.blocked_at
      ? html`<span class="stopped">Disconnected</span> <button class="link" name="decision" value="allow">Allow again</button>`
      : html`<button class="plain" name="decision" value="disconnect">Disconnect</button>`
  }</form></td></tr>`,
)}</tbody></table>`
}`,
  );

export const peoplePage = (
  viewer: Viewer,
  people: { person: string; role: string; regions: readonly string[]; suspension?: Suspension }[],
  token: string,
) =>
  layout(
    "People",
    viewer,
    "/people",
    html`<h1>People</h1><p class="quiet">Who the policy lets in. Suspending somebody shuts them out from the next request on, whatever the policy and the login service say, until it is lifted here.</p>
<table><thead><tr><th>Who</th><th>Role</th><th>Regions</th><th>Status</th></tr></thead><tbody>
${people.map(
  (p) => html`<tr><td>${p.person}</td><td>${p.role}</td><td>${p.regions.join(", ")}</td>
<td>${
    p.suspension
      ? html`<span class="stopped">Suspended</span> ${time(p.suspension.suspended_at)} by ${p.suspension.suspended_by}: ${p.suspension.reason}
<form method="post" action="/people">${hidden(token, { person: p.person })}<button class="link" name="decision" value="reinstate">Lift</button></form>`
      : "Active"
  }</td></tr>`,
)}</tbody></table>
<h2>Suspend somebody</h2>
<form method="post" action="/people" class="row">${hidden(token, {})}
<label>Address, or agent:name <input name="person" required></label>
<label>Reason <input name="reason" required maxlength="200"></label>
<button name="decision" value="suspend">Suspend</button></form>`,
  );

export const agentsPage = (
  viewer: Viewer,
  agents: Record<string, { role: string; regions: readonly string[]; owner: string }>,
  keys: AgentKey[],
  token: string,
  created?: { agent: string; key: string },
) =>
  layout(
    "Agents",
    viewer,
    "/agents",
    html`<h1>Agents</h1><p class="quiet">Programs that use this server without a person in front of them. The policy file names them. They sign in with a key, and whatever they want to change waits for a person's approval.</p>
${
  created &&
  html`<section class="slip" role="status"><h2>New key for ${created.agent}</h2><p><code>${created.key}</code></p>
<p>Copy it now. It is not shown again, and it cannot be read out later.</p></section>`
}
${
  Object.keys(agents).length === 0
    ? html`<p>The policy names no agent. Add one under "agents" in the policy file, then make a key for it here.</p>`
    : Object.entries(agents).map(
        ([name, agent]) => html`<h2>${name}</h2><p>${agent.role}, ${agent.regions.join(", ")}. Owner: ${agent.owner}</p>
<table><thead><tr><th>Key</th><th>Made</th><th>Expires</th><th>Last used</th><th></th></tr></thead><tbody>
${keys
  .filter((key) => key.agent === name)
  .map(
    (key) => html`<tr><td>${key.id}…</td><td class="nowrap">${time(key.created_at)} by ${key.created_by}</td>
<td class="nowrap">${time(key.expires_at)}</td><td class="nowrap">${key.last_used ? time(key.last_used) : "Never"}</td>
<td>${
      key.revoked_at
        ? html`<span class="stopped">Revoked</span>`
        : html`<form method="post" action="/agents">${hidden(token, { key_id: key.id })}<button class="plain" name="decision" value="revoke">Revoke</button></form>`
    }</td></tr>`,
  )}</tbody></table>
<form method="post" action="/agents">${hidden(token, { agent: name })}<button name="decision" value="create">Make a key</button></form>`,
      )
}`,
  );

export const signedOutPage = () =>
  layout("Signed out", null, "", html`<h1>You are signed out</h1><p><a href="/login?switch=1">Sign in again</a></p>`);

export const messagePage = (title: string, message: string, viewer: Viewer | null = null) =>
  layout(title, viewer, "", html`<h1>${title}</h1><p>${message}</p><p><a href="/">Go to the start page</a></p>`);
