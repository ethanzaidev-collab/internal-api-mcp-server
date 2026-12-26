import { existsSync, readFileSync } from "node:fs";
import type { PublishedRun } from "../../eval/report.ts";

export const configFile = (name: string) => new URL(`../../config/${name}`, import.meta.url);

/** The demo accounts of the login service. `groups` is what a company's identity system would report for them. */
export interface Person {
  id: string;
  name: string;
  groups?: string[];
}

/** Which apps may sign people in at the login service. src/login/clients.ts says what the two lists mean. */
export const readClients = (
  path: string | URL = configFile("clients.json"),
): { redirects: string[]; metadata_document_hosts: string[] } => JSON.parse(readFileSync(path, "utf8"));

/** The scores of the blind test, as `npm run eval -- --write` saved them. Nothing when the file is not there. */
export function readMeasured(): PublishedRun[] | undefined {
  const file = new URL("../../eval/published.json", import.meta.url);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

export const readPeople = (path: string | URL = configFile("people.json")): Person[] =>
  JSON.parse(readFileSync(path, "utf8"));
