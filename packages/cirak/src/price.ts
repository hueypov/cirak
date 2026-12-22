/**
 * List prices, dollars per million tokens, for runs whose runner does not report a cost (T3 children, read back from
 * Claude Code's session logs). A model not here has no price: never another's. Read from the Claude API pricing
 * table, 2026-12-22. Cache writes are 1.25× input for 5 minutes and 2× for 1 hour; reads are 0.05× (Haiku 0.1×).
 */
type Rate = { readonly input: number; readonly output: number; readonly write5m: number; readonly write1h: number; readonly read: number };

const LIST: Readonly<Record<string, Rate>> = {
  "claude-opus-5-6": { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 },
  "claude-sonnet-5-6": { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, write5m: 0.125, write1h: 0.2, read: 0.01 },
};

export type Tokens = {
  readonly input: number;
  readonly output: number;
  readonly write5m: number;
  readonly write1h: number;
  readonly read: number;
};

/** A run at list price; null when the model's price is not known. */
export const usdOf = (model: string, t: Tokens): number | null => {
  const rate = LIST[model];
  if (rate === undefined) return null;
  return (
    (t.input * rate.input + t.output * rate.output + t.write5m * rate.write5m + t.write1h * rate.write1h + t.read * rate.read) /
    1_000_000
  );
};
