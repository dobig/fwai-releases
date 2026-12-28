// fwai: whether a call gave an argument, as its tool reads it: the advertised decode
// (McpHttpServer `decodeAsAdvertised`) takes `null` for a `Schema.optional` argument as not given.
// Where `null` is a value (`Schema.NullOr`), the caller says so (`readsWithout.nullIsValue`).

/** The argument was given: neither omitted nor `null`. */
export const given = (value: unknown): boolean => value !== undefined && value !== null;
