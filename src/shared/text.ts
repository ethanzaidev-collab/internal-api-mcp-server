/**
 * One line of plain text for a place where a person decides something. Line breaks could fake extra lines, and
 * direction marks could make a sentence read differently from what it says.
 */
export function oneLine(text: string, maxLength = 120): string {
  const flat = text
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Counted in characters: a cut through the middle of one leaves half a character, which a database refuses.
  const characters = [...flat];
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join("")}…` : flat;
}

/**
 * Text as a person would see it. Unicode has characters that no screen shows and every model reads, and whole
 * sentences can be written in them. A colleague looking at the same record would never know that they are there.
 */
export const visibleText = (text: string) => text.replace(/[^\P{C}\n\t]/gu, "");
