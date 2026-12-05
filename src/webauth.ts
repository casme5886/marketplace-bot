import type { Env } from "./types";

/**
 * Saytga (hub.merko.uz) login-parol bilan kirish.
 * Login — botda ro'yxatdan o'tgan telefon raqami (oxirgi 9 raqami), parol — Profil'da o'rnatiladi.
 * KV: wpw:<tail9> → {uid,salt,hash,name} · wpwu:<uid> → tail9 · wlf:<tail9>|wlfip:<ip> → urinishlar
 */
const ITER = 100_000;
const MAX_FAILS = 5;
const LOCK_SEC = 15 * 60;

export const tail9 = (p: string) => String(p ?? "").replace(/\D/g, "").slice(-9);

function b64(u: Uint8Array) {
  return btoa(String.fromCharCode(...u));
}
async function derive(pw: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITER }, key, 256);
  return b64(new Uint8Array(bits));
}

export function pwProblem(pw: string): string | null {
  if (typeof pw !== "string" || pw.length < 6) return "Parol kamida 6 belgidan iborat bo'lsin";
  if (pw.length > 64) return "Parol juda uzun";
  if (/^\d+$/.test(pw) && new Set(pw).size < 3) return "Parol juda oddiy";
  return null;
}

export async function setWebPassword(env: Env, uid: number, phone: string, pw: string, name: string) {
  const t = tail9(phone);
  if (t.length !== 9) throw new Error("Avval botda telefon raqamingizni ulashing");
  const p = pwProblem(pw);
  if (p) throw new Error(p);
  const other = await env.STATE.get(`wpw:${t}`);
  if (other && JSON.parse(other).uid !== uid) throw new Error("Bu raqam boshqa hisobga biriktirilgan");
  const prev = await env.STATE.get(`wpwu:${uid}`);
  if (prev && prev !== t) await env.STATE.delete(`wpw:${prev}`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  await env.STATE.put(`wpw:${t}`, JSON.stringify({ uid, salt: b64(salt), hash: await derive(pw, salt), name: name.slice(0, 60), at: Date.now() }));
  await env.STATE.put(`wpwu:${uid}`, t);
}

export async function hasWebPassword(env: Env, uid: number) {
  return !!(await env.STATE.get(`wpwu:${uid}`));
}

export async function dropWebPassword(env: Env, uid: number) {
  const t = await env.STATE.get(`wpwu:${uid}`);
  if (t) await env.STATE.delete(`wpw:${t}`);
  await env.STATE.delete(`wpwu:${uid}`);
}

/** Tekshiradi: to'g'ri bo'lsa {uid,name}; xato — tushunarli xabar bilan Error */
export async function checkWebLogin(env: Env, phone: string, pw: string, ip: string): Promise<{ uid: number; name: string }> {
  const t = tail9(phone);
  if (t.length !== 9 || typeof pw !== "string" || !pw) throw new Error("Telefon raqam va parolni kiriting");
  const kf = `wlf:${t}`, ki = `wlfip:${ip || "-"}`;
  const [nf, ni] = await Promise.all([env.STATE.get(kf), env.STATE.get(ki)]).then((a) => a.map((x) => Number(x ?? 0)));
  if (nf >= MAX_FAILS || ni >= MAX_FAILS * 4) throw new Error("Ko'p marta noto'g'ri kiritildi. 15 daqiqadan keyin urinib ko'ring");
  const raw = await env.STATE.get(`wpw:${t}`);
  const rec = raw ? (JSON.parse(raw) as { uid: number; salt: string; hash: string; name?: string }) : null;
  const salt = rec ? Uint8Array.from(atob(rec.salt), (c) => c.charCodeAt(0)) : new Uint8Array(16);
  const h = await derive(pw, salt); // hisob bo'lmasa ham — vaqt bir xil bo'lsin
  let ok = !!rec && h.length === rec.hash.length;
  if (rec) for (let i = 0; i < h.length; i++) if (h.charCodeAt(i) !== rec.hash.charCodeAt(i)) ok = false;
  if (!ok) {
    await Promise.all([env.STATE.put(kf, String(nf + 1), { expirationTtl: LOCK_SEC }), env.STATE.put(ki, String(ni + 1), { expirationTtl: LOCK_SEC })]);
    const left = MAX_FAILS - nf - 1;
    throw new Error(rec ? (left > 0 ? `Parol noto'g'ri. Yana ${left} marta urinish mumkin` : "Ko'p marta noto'g'ri kiritildi. 15 daqiqadan keyin urinib ko'ring") : "Bu raqam bilan parol o'rnatilmagan. Telegram botda Profil → «Saytga kirish paroli»");
  }
  await env.STATE.delete(kf);
  return { uid: rec!.uid, name: rec!.name ?? "" };
}
