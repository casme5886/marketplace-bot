import type { Env } from "./types";

/**
 * 🔗 Merko (SRM) ulanishi — FBS qoldiqning yagona manbai.
 * Merko → Sozlamalar → Ilovalar → MarketHub → «Ulash» bosilganda Mini App `startapp=merko_<kod>` bilan ochiladi;
 * kod Merko'da API kalitga almashtiriladi va shu yerda saqlanadi.
 */
export interface MerkoConn {
  base: string;
  key: string;
  tenant: string;
  tenantId?: string;
  wh?: string;
  whName?: string;
  t: number;
}
export interface MerkoProduct {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
}

const K = "merko:conn";
export const merkoBase = (env: Env) => String((env as any).MERKO_URL || "https://app.merko.uz").replace(/\/+$/, "");
export async function getMerko(env: Env): Promise<MerkoConn | null> {
  const r = await env.STATE.get(K);
  return r ? (JSON.parse(r) as MerkoConn) : null;
}
export const saveMerko = (env: Env, c: MerkoConn) => env.STATE.put(K, JSON.stringify(c));
export const dropMerko = (env: Env) => env.STATE.delete(K);

export class MerkoError extends Error {
  constructor(msg: string, public status: number, public code: string) {
    super(msg);
  }
}

/**
 * Server → Merko so'rovi. Ommaviy manzil (Cloudflare orqali) ichki serverdan ochilmay qolsa
 * («fetch failed»), xuddi shu so'rov Coolify ichki tarmog'i orqali Merko konteyneriga yuboriladi.
 */
const INTERNAL = [
  String((globalThis as any).process?.env?.MERKO_INTERNAL_URL ?? ""),
  "http://xuhwyxm8f3ukhq2uk8y3yx2t:3000",
].filter(Boolean);
let viaInternal = ""; // ishlagan ichki manzil — keyingi so'rovlar to'g'ridan-to'g'ri shunga
export async function mfetch(url: string, init: RequestInit = {}): Promise<Response> {
  const u = new URL(url);
  const host = u.host;
  const tryAt = (origin: string, ms: number) => {
    const t = new URL(u.pathname + u.search, origin).toString();
    const h = new Headers(init.headers ?? {});
    if (origin !== u.origin) { h.set("x-forwarded-host", host); h.set("x-forwarded-proto", "https"); }
    return fetch(t, { ...init, headers: h, signal: AbortSignal.timeout(ms) });
  };
  if (viaInternal) {
    try { return await tryAt(viaInternal, 15000); } catch { viaInternal = ""; }
  }
  try {
    return await tryAt(u.origin, 8000);
  } catch (e) {
    for (const alt of INTERNAL) {
      try {
        const r = await tryAt(alt, 8000);
        viaInternal = alt;
        console.log("merko: public URL unreachable, using internal", alt);
        return r;
      } catch {}
    }
    throw e;
  }
}

async function req<T = any>(c: Pick<MerkoConn, "base" | "key">, path: string, init: RequestInit = {}): Promise<T> {
  const r = await mfetch(c.base + path, {
    ...init,
    headers: { authorization: `Bearer ${c.key}`, "content-type": "application/json", accept: "application/json", ...(init.headers ?? {}) },
  });
  const t = await r.text();
  let j: any = null;
  try {
    j = t ? JSON.parse(t) : null;
  } catch {}
  if (!r.ok) throw new MerkoError(`Merko: ${j?.error?.message ?? `${r.status} ${t.slice(0, 120)}`}`, r.status, j?.error?.code ?? "");
  return j as T;
}

/** Bir martalik kodni API kalitga almashtirish */
export async function merkoExchange(env: Env, code: string): Promise<MerkoConn & { userName: string }> {
  const base = merkoBase(env);
  const r = await mfetch(base + "/api/v1/connect/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.api_key) throw new Error(j?.error?.message ?? `Merko ${r.status}`);
  const c: MerkoConn = { base, key: String(j.api_key), tenant: String(j.tenant?.name ?? "Merko"), tenantId: j.tenant?.id ? String(j.tenant.id) : undefined, t: Date.now() };
  // Avval tanlangan ombor saqlanib qoladi (shu biznes bo'lsa)
  const prev = await getMerko(env);
  if (prev?.wh && prev.tenantId && prev.tenantId === c.tenantId) {
    c.wh = prev.wh;
    c.whName = prev.whName;
  } else {
    const whs = await merkoWarehouses(c).catch(() => []);
    const active = whs.filter((w) => w.active);
    if (active.length === 1) {
      c.wh = active[0].id;
      c.whName = active[0].name;
    }
  }
  return { ...c, userName: String(j.user?.name ?? "") };
}

export async function merkoWarehouses(c: MerkoConn): Promise<{ id: string; name: string; active: boolean }[]> {
  const j = await req<{ data: any[] }>(c, "/api/v1/warehouses");
  return (j.data ?? []).map((w) => ({ id: String(w.id), name: String(w.name ?? "") + (w.branch?.name ? ` · ${w.branch.name}` : ""), active: w.is_active !== false }));
}

/** Tanlangan ombordagi mavjud (band qilinmagan) qoldiq: product_id → son */
export async function merkoStock(c: MerkoConn): Promise<Map<string, number>> {
  if (!c.wh) throw new Error("Merko ombori tanlanmagan");
  const out = new Map<string, number>();
  for (let offset = 0; offset < 20000; offset += 200) {
    const j = await req<{ data: any[] }>(c, `/api/v1/stock?warehouse_id=${encodeURIComponent(c.wh)}&limit=200&offset=${offset}`);
    for (const s of j.data ?? []) out.set(String(s.product_id), Math.max(0, Math.floor(Number(s.available ?? s.quantity ?? 0))));
    if ((j.data ?? []).length < 200) break;
  }
  return out;
}

/** Merko mahsulotlari (variant ota-mahsulotlarsiz). q — qisqartirib qidirish ("med jel c") */
export async function merkoProducts(c: MerkoConn, q = "", max = 5000): Promise<MerkoProduct[]> {
  const out: MerkoProduct[] = [];
  for (let offset = 0; offset < max; offset += 200) {
    const j = await req<{ data: any[]; meta?: { total?: number | null } }>(c, `/api/v1/products?limit=200&offset=${offset}${q ? "&q=" + encodeURIComponent(q) : ""}`);
    for (const p of j.data ?? []) {
      if (p.is_variant_parent) continue;
      out.push({ id: String(p.id), sku: String(p.sku ?? ""), barcode: p.barcode ? String(p.barcode) : null, name: String(p.name ?? p.sku ?? "") });
    }
    // Merko arxivlangan ota mahsulotning variantlarini sahifadan chiqarib tashlaydi — shuning uchun jami soniga qaraymiz
    const total = j.meta?.total;
    if (typeof total === "number" ? offset + 200 >= total : (j.data ?? []).length < 200) break;
  }
  return out;
}

/** Marketdagi sotuvni Merko'ga yozish (qoldiq darhol kamayadi). externalId bir xil bo'lsa — qayta yozilmaydi. */
export async function merkoSale(c: MerkoConn, productId: string, qty: number, externalId: string, comment: string) {
  return req(c, "/api/v1/orders", {
    method: "POST",
    body: JSON.stringify({ external_id: externalId, warehouse_id: c.wh, items: [{ product_id: productId, quantity: qty }], fulfill: true, paid_by: "Marketplace", comment }),
  });
}

/** Boshqa Merko biznesiga ulangan bo'lsa — ruxsat yo'q (MarketHub hozircha bitta biznes uchun) */
export async function assertSameTenant(env: Env, tenantId: string | undefined) {
  const prev = await getMerko(env);
  if (prev?.tenantId && tenantId && prev.tenantId !== tenantId) throw new Error(`MarketHub «${prev.tenant}» biznesiga ulangan. Boshqa biznesdan kirib bo'lmaydi.`);
}
