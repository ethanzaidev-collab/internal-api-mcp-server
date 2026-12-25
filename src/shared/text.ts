/**
 * One line of plain text for a place where a person decides something. Line breaks could fake extra lines, and
 * direction marks could make a sentence read differently from what it says.
 */
export function oneLine(text: string, maxLength = 120): string {
  const flat = text
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat;
}
