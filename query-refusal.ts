/**
 * The search language's answers (RFC-031), said ONE way by every tool that takes it: a refused query (a 422 naming the
 * token it stopped at), and the query as the server read it.
 */
import type { SearchRefusal } from "./vendor/einweave-agent-sdk/index.js";
import { stripControlChars } from "./control-chars";

type QueryCode = Exclude<SearchRefusal["code"], "invalid_param">;
type Body = Record<string, unknown>;

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map(stripControlChars) : []);

/** One entry per code the server sends: a code the SDK adds and this lacks is a type error. */
const TEXT: Record<QueryCode, (token: string, b: Body) => string> = {
  unresolved_filter: (token, b) => {
    // A key with nothing after it yet (`is:`, `in:`): not a miss, a question.
    if (token.endsWith(":")) return `Pick a value for ${token}`;
    const s = strs(b.suggestions);
    return `Nothing you can read matches ${token}.` + (s.length ? ` Did you mean: ${s.join(", ")}?` : "");
  },
  unknown_filter: (token, b) => `${token} is not a filter. Filters: ${strs(b.keys).map((k) => `${k}:`).join(" ")}`,
  negated_filter: (token) => `A filter cannot be negated: ${token}. -word leaves out a word; name the values you want instead (comma = any of).`,
  conflicting_filter: (token, b) => `${token} contradicts ${typeof b.conflicts === "string" ? stripControlChars(b.conflicts) : "another filter"}: nothing can match both.`,
  bad_value: (token, b) => `${token} is not a value it takes.` + (strs(b.expected).length ? ` Expected: ${strs(b.expected).join(", ")}.` : ""),
  bad_date: (token) => `${token} is not a date: use YYYY-MM-DD.`,
  empty_query: () => "Type a word or a filter to search.",
  query_too_long: () => "That query is too long: use fewer words or filters.",
};

/** What was wrong and what would work; null when `body` is no query refusal. */
export function queryRefusalText(body: unknown): string | null {
  const b = body as Body | null;
  if (!b || typeof b !== "object" || typeof b.code !== "string" || !Object.hasOwn(TEXT, b.code)) return null;
  return TEXT[b.code as QueryCode](typeof b.token === "string" ? stripControlChars(b.token) : "", b);
}

/** The same as a thrown error's text, which has no `suggestions` field beside it. */
export function queryRefusalError(status: number, body: unknown): string | null {
  const text = queryRefusalText(body);
  if (text === null) return null;
  const b = body as Body & { code: string };
  const s = strs(b.suggestions);
  return `einweave refused (${status} ${b.code}) — ${text}` + (s.length && !text.includes(s[0]!) ? ` (${s.join(", ")})` : "");
}

/** The query as the server read it. Its echo has one filter per VALUE (`kind:bug,task` twice): each token once here. Tokens carry names people chose: control characters stripped. */
export function queryEchoView(q: { text?: unknown; filters?: readonly { token?: unknown }[]; sort?: unknown }) {
  return { text: stripControlChars(String(q.text ?? "")), filters: [...new Set((q.filters ?? []).map((f) => stripControlChars(String(f?.token ?? ""))))], sort: q.sort };
}
