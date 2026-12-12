/**
 * How the SDK reads a protocol type without naming the protocol in its `.d.ts` (`wire.ts`, `http.ts`): a consumer
 * vendors `dist/` and has neither `@einweave/protocol` nor `@sinclair/typebox` installed (`test/vendor.test.ts`).
 * Internal: not re-exported from the core index.
 */
/** Flattens a protocol type into plain object types (no alias left for `.d.ts` to print by name). */
export type Plain<T> = T extends readonly (infer U)[] ? Plain<U>[] : T extends object ? (T extends infer O ? {
    [K in keyof O]: Plain<O[K]>;
} : never) : T;
/**
 * Never called for its value (tree-shaken out of the bundle). `tsc --declaration` prints an
 * annotation verbatim but SERIALIZES an inferred type, so `typeof X.x` of `const X = shape<…>()` reaches the
 * `.d.ts` as the structure itself.
 */
export declare function shape<T>(): Plain<T>;
