/**
 * lib/withheld-models.ts — W1-T17697: MODELS WHOSE RESULTS MAY NOT BE PUBLISHED YET.
 *
 * A vendor can offer a model under preview terms that keep its results confidential until the vendor releases them.
 * Every public Field Trials file adds a new model by itself once it has enough rows, so each derivation drops a withheld
 * model's rows, and the two site publishers refuse an update whose finished files still name one.
 *
 * THE LIST NAMES NO MODEL. This repository is public, and that a model is withheld is itself private, so an entry is the
 * SHA-256 of {@link withheldModelKey} over the model's name. It is a constant rather than a file: it cannot be missing or
 * unreadable at publication time. To add one, hash the shortest name every variant starts with:
 *   node --import tsx -e 'import("./src/lib/withheld-models.ts").then((m) => console.log(m.withheldModelDigest(process.argv[1])))' <name>
 * Remove an entry only when the vendor has authorised release and the owner has said so.
 *
 * MATCHING IS BY NAME PARTS, NOT EQUALITY. A name is read as its runs of letters and runs of digits, and any consecutive
 * runs that spell a withheld name match. So a provider prefix, a date suffix, a size suffix, other punctuation or other
 * letter case still matches, and the same test reads a whole file.
 */
import { createHash } from "node:crypto";

/** SHA-256 digests of withheld model names. */
export const WITHHELD_MODEL_DIGESTS: readonly string[] = [
  "786cc342bde7f1127cd1aaa587b4478695db36a3fe4308ba389ee08cccaaba97",
  "7a0e100d36e1e40681a8e02bff270a74e51d032db0792b41723d573c950c770e",
];

/** BACKSTOP on compare cost: the most letter or digit runs one withheld name may have. withheldModelDigest refuses a longer name, so no listed name is missed. */
export const WITHHELD_MODEL_MAX_PARTS = 8;

const partsOf = (text: string): string[] => text.toLowerCase().match(/[a-z]+|[0-9]+/g) ?? [];

/** A model name as its letters and digits alone, in lower case. */
export function withheldModelKey(name: string): string {
  return partsOf(name).join("");
}

/** The list entry that withholds this name and every variant that contains it. */
export function withheldModelDigest(name: string): string {
  const parts = partsOf(name).length;
  if (parts === 0 || parts > WITHHELD_MODEL_MAX_PARTS) throw new Error(`a withheld name has 1 to ${WITHHELD_MODEL_MAX_PARTS} letter or digit runs, not ${parts}`);
  return createHash("sha256").update(withheldModelKey(name)).digest("hex");
}

/** Whether a model name, or a whole text, names a withheld model. */
export function namesWithheldModel(text: string, digests: readonly string[] = WITHHELD_MODEL_DIGESTS): boolean {
  const parts = partsOf(text);
  const withheld = new Set(digests);
  const seen = new Set<string>();
  for (let start = 0; start < parts.length; start += 1) {
    let key = "";
    for (let end = start; end < parts.length && end < start + WITHHELD_MODEL_MAX_PARTS; end += 1) {
      key += parts[end];
      if (seen.has(key)) continue;
      seen.add(key);
      if (withheld.has(createHash("sha256").update(key).digest("hex"))) return true;
    }
  }
  return false;
}
