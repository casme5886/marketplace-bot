import type { Env } from "./types";
import * as CL from "./clients";
import { getMerko, mfetch } from "./merko";

/**
 * 🎁 Merko mijozlari uchun MarketHub imtiyozi — Merko tarifiga qarab:
 *   Start  → 30% chegirma
 *   Biznes → 50% chegirma
 *   Pro (va Merko sinov davri) → bepul
 * Tarif Merko'dan (/api/v1/me) olinadi va 6 soat xotirada turadi.
 */
export const PERK_OFF: Record<string, number> = { Start: 0.3, Biznes: 0.5, Pro: 1, Sinov: 1 };

export type Perk = { plan: string; off: number } | null;

export async function merkoPerk(env: Env, uid: number): Promise<Perk> {
  const ck = `perk:${uid}`;
  const cached = await env.STATE.get(ck);
  if (cached) return cached === "-" ? null : (JSON.parse(cached) as Perk);
  let perk: Perk = null;
  try {
    const tenv = await CL.tenantEnv(env, uid);
    const conn = await getMerko(tenv);
    if (conn?.key) {
      const r = await mfetch(conn.base + "/api/v1/me", { headers: { authorization: `Bearer ${conn.key}`, accept: "application/json" } });
      if (r.ok) {
        const j: any = await r.json();
        const plan = j?.data?.business?.is_trial ? "Sinov" : String(j?.data?.business?.plan ?? "");
        const off = PERK_OFF[plan] ?? 0;
        if (off > 0) perk = { plan, off };
      }
    }
  } catch {
    /* Merko javob bermasa — oddiy narx */
  }
  await env.STATE.put(ck, perk ? JSON.stringify(perk) : "-", { expirationTtl: perk ? 6 * 3600 : 1800 });
  return perk;
}

/** Pro (yoki Merko sinovi) — obuna doim ochiq: tugashiga 2 kundan kam qolsa, jimgina uzaytiramiz. */
export async function ensureFreePerk(env: Env, uid: number, perk: Perk) {
  if (!perk || perk.off < 1) return;
  const c = await CL.getClient(env, uid);
  if (!c) return;
  const DAY = 864e5;
  if (c.sub - Date.now() < 2 * DAY) {
    c.sub = Date.now() + 7 * DAY;
    await env.STATE.put(`cl:${c.uid}`, JSON.stringify(c));
  }
}
