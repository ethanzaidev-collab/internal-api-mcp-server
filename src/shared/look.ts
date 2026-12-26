import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Express } from "express";

/**
 * What the pages of the console, the login service and the chat window have in common. The idea is a wholesaler's
 * paperwork: ink on white, hairlines, a condensed face for headings as on a delivery note. Colour means something:
 * red is where something was stopped, and the one yellow sheet is a change that waits for a person's decision.
 */
export const FONT_PATH = "/assets/archivo.woff2";

let font: Buffer | undefined;

/** Archivo comes with the dependencies, so the pages look the same on every machine and load nothing from elsewhere. */
export function serveFont(app: Express) {
  app.get(FONT_PATH, (_req, res) => {
    font ??= readFileSync(
      fileURLToPath(import.meta.resolve("@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2")),
    );
    res.set("Cache-Control", "public, max-age=31536000, immutable").type("font/woff2").send(font);
  });
}

export const BASE_STYLE = `
  @font-face { font-family: Archivo; src: url(${FONT_PATH}) format("woff2"); font-weight: 100 900; font-stretch: 62% 125%; font-display: swap; }
  :root { color-scheme: light; --ink: #18211d; --paper: #fbfcfa; --rule: #cdd5cf; --quiet: #55615a; --green: #1f5a41;
    --stop: #b3341f; --sheet: #fbf2bd; --sheet-rule: #cdbf6c;
    font: 15px/1.5 Archivo, system-ui, sans-serif; color: var(--ink); background: var(--paper); }
  body { margin: 0; } a { color: inherit; text-underline-offset: .18em; }
  h1, h2, th, .label { font-stretch: 80%; }
  h1 { font-size: 1.75rem; line-height: 1.15; font-weight: 700; margin: 0 0 .35rem; }
  h2 { font-size: 1.2rem; font-weight: 650; margin: 2rem 0 .25rem; }
  .quiet { color: var(--quiet); } .stopped { color: var(--stop); } .nowrap { white-space: nowrap; }
  .number { text-align: right; font-variant-numeric: tabular-nums; }
  button, a.button { font: inherit; font-weight: 600; padding: .55rem 1.1rem; border: 1px solid var(--green); background: var(--green); color: #fff; cursor: pointer; }
  a.button { display: inline-block; text-decoration: none; }
  button.plain { background: none; color: var(--green); }
  button.link { border: 0; background: none; color: inherit; padding: 0; font-weight: inherit; text-decoration: underline; text-underline-offset: .18em; }
  button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--green); outline-offset: 2px; }
  input:not([type=hidden], [type=checkbox]), textarea { font: inherit; color: inherit; padding: .5rem .6rem; border: 1px solid #8b9690; background: #fff; }
  /* A change on paper: what will happen, to what, for how much, and who decides. */
  .sheet { background: var(--sheet); border-top: 3px solid var(--ink); padding: 1.25rem 1.5rem 1.4rem; max-width: 34rem; }
  .sheet.settled { background: none; border: 1px solid var(--rule); border-top: 3px solid var(--ink); }
  .sheet h1, .sheet h2 { font-size: 1.35rem; margin: 0; overflow-wrap: anywhere; }
  .sheet dl { display: grid; grid-template-columns: max-content 1fr; margin: 1rem 0 1.1rem; }
  .sheet dt, .sheet dd { padding: .3rem 0; border-bottom: 1px solid var(--sheet-rule); margin: 0; }
  .sheet.settled dt, .sheet.settled dd { border-color: var(--rule); }
  .sheet dt { color: var(--quiet); padding-right: 1.5rem; } .sheet dd { overflow-wrap: anywhere; }
  .sheet button { margin: 0 .6rem 0 0; } .sheet p { margin: .9rem 0 0; }
  @media (prefers-reduced-motion: no-preference) { .sheet.fresh { animation: lay .18s ease-out; } }
  @keyframes lay { from { transform: translateY(-4px); opacity: 0; } }
`;
