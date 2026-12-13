export const vaultVectorSize = 64;

// A compact, deterministic sketch of Latin terms and Chinese bigrams.
// The local plugin and the server query use the same feature hashing.
export function noteVector(text: string) {
  const vector: number[] = Array.from({ length: vaultVectorSize }, () => 0);
  const tokens = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  function feature(word: string) {
    let hash = 2166136261;
    for (const char of word) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
    const index = hash & (vaultVectorSize - 1);
    vector[index] = Math.max(-127, Math.min(127, vector[index] + (hash & 128 ? 1 : -1)));
  }
  for (const token of tokens) {
    for (const word of token.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? []) {
      const chars = [...word];
      if (/\p{Script=Han}/u.test(word) && chars.length > 1) {
        for (let i = 1; i < chars.length; i++) feature(chars[i - 1] + chars[i]);
      } else if (chars.length > 1) feature(word);
    }
  }
  return vector;
}
