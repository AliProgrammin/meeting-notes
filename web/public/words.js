// Compare words the way people type them: without case, Arabic vowel signs, and the forms of alef, yeh and teh marbuta.
// The website and the page both use this.
const SAME = { 'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ى': 'ي', 'ة': 'ه' };

/** The simple form of a text, and for each letter of it the place in the text. */
function fold(text) {
  let plain = '';
  const at = [];
  for (let i = 0; i < text.length; i++) {
    if (/[\u064b-\u0652\u0640]/.test(text[i])) continue;
    const c = SAME[text[i]] ?? text[i].toLowerCase();
    plain += c;
    for (let k = 0; k < c.length; k++) at.push(i);
  }
  return { plain, at };
}
export const plain = text => fold(text).plain;

/** Cut a text at the searched words: [text, is a match][]. */
export function pieces(text, words) {
  const { plain: simple, at } = fold(text), hits = [];
  for (const w of words.map(plain).filter(Boolean)) for (let i = simple.indexOf(w); i >= 0; i = simple.indexOf(w, i + w.length)) hits.push([at[i], (at[i + w.length] ?? text.length)]);
  const out = [];
  let end = 0;
  for (const [a, b] of hits.sort((x, y) => x[0] - y[0])) {
    if (a < end) continue;
    if (a > end) out.push([text.slice(end, a), false]);
    out.push([text.slice(a, b), true]);
    end = b;
  }
  if (end < text.length) out.push([text.slice(end), false]);
  return out;
}
