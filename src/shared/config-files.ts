import { readFileSync } from "node:fs";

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

export const readPeople = (path: string | URL = configFile("people.json")): Person[] =>
  JSON.parse(readFileSync(path, "utf8"));
