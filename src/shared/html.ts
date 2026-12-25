const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (value: unknown) => String(value).replace(/[&<>"']/g, (char) => ENTITIES[char] as string);

class Html {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

/** Template tag that escapes every value put into it, except values that this tag produced itself. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  const render = (value: unknown): string => {
    if (value instanceof Html) return value.text;
    if (Array.isArray(value)) return value.map(render).join("");
    return value === undefined || value === null || value === false ? "" : escapeHtml(value);
  };
  return new Html(strings.reduce((out, part, i) => out + render(values[i - 1]) + part));
}

/** Marks text written in this repository as markup. Never pass it anything that came from outside. */
export const trusted = (text: string) => new Html(text);
