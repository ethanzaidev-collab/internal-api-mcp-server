export const READ_SCOPE = "orders.read";
export const WRITE_SCOPE = "orders.write";

/** What a person reads on the consent page. */
export const SCOPE_LABELS: Record<string, string> = {
  [READ_SCOPE]: "Look up customers and orders that you can see",
  [WRITE_SCOPE]: "Prepare changes, such as a credit or a note. You confirm each one before it happens",
};
