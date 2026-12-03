/**
 * 🧩 Aqlli moslashtirish: nomlar har xil yozilgan bo'lsa ham (lotin/kirill,
 * qisqartma, tartib, "ml"/"мл") mahsulotlarni bir-biriga o'xshashligi bo'yicha topadi.
 * Natija 0..1 — 0.8 dan yuqorisi odatda ishonchli.
 */

const CYR: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "j", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p",
  р: "r", с: "s", т: "t", у: "u", ф: "f", х: "x", ц: "ts", ч: "ch", ш: "sh", щ: "sh", ъ: "", ы: "i", ь: "", э: "e", ю: "yu", я: "ya",
  ў: "o", қ: "q", ғ: "g", ҳ: "h",
};
const STOP = new Set([
  "dlya", "для", "and", "with", "the", "for", "uchun", "bilan", "va", "na", "po", "ot", "iz", "dlya", "set", "nabor", "original", "orig",
  "korea", "koreya", "koreyskiy", "korean", "sht", "dona", "pcs", "new", "yangi",
]);
/** Hajm/birliklar bir xil ko'rinishga keltiriladi: "50 мл" → "50ml" */
export function norm(s: string): string {
  let t = String(s ?? "").toLowerCase().replace(/[ʻʼ'`’]/g, "");
  t = t.replace(/[а-яёўқғҳ]/g, (c) => CYR[c] ?? c);
  t = t
    .replace(/(\d+(?:[.,]\d+)?)\s*(ml|мл|millilitr\w*)\b/g, "$1ml")
    .replace(/(\d+(?:[.,]\d+)?)\s*(g|gr|gramm\w*|г)\b/g, "$1g")
    .replace(/(\d+(?:[.,]\d+)?)\s*(sht|pcs|dona)\b/g, "$1pcs")
    .replace(/(\d),(\d)/g, "$1.$2");
  return t.replace(/[^a-z0-9.]+/g, " ").replace(/\s+/g, " ").trim();
}

export interface Prep {
  toks: Set<string>;
  nums: Set<string>;
  tri: Set<string>;
  codes: Set<string>;
  /** Variant (masalan "11 Pro", "50ml") — eng muhim farqlovchi qism */
  key?: { toks: Set<string>; nums: Set<string> };
}
const MOD = new Set(["pro", "max", "mini", "plus", "ultra", "air", "lite", "se"]);
const digits = (w: string) => (w.match(/\d+(?:\.\d+)?/) ?? [""])[0];
/** text — nom va tavsif; codes — shtrix-kod, SKU, artikul (aniq moslik uchun) */
export function prep(text: string, codes: (string | null | undefined)[] = [], key = ""): Prep {
  const n = norm(text);
  const toks = new Set(n.split(" ").filter((w) => (w.length >= 2 || /\d/.test(w)) && !STOP.has(w)));
  const nums = new Set([...toks].map(digits).filter(Boolean));
  // Bo'shliqsiz ham: "somebymi" ≈ "some by mi"
  const tri = new Set<string>();
  for (const flat of [" " + [...toks].join(" ") + " ", [...toks].join("")]) for (let i = 0; i < flat.length - 2; i++) tri.add(flat.slice(i, i + 3));
  const cs = new Set(codes.map((c) => String(c ?? "").trim().toLowerCase()).filter((c) => c.length >= 4));
  const out: Prep = { toks, nums, tri, codes: cs };
  const kn = norm(key);
  if (kn) {
    const kt = new Set(kn.split(" ").filter(Boolean));
    const knums = new Set([...kt].map(digits).filter(Boolean));
    if (knums.size || [...kt].some((w) => MOD.has(w))) out.key = { toks: kt, nums: knums };
  }
  return out;
}

const dice = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return (2 * n) / (a.size + b.size);
};

/** So'zlar mosligi: to'liq yoki boshlanishi bir xil (kamida 4 harf) — qisqartmalarni ham ushlaydi */
function tokSim(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  const [s, l] = a.size <= b.size ? [a, b] : [b, a];
  let hit = 0;
  for (const w of s) {
    if (l.has(w)) { hit++; continue; }
    if (w.length >= 4) for (const v of l) if (v.length >= 4 && (v.startsWith(w) || w.startsWith(v))) { hit += 0.8; break; }
  }
  return hit / s.size * 0.7 + (hit / l.size) * 0.3;
}

export function sim(a: Prep, b: Prep): number {
  for (const c of a.codes) if (b.codes.has(c)) return 1;
  let s = 0.55 * tokSim(a.toks, b.toks) + 0.45 * dice(a.tri, b.tri);
  const k = a.key ?? b.key, o = a.key ? b : a;
  if (k) {
    // Variant hal qiluvchi: "11 Pro" ≠ "13 Pro Max"
    const kn = [...k.nums], km = [...k.toks].filter((w) => MOD.has(w));
    const numOk = kn.length ? kn.filter((x) => o.nums.has(x)).length / kn.length : 1;
    const om = [...o.toks].filter((w) => MOD.has(w));
    const modOk = km.length || om.length ? (km.filter((w) => o.toks.has(w)).length + 1) / (Math.max(km.length, om.length) + 1) : 1;
    return Math.max(0, Math.min(0.99, s * 0.55 + 0.45 * numOk * modOk - (numOk < 1 ? 0.15 : 0)));
  }
  const vol = (p: Prep) => new Set([...p.toks].filter((w) => /^\d+(\.\d+)?(ml|g|pcs)$/.test(w)));
  const va = vol(a), vb = vol(b);
  if (va.size && vb.size && ![...va].some((x) => vb.has(x))) s *= 0.5; // hajmi boshqa (250ml ≠ 40ml)
  if (a.nums.size && b.nums.size) {
    let same = 0;
    for (const x of a.nums) if (b.nums.has(x)) same++;
    if (same === 0) s *= 0.6; // raqamlar umuman boshqa — ehtimol boshqa mahsulot
    else s += 0.08 * Math.min(same, 2);
  }
  return Math.max(0, Math.min(0.99, s));
}

/** Har bir "a" uchun "b" ichidan eng mos top-N (tezkor: umumiy so'z orqali oldindan saralash) */
export function topMatches<B>(a: Prep, pool: { p: Prep; v: B }[], idx: Map<string, number[]>, n = 4, min = 0.25) {
  const cand = new Set<number>();
  for (const t of a.toks) for (const i of idx.get(t.slice(0, 4)) ?? []) cand.add(i);
  for (const c of a.codes) for (const i of idx.get("#" + c) ?? []) cand.add(i);
  const out: { v: B; s: number }[] = [];
  for (const i of cand) {
    const s = sim(a, pool[i].p);
    if (s >= min) out.push({ v: pool[i].v, s });
  }
  return out.sort((x, y) => y.s - x.s).slice(0, n);
}
export function buildIndex(pool: { p: Prep }[]) {
  const idx = new Map<string, number[]>();
  pool.forEach((x, i) => {
    for (const t of x.p.toks) {
      const k = t.slice(0, 4);
      const arr = idx.get(k) ?? [];
      arr.push(i);
      idx.set(k, arr);
    }
    for (const c of x.p.codes) {
      const arr = idx.get("#" + c) ?? [];
      arr.push(i);
      idx.set("#" + c, arr);
    }
  });
  return idx;
}
