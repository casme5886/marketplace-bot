import type { Env } from "./types";
import { uzumGet, uzumSellerId, uzumShops } from "./uzum";

/** Moliya: marketpleyslardagi mablag'lar (hisobda / jarayonda / jami) */
export interface MpMoney { mp: "uzum" | "ozon" | "wb"; ok: boolean; avail?: number; proc?: number; total?: number; cur?: string; note?: string; raw?: unknown }

const num = (x: unknown) => (typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" && !isNaN(Number(x)) ? Number(x) : undefined);

/** Uzum: /v1/seller/finance/balance — bir sotuvchining barcha do'konlari bo'yicha */
export async function uzumMoney(env: Env, groups: { acc: string; shops: number[] }[]): Promise<MpMoney> {
  let avail = 0, proc = 0, any = false;
  const raws: unknown[] = [];
  const seen = new Set<number>();
  for (const g of groups) {
    let shops = g.shops;
    if (!shops.length) shops = (await uzumShops(env, g.acc).catch(() => [])).map((s) => s.id);
    if (!shops.length) continue;
    const sid = await uzumSellerId(env, g.acc).catch(() => 0);
    if (sid && seen.has(sid) && !g.shops.length) continue;
    if (sid) seen.add(sid);
    try {
      const r: any = await uzumGet(env, g.acc, `/v1/seller/finance/balance?shopIds=${shops.join(",")}`);
      raws.push(r);
      for (const u of ["payout-schedule", "withdrawal-availability", `withdrawals?shopIds=${shops.join(",")}&size=3`]) raws.push(await uzumGet(env, g.acc, `/v1/seller/finance/${u}`).catch((e) => String((e as Error).message).slice(0, 150)));
      const p = r?.payload ?? r;
      const a = num(p?.availableForWithdrawal) ?? num(p?.available) ?? num(p?.forWithdraw) ?? num(p?.balance) ?? num(p?.currentBalance);
      const pr = num(p?.inProcessing) ?? num(p?.processing) ?? num(p?.pending) ?? num(p?.frozen) ?? num(p?.inProgress);
      if (a !== undefined) { avail += a; any = true; }
      if (pr !== undefined) { proc += pr; any = true; }
    } catch (e) {
      raws.push(String((e as Error).message).slice(0, 200));
    }
  }
  return any ? { mp: "uzum", ok: true, avail, proc, total: avail + proc, cur: "so'm", raw: raws } : { mp: "uzum", ok: false, note: "Ma'lumot olinmadi", raw: raws };
}

/** WB: finance-api /api/v1/account/balance (token "Moliya"/"Balans" huquqi bilan) */
export async function wbMoney(env: Env): Promise<MpMoney> {
  if (!env.WB_API_TOKEN) return { mp: "wb", ok: false, note: "Ulanmagan" };
  const res = await fetch("https://finance-api.wildberries.ru/api/v1/account/balance", { headers: { Authorization: env.WB_API_TOKEN } });
  const t = await res.text();
  if (!res.ok) return { mp: "wb", ok: false, note: res.status === 401 || res.status === 403 ? "Token'da «Moliya/Balans» huquqi yo'q" : `WB xato ${res.status}`, raw: t.slice(0, 300) };
  const j = JSON.parse(t || "{}");
  const cur = num(j.current) ?? 0, fw = num(j.for_withdraw) ?? 0;
  return { mp: "wb", ok: true, avail: fw, proc: Math.max(0, cur - fw), total: cur, cur: j.currency === "RUB" ? "₽" : j.currency || "₽", raw: j };
}

/** Ozon: /v1/finance/balance (mavjud bo'lsa) */
export async function ozonMoney(env: Env): Promise<MpMoney> {
  if (!env.OZON_API_KEY || !env.OZON_CLIENT_ID) return { mp: "ozon", ok: false, note: "Ulanmagan" };
  const today = new Date().toISOString().slice(0, 10);
  const res = await fetch("https://api-seller.ozon.ru/v1/finance/balance", {
    method: "POST",
    headers: { "Client-Id": env.OZON_CLIENT_ID, "Api-Key": env.OZON_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ date_from: today, date_to: today }),
  });
  const t = await res.text();
  if (!res.ok) return { mp: "ozon", ok: false, note: `Ozon balansni bermadi (${res.status})`, raw: t.slice(0, 300) };
  const j = JSON.parse(t || "{}");
  const tot = j?.total ?? j?.result ?? j;
  const end = num(tot?.closing_balance?.value) ?? num(tot?.closing_balance) ?? num(tot?.balance);
  return end !== undefined ? { mp: "ozon", ok: true, avail: end, proc: 0, total: end, cur: "₽", raw: j } : { mp: "ozon", ok: false, note: "Format noma'lum", raw: j };
}
