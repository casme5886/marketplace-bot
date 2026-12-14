import type { Env } from "./types";
import { uzumGet, uzumShops } from "./uzum";
import { wbInTransit } from "./wb";
import { ozonInTransit } from "./ozon";

/** Moliya: marketpleyslardagi mablag'lar (hisobda / jarayonda / jami) */
export interface MpMoney { mp: "uzum" | "ozon" | "wb"; ok: boolean; partial?: boolean; avail?: number; proc?: number; total?: number; cur?: string; note?: string; next?: { amount?: number; date?: string }; transit?: number; raw?: unknown }

const curName = (c?: string) => (!c || c === "UZS" ? "so'm" : c === "RUB" ? "₽" : c);
const num = (x: unknown) => (typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" && !isNaN(Number(x)) ? Number(x) : undefined);

/**
 * Uzum: /v1/seller/finance/balance (umumiy balans) + payout-schedule (keyingi to'lov = yechib olsa bo'ladigan pul).
 * own=true — egasining o'z profillari (sotuvchi bo'yicha to'lov ma'lumoti ham olinadi); mijozlar uchun faqat ularning do'konlari bo'yicha umumiy balans.
 */
export async function uzumMoney(env: Env, groups: { acc: string; shops: number[] }[], own: boolean): Promise<MpMoney> {
  let total = 0, avail = 0, any = false, hasAvail = false;
  let next: { amount?: number; date?: string } | undefined;
  const raws: unknown[] = [];
  const covered = new Set<number>();
  let failed = 0;
  // Uzum API ba'zan vaqtincha xato beradi — bir marta qayta urinamiz
  const get = async (acc: string, path: string): Promise<any> => {
    try {
      return await uzumGet(env, acc, path);
    } catch {
      await new Promise((r) => setTimeout(r, 700));
      return await uzumGet(env, acc, path);
    }
  };
  for (const g of groups) {
    let shops = g.shops;
    if (!shops.length) shops = (await uzumShops(env, g.acc).catch(() => [])).map((s) => s.id);
    if (!shops.length || shops.every((x) => covered.has(x))) continue;
    try {
      let r: any = await get(g.acc, `/v1/seller/finance/balance?shopIds=${shops.join(",")}`);
      const grp: number[] = r?.shopGroups?.[0]?.shopIds ?? [];
      // Egasi: kabinetdagidek — sotuvchining barcha do'konlari bo'yicha
      if (own && grp.length > shops.length && !r?.selection?.employee) {
        if (grp.every((x) => covered.has(x))) continue;
        r = await get(g.acc, `/v1/seller/finance/balance?shopIds=${grp.join(",")}`);
        shops = grp;
      } else if (own && r?.selection?.employee && grp.length && grp.every((x) => covered.has(x))) continue;
      raws.push(r);
      shops.forEach((x) => covered.add(x));
      const t = num(r?.total);
      if (t === undefined) continue;
      total += t;
      any = true;
      if (own) {
        const ps: any = await get(g.acc, "/v1/seller/finance/payout-schedule").catch(() => null);
        const np = ps?.nextPayout;
        const a = num(np?.amount);
        if (a !== undefined) {
          avail += a;
          hasAvail = true;
          next = { amount: (next?.amount ?? 0) + a, date: np?.date ?? next?.date };
        }
      }
    } catch (e) {
      failed++;
      raws.push(String((e as Error).message).slice(0, 200));
    }
  }
  if (!any) return { mp: "uzum", ok: false, note: "Ma'lumot olinmadi", raw: raws };
  const partial = failed > 0 || !hasAvail;
  return hasAvail
    ? { mp: "uzum", ok: true, partial: failed > 0, avail, proc: Math.max(0, total - avail), total, cur: "so'm", next, raw: raws }
    : { mp: "uzum", ok: true, partial, total, cur: "so'm", note: "Jami balans", raw: raws };
}

/** WB: finance-api /api/v1/account/balance (token "Moliya"/"Balans" huquqi bilan) */
export async function wbMoney(env: Env): Promise<MpMoney> {
  if (!env.WB_API_TOKEN) return { mp: "wb", ok: false, note: "Ulanmagan" };
  // WB balans API: daqiqasiga 1 so'rov — oxirgi javob saqlanadi, 70 soniyadan tez qayta so'ralmaydi
  const ck = "fin:wb:last";
  const last = JSON.parse((await env.STATE.get(ck)) ?? "null") as { t: number; m: MpMoney } | null;
  if (last && Date.now() - last.t < 70e3) return last.m;
  const m = await wbMoneyFetch(env);
  if (m.ok) await env.STATE.put(ck, JSON.stringify({ t: Date.now(), m }), { expirationTtl: 7 * 86400 });
  else if (last?.m.ok) return last.m;
  return m;
}

async function wbMoneyFetch(env: Env): Promise<MpMoney> {
  const res = await fetch("https://finance-api.wildberries.ru/api/v1/account/balance", { headers: { Authorization: env.WB_API_TOKEN ?? "" } });
  const t = await res.text();
  if (!res.ok) return { mp: "wb", ok: false, note: res.status === 401 || res.status === 403 ? "Token'da «Moliya/Balans» huquqi yo'q" : res.status === 429 ? "WB band — 1 daqiqadan keyin yangilang" : `WB xato ${res.status}`, raw: t.slice(0, 300) };
  const j = JSON.parse(t || "{}");
  const cur = num(j.current) ?? 0, fw = num(j.for_withdraw) ?? 0;
  // Jarayonda = balansdagi hali yechib bo'lmaydigan pul + yo'ldagi (hali sotib olinmagan) buyurtmalar
  const tr = await wbInTransit(env).catch(() => ({ sum: 0, n: 0 }));
  return { mp: "wb", ok: true, avail: fw, proc: Math.max(0, cur - fw) + tr.sum, total: cur + tr.sum, transit: tr.n, cur: curName(j.currency), raw: j };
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
  if (end === undefined) return { mp: "ozon", ok: false, note: "Format noma'lum", raw: j };
  // Hisobda = joriy balans (Ozon jadval bo'yicha o'zi o'tkazadi); jarayonda = yo'ldagi jo'natmalar
  const tr = await ozonInTransit(env).catch(() => ({ sum: 0, n: 0 }));
  return { mp: "ozon", ok: true, avail: end, proc: tr.sum, total: end + tr.sum, transit: tr.n, cur: curName(tot?.closing_balance?.currency_code), note: "Joriy balans", raw: j };
}
