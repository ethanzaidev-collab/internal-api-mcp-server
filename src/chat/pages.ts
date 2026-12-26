import { html, trusted } from "../shared/html.ts";
import { BASE_STYLE } from "../shared/look.ts";
import type { ToolReply } from "./assistant.ts";
import type { Form } from "./connection.ts";

type Html = ReturnType<typeof html>;

const STYLE = `
  body { display: grid; grid-template-columns: 18rem 1fr; min-height: 100vh; }
  aside { border-right: 1px solid var(--rule); padding: 1.5rem 1.5rem 2rem; position: sticky; top: 0; height: 100vh; box-sizing: border-box; overflow-y: auto; }
  .mark { font-stretch: 75%; font-weight: 800; font-size: 1.5rem; line-height: 1; letter-spacing: -.01em; margin: 0; }
  .mark + p { margin: .2rem 0 1.75rem; }
  aside h2 { font-size: 1rem; margin: 1.6rem 0 .3rem; } aside p { margin: .2rem 0; overflow-wrap: anywhere; }
  aside ul { list-style: none; margin: 0; padding: 0; } aside li { padding: .22rem 0; border-bottom: 1px solid var(--rule); display: flex; justify-content: space-between; gap: .5rem; }
  aside li span { color: var(--quiet); white-space: nowrap; } aside form { margin: .4rem 0 0; }
  main { display: flex; flex-direction: column; min-width: 0; height: 100vh; }
  #transcript { flex: 1; overflow-y: auto; padding: 2rem 2.5rem 1rem; }
  #transcript > * { max-width: 50.5rem; box-sizing: border-box; }
  .turn { display: grid; grid-template-columns: 6.5rem minmax(0, 1fr); margin: 0 0 1.1rem; }
  .turn > h3 { font-size: 1rem; font-weight: 650; margin: 0; }
  .turn.you > div { font-weight: 550; }
  .turn p, .turn ul, .turn ol { margin: 0 0 .6rem; max-width: 44rem; } .turn ul, .turn ol { padding-left: 1.2rem; }
  .turn table { border-collapse: collapse; margin: .2rem 0 .8rem; }
  .turn th, .turn td { padding: .25rem 1.5rem .25rem 0; border-bottom: 1px solid var(--rule); text-align: left; }
  .turn td.number, .turn th.number { text-align: right; padding-right: 0; padding-left: 1.5rem; } .turn td { vertical-align: top; }
  .call, .sheet, .problem { margin: 0 0 .5rem 6.5rem; }
  #transcript > .call, #transcript > .problem { max-width: 44rem; } #transcript > * { scroll-margin: 1rem; }
  .call { border-left: 2px solid var(--ink); font-size: .93rem; }
  .call.stopped { border-left-color: var(--stop); }
  .call summary { display: grid; grid-template-columns: 10.5rem minmax(0, 1fr) max-content 4rem; gap: 1rem; padding: .2rem 0 .2rem .8rem; cursor: pointer; list-style: none; }
  .call summary::-webkit-details-marker { display: none; }
  .call .tool { font-weight: 650; } .call .args { color: var(--quiet); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .call pre { margin: .3rem 0 .6rem .8rem; padding: .7rem .9rem; background: #f1f4f1; font: .85rem/1.45 ui-monospace, "SF Mono", Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 22rem; overflow-y: auto; }
  mark.outside { background: none; color: inherit; border-bottom: 2px dotted var(--stop); }
  .call .legend { margin: 0 0 .6rem .8rem; }
  #transcript > .sheet { margin-top: .8rem; margin-bottom: 1.1rem; max-width: 34rem; }
  .problem { border-left: 2px solid var(--stop); padding: .2rem 0 .2rem .8rem; }
  .note { border-left: 2px solid var(--ink); padding: .2rem 0 .2rem .8rem; margin: 0 0 1.1rem 6.5rem; }
  #transcript > .note { max-width: 44rem; }
  #ask { border-top: 1px solid var(--rule); padding: 1rem 2.5rem 1.25rem; }
  #ask form { display: flex; gap: .75rem; max-width: 50.5rem; } #ask textarea { flex: 1; resize: none; height: 2.6rem; box-sizing: border-box; }
  #ask .try { margin: .7rem 0 0; max-width: 50.5rem; } #ask .try button { margin: 0 1.1rem .25rem 0; text-align: left; font-weight: 400; }
  #ask .notice { margin: 0 0 .7rem; max-width: 50.5rem; }
  #transcript > .empty { max-width: 40rem; margin-left: 6.5rem; }
  .start { grid-column: 1 / -1; max-width: 34rem; padding: 14vh 2.5rem 0; margin: 0 auto; }
  .start .mark { font-size: 3.2rem; } .start p { margin: 1rem 0; } .start .button { margin-top: .5rem; }
  @media (max-width: 760px) { body { grid-template-columns: 1fr; } aside { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--rule); }
    main { height: auto; } .turn { grid-template-columns: 1fr; } .call, .sheet, .problem, .note, #transcript > .empty { margin-left: 0; } .call summary { grid-template-columns: 1fr max-content; } .call .args, .call .number { display: none; }
    #transcript, #ask { padding-left: 1.25rem; padding-right: 1.25rem; } }
`;

const SCRIPT = `
  const log = document.getElementById("transcript"), form = document.querySelector("#ask form"), box = form.elements.text;
  const token = document.body.dataset.token;
  let seen = Number(log.dataset.seen), polling = false;
  const send = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-chat-token": token }, body: JSON.stringify(body) });
  function place({ id, html }) {
    const holder = document.createElement("template"); holder.innerHTML = html;
    const item = holder.content.firstElementChild, old = document.getElementById(id);
    if (old) { if (old.open) item.open = true; old.replaceWith(item); } else log.append(item);
    document.querySelector(".empty")?.remove(); document.querySelector(".try.starter")?.remove();
    item.scrollIntoView({ block: "nearest" });
  }
  function busy(now) { form.elements.send.disabled = now; for (const b of document.querySelectorAll(".try button")) b.disabled = now; }
  async function poll() {
    if (polling) return; polling = true;
    try {
      for (;;) {
        const answer = await fetch("/events?after=" + seen);
        if (!answer.ok) { location.reload(); return; }
        const news = await answer.json();
        news.items.forEach(place); seen = news.next; busy(news.busy);
        if (!news.busy) return;
      }
    } finally { polling = false; }
  }
  async function ask(text) {
    if (!text.trim() || form.elements.send.disabled) return;
    busy(true); box.value = "";
    const answer = await send("/ask", { text });
    if (answer.status === 401) location.reload(); else poll();
  }
  form.addEventListener("submit", (event) => { event.preventDefault(); ask(box.value); });
  box.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); ask(box.value); } });
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-ask], button[data-answer], button[data-resend]");
    if (!button) return;
    if (button.dataset.ask) ask(button.dataset.ask);
    else if (button.dataset.resend) { if (!form.elements.send.disabled) { busy(true); send("/resend", { form: button.dataset.resend }).then(poll); } }
    else { for (const b of button.parentElement.querySelectorAll("button")) b.disabled = true; send("/answer", { form: button.dataset.form, answer: button.dataset.answer }); }
  });
  if (document.body.dataset.busy === "true") { busy(true); poll(); }
  log.lastElementChild?.scrollIntoView({ block: "nearest" });
`;

const page = (title: string, body: Html, attributes: Html = html``, nonce = "") =>
  html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>${trusted(BASE_STYLE + STYLE)}</style></head>
<body${attributes}>${body}${nonce && html`<script nonce="${nonce}">${trusted(SCRIPT)}</script>`}</body></html>`.text;

export const startPage = (assistantLabel: string, problem?: string) =>
  page(
    "Brindlecask chat",
    html`<div class="start"><p class="mark">Brindlecask Supply</p>
<h1>Ask about customers, orders and sales</h1>
${problem && html`<p class="problem" role="alert">${problem}</p>`}
<p>Sign in with your Brindlecask account. What you can look up and change here is decided by the server for that account, not by this window and not by the model.</p>
<p><a class="button" href="/signin">Sign in</a></p>
<p class="quiet">${assistantLabel}. Brindlecask Supply is a fictional company, and all of its data is synthetic.</p></div>`,
  );

export interface ChatView {
  person: { id: string; name: string };
  tools: { name: string; changes: boolean }[];
  assistant: { label: string; scripted: boolean };
  suggestions: string[];
  items: string[];
  seen: number;
  busy: boolean;
  token: string;
  nonce: string;
  consoleUrl?: string;
}

export const chatPage = (view: ChatView) =>
  page(
    "Brindlecask chat",
    html`<aside><p class="mark">Brindlecask Supply</p><p class="quiet">Staff chat</p>
<h2>Signed in</h2><p>${view.person.name}</p><p class="quiet">${view.person.id}</p>
<form method="post" action="/signout"><input type="hidden" name="token" value="${view.token}"><button class="link">Sign out</button></form>
<h2>Tools your account has</h2>
${
  view.tools.length === 0
    ? html`<p class="quiet">None. This account cannot look anything up here.</p>`
    : html`<ul>${view.tools.map((tool) => html`<li>${tool.name}<span>${tool.changes ? "asks first" : "reads"}</span></li>`)}</ul>`
}
<h2>Answers come from</h2><p${view.assistant.scripted && trusted(' class="stopped"')}>${view.assistant.label}</p>
${view.consoleUrl && html`<h2>Elsewhere</h2><p><a href="${view.consoleUrl}">Console</a>: your changes, approvals, your apps</p>`}
</aside>
<main><div id="transcript" data-seen="${view.seen}" aria-live="polite">${
      view.items.length === 0
        ? html`<div class="empty"><h1>What do you want to know?</h1>
<p class="quiet">Ask in your own words${view.suggestions.length > 0 && ", or start with one of the questions below"}. Each tool call shows up here, and you can open it to see exactly what the server returned.</p></div>`
        : view.items.map(trusted)
    }</div>
<div id="ask">${
      view.assistant.scripted &&
      html`<p class="notice"><strong>No model is connected.</strong> The questions below replay a script: the calls go to the real server, the order of the calls and the wording of the answers are fixed.</p>`
    }
<form><textarea name="text" maxlength="2000" required aria-label="Your question" placeholder="${view.assistant.scripted ? "Pick a question below" : "Ask about a customer, an order or sales"}"></textarea>
<button name="send">Ask</button></form>
${
  // With a model, the questions are only a way to get started. Without one, they are all that can be asked.
  view.suggestions.length > 0 &&
  (view.assistant.scripted || view.items.length === 0) &&
  html`<p class="try${!view.assistant.scripted && " starter"}">${view.suggestions.map((s) => html`<button type="button" class="link" data-ask="${s}">${s}</button>`)}</p>`
}
</div></main>`,
    html` data-token="${view.token}" data-busy="${String(view.busy)}"`,
    view.nonce,
  );

/** Emphasis, lists and tables, as models write them. Everything else stays text. */
export function renderAnswer(text: string): Html {
  const inline = (line: string): Html =>
    html`${line
      .split(/(\*\*[^*]+\*\*|`[^`]+`)/)
      .map((part) =>
        part.startsWith("**") && part.length > 4
          ? html`<strong>${part.slice(2, -2)}</strong>`
          : part.startsWith("`") && part.length > 2
            ? html`<code>${part.slice(1, -1)}</code>`
            : part,
      )}`;
  const cells = (line: string) =>
    line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((cell) => cell.trim());
  const numeric = (cell: string) => /^[-+$€£]?[\d,.]+%?$/.test(cell.replaceAll("*", ""));
  const blocks: Html[] = [];
  const lines = text.replaceAll("\r", "").split("\n");
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] as string;
    const take = (matches: (line: string) => boolean) => {
      const taken: string[] = [];
      while (i < lines.length && matches(lines[i] as string)) taken.push(lines[i++] as string);
      return taken;
    };
    if (!line.trim()) i++;
    else if (/^\s*\|.*\|\s*$/.test(line)) {
      const [head = "", ...rows] = take((l) => /^\s*\|.*\|\s*$/.test(l)).filter((l) => !/^[\s|:-]+$/.test(l));
      const body = rows.map(cells);
      const right = cells(head).map((_, column) => body.length > 0 && body.every((row) => numeric(row[column] ?? "")));
      // Short cells stay on one line, so that a date or an order number is not broken in two.
      const cls = (column: number, cell = "") =>
        right[column] ? trusted(' class="number"') : cell.length <= 24 && trusted(' class="nowrap"');
      blocks.push(html`<table><thead><tr>${cells(head).map((cell, c) => html`<th${cls(c)}>${inline(cell)}</th>`)}</tr></thead>
<tbody>${body.map((row) => html`<tr>${row.map((cell, c) => html`<td${cls(c, cell)}>${inline(cell)}</td>`)}</tr>`)}</tbody></table>`);
    } else if (/^\s*[-*•]\s+/.test(line)) {
      blocks.push(
        html`<ul>${take((l) => /^\s*[-*•]\s+/.test(l)).map((l) => html`<li>${inline(l.replace(/^\s*[-*•]\s+/, ""))}</li>`)}</ul>`,
      );
    } else if (/^\s*\d+[.)]\s+/.test(line)) {
      blocks.push(
        html`<ol>${take((l) => /^\s*\d+[.)]\s+/.test(l)).map((l) => html`<li>${inline(l.replace(/^\s*\d+[.)]\s+/, ""))}</li>`)}</ol>`,
      );
    } else {
      const paragraph = take((l) => l.trim() !== "" && !/^\s*(\||[-*•]\s|\d+[.)]\s)/.test(l));
      blocks.push(
        html`<p>${paragraph.map((l, n) => html`${n > 0 && trusted("<br>")}${inline(l.replace(/^#+\s*/, ""))}`)}</p>`,
      );
    }
  }
  return html`${blocks}`;
}

export const questionItem = (id: string, text: string) =>
  html`<div class="turn you" id="${id}"><h3>You</h3><div><p>${text}</p></div></div>`.text;

export const answerItem = (id: string, text: string, scripted: boolean) =>
  html`<div class="turn" id="${id}"><h3>${scripted ? "Script" : "Assistant"}</h3><div>${renderAnswer(text)}</div></div>`
    .text;

export const problemItem = (id: string, text: string) =>
  html`<p class="problem" id="${id}" role="alert">${text}</p>`.text;

const short = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 48 ? `${text.slice(0, 20)}…` : text;
};

/** What a call came to, in a few words, from the result itself. */
function summary(reply: ToolReply): string {
  const data = reply.data ?? {};
  // A later page is not the whole result either, but after the last one there is nothing more to fetch.
  const more =
    typeof data.next_page_handle === "string" ? ", more to fetch" : data.complete === false ? ", the last page" : "";
  const many = (n: unknown, one: string) => `${Number(n).toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;
  if (reply.isError) return "Refused";
  if (Array.isArray(data.customers)) return `${many(data.total, "customer")}${more}`;
  if (Array.isArray(data.orders)) return `${data.orders.length} of ${many(data.total, "order")}${more}`;
  if (typeof data.sales_usd === "number")
    return `${data.sales_usd.toLocaleString("en-US", { style: "currency", currency: "USD" })}, ${many(data.orders, "order")}`;
  if (typeof data.status === "string" && typeof data.what === "string")
    return (
      {
        done: "Done",
        rejected: "Rejected, nothing changed",
        awaiting: "Waits for an approver",
        pending: "Waits for you",
      }[data.status] ?? data.status
    );
  if (typeof data.name === "string") return data.name;
  if (typeof data.order_id === "string") return data.order_id;
  return "Answered";
}

/** The result as indented JSON, with the text that outsiders typed underlined. */
function resultView(value: unknown, key = "", indent = ""): Html {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return html`[]`;
    return html`[\n${value.map((item, i) => html`${inner}${resultView(item, key, inner)}${i < value.length - 1 && ","}\n`)}${indent}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return html`{}`;
    return html`{\n${entries.map(([k, v], i) => html`${inner}${JSON.stringify(k)}: ${resultView(v, k, inner)}${i < entries.length - 1 && ","}\n`)}${indent}}`;
  }
  const text = JSON.stringify(value);
  return key.startsWith("untrusted_") && typeof value === "string"
    ? html`<mark class="outside">${text}</mark>`
    : html`${text}`;
}

export interface CallView {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Absent while the call is on its way. */
  reply?: ToolReply;
  ms?: number;
  /** True while the server's question to the person is open. */
  asking?: boolean;
}

export function callItem({ id, name, input, reply, ms, asking }: CallView): string {
  const args = Object.entries(input)
    .map(([key, value]) => `${key}: ${short(value)}`)
    .join(", ");
  const outside = reply?.data && JSON.stringify(reply.data).includes('"untrusted_');
  return html`<details class="call${reply?.isError && " stopped"}" id="${id}">
<summary><span class="tool">${name}</span><span class="args">${args}</span>
<span${reply?.isError && trusted(' class="stopped"')}>${reply ? summary(reply) : asking ? "The server asks you" : "Calling…"}</span>
<span class="number quiet">${ms !== undefined && `${ms} ms`}</span></summary>
${
  reply &&
  html`<pre>${reply.data && !reply.isError ? resultView(reply.data) : reply.text}</pre>
${outside && html`<p class="legend quiet"><mark class="outside">Underlined</mark> text was typed by people outside the company. The server marks it, and no permission depends on what it says.</p>`}`
}</details>`.text;
}

export type FormState = "open" | "yes" | "no" | "lapsed";

/** What became of the same request when it was sent a second time. */
export const resentItem = (id: string, same: boolean, what: string) =>
  html`<p class="${same ? "note" : "problem"}" id="${id}" role="status">${
    same
      ? `The server returned the result of the first time${what && ` (${what})`} and did nothing again.`
      : "The server did not return the result of the first time. That should not happen."
  }</p>`.text;

export function formItem(id: string, form: Form, state: FormState, resendable = false): string {
  const settled: Record<Exclude<FormState, "open">, string> = {
    yes: "You said yes.",
    no: "You said no. Nothing was changed.",
    lapsed: "Nobody answered in time. Nothing was changed.",
  };
  return html`<section class="sheet ${state === "open" ? "fresh" : "settled"}" id="${id}">
<h2>${state === "open" ? form.title : form.title.replace(/\?$/, "")}</h2>
<dl>${form.lines.map(([label, value]) => html`<dt>${label}</dt><dd>${value}</dd>`)}</dl>
${
  state === "open"
    ? html`<div><button data-form="${id}" data-answer="yes">${form.approveLabel}</button>
<button class="plain" data-form="${id}" data-answer="no">Reject</button></div>
<p class="quiet">The server asks you, not the model. Nothing changes until you decide.</p>`
    : html`<p role="status"><strong>${settled[state]}</strong></p>
${
  resendable &&
  html`<p class="quiet">A client that loses the reply sends its request again. <button class="link" data-resend="${id}">Send this one again</button> to see what the server does with it.</p>`
}`
}</section>`.text;
}
