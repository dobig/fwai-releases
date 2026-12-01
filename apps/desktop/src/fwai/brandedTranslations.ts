import aliases from "./brandedTranslations.json" with { type: "json" };

const BRANDED: Readonly<Record<string, Readonly<Record<string, unknown>>>> = aliases;

/**
 * fwai: the build brands GT's English source text, and GT keys each translation by a hash of that
 * text, so brand-bearing entries also live under the branded text's hash. Regenerate the JSON with
 * `node scripts/fwai-brand-translations.ts`.
 */
export function withBrandedTranslations<A>(locale: string, catalog: A): A {
  const branded = BRANDED[locale];
  return branded === undefined ? catalog : { ...catalog, ...branded };
}
