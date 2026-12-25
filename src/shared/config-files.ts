import { readFileSync } from "node:fs";

export const configFile = (name: string) => new URL(`../../config/${name}`, import.meta.url);

export const readPeople = (path: string | URL = configFile("people.json")): { id: string; name: string }[] =>
  JSON.parse(readFileSync(path, "utf8"));
