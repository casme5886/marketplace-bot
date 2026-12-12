import type { Env, Order } from "./types";

/**
 * Wildberries Marketplace API (https://dev.wildberries.ru/openapi/orders-fbs)
 * Token toifasi: "Marketplace" (FBS buyurtmalar).
 */
const BASE = "https://marketplace-api.wildberries.ru";

async function wb<T = any>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      Authorization: env.WB_API_TOKEN ?? "",
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`WB ${path} ${res.status}: ${t.slice(0, 300)}`);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

export function wbEnabled(env: Env): boolean {
  return Boolean(env.WB_API_TOKEN);
}

const STATUS_UZ: Record<string, string> = {
  new: "Yangi",
  confirm: "Yig'ilmoqda",
  complete: "Yetkazishda",
  cancel: "Bekor qilindi",
  deliver: "Yetkazishda",
  receive: "Qabul qilindi",
  reject: "Rad etildi",
};
export const wbStatusUz = (s: string) => STATUS_UZ[s] ?? s;

// ISO 4217 raqamli kodlar
const CUR: Record<number, string> = { 860: "UZS", 643: "RUB", 398: "KZT", 933: "BYN", 417: "KGS" };

function toOrder(o: any): Order {
  const priceMinor = Number(o.convertedPrice ?? o.price ?? 0);
  const currencyCode = Number(o.convertedCurrencyCode ?? o.currencyCode ?? 860);
  const offices: string[] = o.offices ?? [];
  return {
    mp: "wb",
    id: String(o.id),
    status: "new",
    items: [{ name: o.article ?? `nmId ${o.nmId}`, article: o.article ?? String(o.nmId ?? ""), qty: 1 }],
    price: priceMinor / 100,
    currency: CUR[currencyCode] ?? "UZS",
    city: offices.join(", ") || o.address?.city || "—",
    createdAt: o.createdAt ?? new Date().toISOString(),
    deadline: undefined,
    canShip: true,
  };
}

/** Yangi (hali yig'ishga olinmagan) buyurtmalar */
export async function wbNew(env: Env): Promise<Order[]> {
  const r = await wb(env, "/api/v3/orders/new");
  return (r.orders ?? []).map(toOrder);
}

/**
 * Yig'ishdagi (confirm) va topshirilib, WB qabulini kutayotgan (complete + waiting) buyurtmalar.
 * Oxirgi 14 kunlik buyurtmalar ro'yxatidan olinadi, holati /orders/status orqali aniqlanadi.
 */
export async function wbActive(env: Env): Promise<Order[]> {
  const dateFrom = Math.floor(Date.now() / 1000) - 14 * 86400;
  const all: any[] = [];
  let next = 0;
  for (let i = 0; i < 10; i++) {
    const r = await wb(env, `/api/v3/orders?limit=1000&next=${next}&dateFrom=${dateFrom}`);
    const list: any[] = r.orders ?? [];
    all.push(...list);
    if (list.length < 1000 || !r.next) break;
    next = r.next;
  }
  if (!all.length) return [];
  const st = new Map<number, { s: string; w: string }>();
  for (let i = 0; i < all.length; i += 1000) {
    const r = await wb(env, "/api/v3/orders/status", { method: "POST", body: JSON.stringify({ orders: all.slice(i, i + 1000).map((o) => o.id) }) });
    for (const x of r.orders ?? []) st.set(Number(x.id), { s: String(x.supplierStatus ?? ""), w: String(x.wbStatus ?? "") });
  }
  const out: Order[] = [];
  for (const o of all) {
    const x = st.get(Number(o.id));
    if (!x) continue;
    if (x.s === "confirm") out.push({ ...toOrder(o), status: "confirm", canShip: false, supply: o.supplyId ? String(o.supplyId) : undefined });
    else if (x.s === "complete" && x.w === "waiting") out.push({ ...toOrder(o), status: "handed", canShip: false, supply: o.supplyId ? String(o.supplyId) : undefined });
  }
  return out;
}

/**
 * Moliya uchun: yo'ldagi FBS buyurtmalar summasi — yig'ilmoqda, topshirilgan, saralangan,
 * punktda xaridorni kutayotgan (hali sotib olinmagan, balansga tushmagan).
 */
export async function wbInTransit(env: Env): Promise<{ sum: number; n: number }> {
  const dateFrom = Math.floor(Date.now() / 1000) - 30 * 86400;
  const all: any[] = [];
  let next = 0;
  for (let i = 0; i < 10; i++) {
    const r = await wb(env, `/api/v3/orders?limit=1000&next=${next}&dateFrom=${dateFrom}`);
    const list: any[] = r.orders ?? [];
    all.push(...list);
    if (list.length < 1000 || !r.next) break;
    next = r.next;
  }
  let sum = 0, n = 0;
  const live = new Set(["waiting", "sorted", "ready_for_pickup", "postponed_delivery", "accepted_by_carrier", "sent_to_carrier"]);
  for (let i = 0; i < all.length; i += 1000) {
    const r = await wb(env, "/api/v3/orders/status", { method: "POST", body: JSON.stringify({ orders: all.slice(i, i + 1000).map((o) => o.id) }) });
    const byId = new Map(all.map((o) => [Number(o.id), o]));
    for (const x of r.orders ?? []) {
      const s = String(x.supplierStatus ?? ""), w = String(x.wbStatus ?? "");
      if (!(s === "confirm" || (s === "complete" && live.has(w)))) continue;
      const o = byId.get(Number(x.id));
      if (!o) continue;
      sum += toOrder(o).price;
      n++;
    }
  }
  return { sum: Math.round(sum * 100) / 100, n };
}

/** "Yig'ishga olish": bugungi postavkaga qo'shadi (new -> confirm) */
export async function wbShip(env: Env, orderId: string): Promise<string> {
  const today = new Date().toISOString().slice(0, 10);
  const key = `wbsupply:${today}`;
  let supplyId = await env.STATE.get(key);
  if (!supplyId) {
    const s = await wb(env, "/api/v3/supplies", {
      method: "POST",
      body: JSON.stringify({ name: `Bot ${today}` }),
    });
    supplyId = String(s.id);
    await env.STATE.put(key, supplyId, { expirationTtl: 3 * 86400 });
  }
  const add = (sid: string) =>
    wb(env, `/api/marketplace/v3/supplies/${sid}/orders`, { method: "PATCH", body: JSON.stringify({ orders: [Number(orderId)] }) });
  // Bugungi postavka hali ochiqmi? (topshirilgan bo'lsa — yangisi kerak). Aks holda HAMMA buyurtma bitta postavkaga tushadi
  const open = await wb(env, `/api/v3/supplies/${supplyId}`).then((x: any) => !x?.done).catch(() => true);
  if (!open) {
    const s = await wb(env, "/api/v3/supplies", { method: "POST", body: JSON.stringify({ name: `Bot ${today}` }) });
    supplyId = String(s.id);
    await env.STATE.put(key, supplyId, { expirationTtl: 3 * 86400 });
  }
  try {
    await add(supplyId);
  } catch (e) {
    // Postavka yopilgan/topshirilgan bo'lsa (409/404) — yangisini ochib qayta urinadi
    if (!/ (409|404):/.test((e as Error).message)) throw e;
    const s = await wb(env, "/api/v3/supplies", { method: "POST", body: JSON.stringify({ name: `Bot ${today}` }) });
    supplyId = String(s.id);
    await env.STATE.put(key, supplyId, { expirationTtl: 3 * 86400 });
    await add(supplyId);
  }
  return supplyId;
}

/** Buyurtmani bekor qilish */
export async function wbCancel(env: Env, orderId: string): Promise<void> {
  await wb(env, `/api/v3/orders/${orderId}/cancel`, { method: "PATCH" });
}

/** Postavka QR-kodi (PNG) */
export async function wbSupplyQr(env: Env, supplyId: string): Promise<Uint8Array> {
  const r = await wb(env, `/api/v3/supplies/${supplyId}/barcode?type=png`);
  if (!r.file) throw new Error("WB postavka QR-kodini bermadi");
  return b64ToBytes(r.file);
}

/** Stiker (PNG, 58x40) */
const b64ToBytes = (b64: string) => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

export async function wbLabel(env: Env, orderId: string): Promise<Uint8Array> {
  const all = await wbLabels(env, [orderId]);
  if (!all.length) throw new Error("WB stiker topilmadi (buyurtma avval yig'ishga olinishi kerak)");
  return all[0].png;
}

/** Bir nechta stiker birdan (maks. 100) */
export async function wbLabels(env: Env, orderIds: string[]): Promise<{ id: string; png: Uint8Array }[]> {
  const r = await wb(env, "/api/v3/orders/stickers?type=png&width=58&height=40", {
    method: "POST",
    body: JSON.stringify({ orders: orderIds.slice(0, 100).map(Number) }),
  });
  return (r.stickers ?? []).filter((x: any) => x.file).map((x: any) => ({ id: String(x.orderId), png: b64ToBytes(x.file) }));
}

/** Buyurtmalar holatini tekshirish */
export async function wbStatuses(env: Env, ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const r = await wb(env, "/api/v3/orders/status", {
    method: "POST",
    body: JSON.stringify({ orders: ids.map(Number) }),
  });
  const out: Record<string, string> = {};
  for (const o of r.orders ?? []) out[String(o.id)] = o.supplierStatus;
  return out;
}

/** Bugungi postavka ID (bot yaratgan) */
export async function wbTodaySupply(env: Env): Promise<string | null> {
  return env.STATE.get(`wbsupply:${new Date().toISOString().slice(0, 10)}`);
}

/**
 * Yuk joyi (qutisi, WB-MP stiker): postavkada quti bo'lmasa — 1 ta yaratadi va qutiga solinmagan barcha buyurtmalarni unga qo'shadi.
 * Qaytaradi: qutilar va ularning stikerlari (PNG).
 */
export async function wbBoxes(env: Env, supplyId: string, orderIds: string[]): Promise<{ id: string; png?: Uint8Array; n: number }[]> {
  const list = async () => ((await wb(env, `/api/v3/supplies/${supplyId}/trbx`))?.trbxes ?? []) as { id: string; orders?: number[] }[];
  let boxes = await list();
  if (!boxes.length) {
    const r = await wb(env, `/api/v3/supplies/${supplyId}/trbx`, { method: "POST", body: JSON.stringify({ amount: 1 }) });
    const ids: string[] = r?.trbxIds ?? [];
    boxes = ids.map((id) => ({ id, orders: [] }));
  }
  const inBox = new Set(boxes.flatMap((b) => (b.orders ?? []).map(String)));
  const rest = orderIds.filter((x) => !inBox.has(String(x))).map(Number);
  if (rest.length && boxes[0]) {
    await wb(env, `/api/v3/supplies/${supplyId}/trbx/${boxes[0].id}`, { method: "PATCH", body: JSON.stringify({ orderIds: rest }) });
    boxes = await list().catch(() => boxes);
  }
  const st = await wb(env, `/api/v3/supplies/${supplyId}/trbx/stickers?type=png`, { method: "POST", body: JSON.stringify({ trbxIds: boxes.map((b) => b.id) }) }).catch(() => null);
  const files: any[] = st?.stickers ?? [];
  return boxes.map((b, i) => ({ id: b.id, n: (b.orders ?? []).length || (i === 0 ? orderIds.length : 0), png: files[i]?.file ? b64ToBytes(files[i].file) : undefined }));
}

/** Bir nechta ochiq postavkani bittasiga birlashtirish (buyurtmalar ko'chiriladi, bo'sh qolganlari o'chiriladi) */
export async function wbMerge(env: Env, items: { id: string; supply: string }[]): Promise<{ target: string; moved: number; failed: number }> {
  const count = new Map<string, number>();
  for (const x of items) count.set(x.supply, (count.get(x.supply) ?? 0) + 1);
  const today = new Date().toISOString().slice(0, 10);
  const keyS = await env.STATE.get(`wbsupply:${today}`);
  const target = keyS && count.has(keyS) ? keyS : [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
  let moved = 0, failed = 0;
  for (const x of items) {
    if (x.supply === target) continue;
    try {
      await wb(env, `/api/marketplace/v3/supplies/${target}/orders`, { method: "PATCH", body: JSON.stringify({ orders: [Number(x.id)] }) });
      moved++;
    } catch (e) {
      failed++;
      console.log("wb merge:", (e as Error).message);
    }
  }
  for (const s of count.keys()) if (s !== target) await wb(env, `/api/v3/supplies/${s}`, { method: "DELETE" }).catch(() => {});
  await env.STATE.put(`wbsupply:${today}`, target, { expirationTtl: 3 * 86400 });
  return { target, moved, failed };
}

/** "Yukni jo'natish": postavkani yopib, yetkazishga topshirish + postavka QR-kodi (PNG) */
export async function wbHandover(env: Env, supplyId: string, orderIds: string[] = []): Promise<{ qr?: Uint8Array; boxes?: { id: string; png?: Uint8Array; n: number }[] }> {
  // WB talabi: topshirishdan oldin yuk joyi (quti) bo'lishi kerak — bo'lmasa yaratiladi, buyurtmalar unga solinadi
  let boxes: { id: string; png?: Uint8Array; n: number }[] | undefined;
  if (orderIds.length) boxes = await wbBoxes(env, supplyId, orderIds).catch((e) => { console.log("wb boxes:", (e as Error).message); return undefined; });
  await wb(env, `/api/v3/supplies/${supplyId}/deliver`, { method: "PATCH" });
  await env.STATE.delete(`wbsupply:${new Date().toISOString().slice(0, 10)}`);
  try {
    const r = await wb(env, `/api/v3/supplies/${supplyId}/barcode?type=png`);
    if (r.file) return { qr: b64ToBytes(r.file), boxes };
  } catch (e) {
    console.log("supply barcode:", (e as Error).message);
  }
  return { boxes };
}

/* ---------- Narxlar (discounts-prices-api) ---------- */
const PRICES = "https://discounts-prices-api.wildberries.ru";
async function wbp<T = any>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(PRICES + path, { ...init, headers: { Authorization: env.WB_API_TOKEN ?? "", "content-type": "application/json", ...(init.headers ?? {}) } });
  const t = await res.text();
  if (!res.ok) throw new Error(`WB narx ${res.status}: ${t.slice(0, 300)}`);
  return (t ? JSON.parse(t) : {}) as T;
}
export interface WbPrice { nmID: number; vendorCode: string; price: number; discount: number; final: number }
export async function wbPrices(env: Env): Promise<WbPrice[]> {
  const out: WbPrice[] = [];
  for (let off = 0; off < 5000; off += 1000) {
    const r: any = await wbp(env, `/api/v2/list/goods/filter?limit=1000&offset=${off}`);
    const L: any[] = r?.data?.listGoods ?? [];
    for (const g of L) {
      const s = g.sizes?.[0] ?? {};
      out.push({ nmID: g.nmID, vendorCode: g.vendorCode, price: Number(s.price ?? 0), discount: Number(g.discount ?? 0), final: Number(s.discountedPrice ?? 0) });
    }
    if (L.length < 1000) break;
  }
  return out;
}
/** Narxni foizga oshirish (chegirma o'zgarmaydi) — yuklash vazifasi ID sini qaytaradi */
export async function wbRaisePrices(env: Env, items: WbPrice[], pct: number): Promise<{ id?: number; data: { nmID: number; price: number; discount: number }[] }> {
  const data = items.filter((x) => x.price > 0).map((x) => ({ nmID: x.nmID, price: Math.round(x.price * (1 + pct / 100)), discount: x.discount }));
  const r: any = await wbp(env, "/api/v2/upload/task", { method: "POST", body: JSON.stringify({ data }) });
  return { id: r?.data?.id, data };
}
export async function wbPriceTask(env: Env, id: number): Promise<any> {
  return wbp(env, `/api/v2/history/tasks?uploadID=${id}`).catch((e) => ({ err: String((e as Error).message) }));
}
