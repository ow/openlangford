// The unit, civic number and suffix are not search terms for a street-wide
// lookup. Keep the suffix for disambiguation (Elm Road isn't Elm Place).
const aliases: Record<string, string> = {
  rd: "road", ave: "avenue", dr: "drive", st: "street", pl: "place", pkwy: "parkway",
  cres: "crescent", hwy: "highway", ln: "lane", ct: "court", crt: "court", ter: "terrace", terr: "terrace", cl: "close",
  blvd: "boulevard", trl: "trail", cir: "circle", way: "way", close: "close",
  rise: "rise", plateau: "plateau", heights: "heights", walk: "walk",
};
const types = new Set([...Object.keys(aliases), ...Object.values(aliases)]);
const civic = /^(?:#?\d+[a-z]?\s*[-–]\s*)?\d+[a-z]?\s+/i;

export function addressKey(raw: string) {
  const q = raw.trim().toLowerCase().replace(/\s+/g, " ").replace(/\.$/, "");
  return q.replace(/\s+([a-z]+)$/, (whole, word) => types.has(word) ? " " + (aliases[word] ?? word) : whole);
}

export function streetLookup(raw: string, { streetOnly = false } = {}) {
  const q = addressKey(raw);
  const street = q.replace(civic, "");
  const numbered = street !== q;
  if (!/^[a-z]{2,}(?: [a-z]+){0,3}$/.test(street) || street.length > 64) return null;
  const tokens = street.split(" ");
  const suffix = tokens.length > 1 && types.has(tokens.at(-1)!) ? tokens.pop() : undefined;
  // A house number, a street type, or a two-word street name. Don't run
  // full-text lookups on every short fragment of every name in the palette.
  if ((!streetOnly && !numbered && !suffix && tokens.length === 1) || tokens.join("").length < (suffix ? 3 : 4)) return null;
  return { street, numbered, tokens, suffix };
}

export type StreetLookup = NonNullable<ReturnType<typeof streetLookup>>;

// The English index also returns stem matches. Require the actual words
// followed by a street type before labelling anything a street mention.
const ending = new RegExp("\\b(?:" + [...types].join("|") + ")\\b", "i");
export function mentionedStreet(text: string, lookup: StreetLookup): string | null {
  const words = text.replace(/\s+/g, " ");
  // Allow an unfinished name or suffix, but not arbitrary prose before a
  // road type elsewhere in the record. Tokens are validated letters only.
  const pattern = new RegExp("\\b" + lookup.tokens.join(" "), "ig");
  for (const match of words.matchAll(pattern)) {
    const tail = words.slice(match.index, match.index + 100);
    const end = tail.match(ending);
    if (!end?.index) continue;
    const label = tail.slice(0, end.index + end[0].length);
    if (!/^[a-z]+(?: [a-z]+){1,4}$/i.test(label)) continue;
    if (label.split(" ").length > Math.max(3, lookup.tokens.length + 1)) continue;
    const key = addressKey(label);
    if (lookup.suffix ? key === lookup.street : key.startsWith(lookup.street)) return label;
  }
  return null;
}
