import { html, trusted } from "../shared/html.ts";
import { SCOPE_LABELS } from "../shared/scopes.ts";

const STYLE = `
  :root { color-scheme: light; font: 16px/1.5 system-ui, sans-serif; color: #1d2521; background: #eef1ee; }
  body { margin: 0; display: grid; place-items: center; min-height: 100vh; }
  main { background: #fff; border-top: 4px solid #1f5a41; padding: 2rem; width: min(26rem, calc(100vw - 6rem)); }
  h1 { font-size: 1.35rem; line-height: 1.3; margin: 0 0 1rem; }
  label { display: block; margin: 1rem 0 .25rem; font-weight: 600; }
  input:not([type=checkbox]) { box-sizing: border-box; width: 100%; padding: .6rem; font: inherit; border: 1px solid #8b9690; }
  li { margin: .5rem 0; } ul { padding-left: 1.2rem; }
  li label { display: inline; font-weight: 400; }
  button { font: inherit; padding: .6rem 1.1rem; margin: 1.5rem .75rem 0 0; border: 1px solid #1f5a41; background: #1f5a41; color: #fff; }
  button.plain { background: none; color: #1f5a41; }
  .error { border-left: 4px solid #b3341f; padding-left: .75rem; }
  .quiet { color: #56625b; font-size: .9rem; } code { overflow-wrap: anywhere; }
`;

const page = (title: string, body: ReturnType<typeof html>) =>
  html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>${trusted(STYLE)}</style>
</head><body><main>${body}</main></body></html>`.text;

export const signInPage = (uid: string, people: { id: string; name: string }[], error?: string) =>
  page(
    "Sign in to Brindlecask Supply",
    html`<h1>Sign in to Brindlecask Supply</h1>
${error && html`<p class="error" role="alert">${error}</p>`}
<form method="post" action="/interaction/${uid}/login">
<label for="login">Work email</label>
<input id="login" name="login" type="email" autocomplete="username" required autofocus list="people">
<datalist id="people">${people.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</datalist>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button>Sign in</button></form>
<p class="quiet">Brindlecask Supply is a fictional company. The README lists its demo accounts and their password.</p>`,
  );

export interface ConsentDetails {
  uid: string;
  person: string;
  /** Chosen by whoever registered the client, so it proves nothing. The redirect address is shown next to it. */
  clientName: string;
  redirectUri: string;
  scopes: string[];
  optional: (scope: string) => boolean;
}

export const consentPage = ({ uid, person, clientName, redirectUri, scopes, optional }: ConsentDetails) =>
  page(
    "Allow access",
    html`<h1>Allow “${clientName}” to use Brindlecask data as you?</h1>
<p>You are signed in as ${person}. It will be able to:</p>
<form method="post" action="/interaction/${uid}/consent"><ul>
${scopes.map((scope) =>
  optional(scope)
    ? html`<li><input type="checkbox" id="${scope}" name="scope" value="${scope}" checked>
<label for="${scope}">${SCOPE_LABELS[scope] ?? scope}</label></li>`
    : html`<li><input type="hidden" name="scope" value="${scope}">${SCOPE_LABELS[scope] ?? scope}</li>`,
)}</ul>
<p class="quiet">After you allow it, you go to <code>${new URL(redirectUri).origin}</code>. If you did not start this from an
app you know, choose Cancel.</p>
<button name="decision" value="allow">Allow access</button>
<button class="plain" name="decision" value="cancel">Cancel</button></form>`,
  );

export const problemPage = (message: string) =>
  page("Sign-in stopped", html`<h1>Sign-in stopped</h1><p>${message}</p>`);
