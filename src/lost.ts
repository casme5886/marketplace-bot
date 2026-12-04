/**
 * 🔎 Yo'qolgan tovarlarni professional qidirish (Uzum Market). Bir nechta manba solishtiriladi:
 *  1) 🏭 Uzum omborida yo'qolgan — Uzum o'zi «yo'qolgan» deb belgilagan qoldiq (SKU kartochkasi: quantityMissing)
 *  2) 💔 Omborda nuqsonli — Uzum «brak» deb belgilagan qoldiq (quantityDefected)
 *  3) 📦 FBO qabulida farq — ta'minlashda yuborilgan (reja) > qabul qilingan (haqiqatda), SKU bo'yicha, sababi bilan
 *  4) 🚚 FBS topshirishda farq — ta'minlashdagi buyurtmalar > Uzum qabul qilgan buyurtmalar
 *  5) ↩️ Qaytarishlar Uzum omborida kutmoqda — olib ketilmagan qaytarishlar (pullik saqlash xavfi)
 * Qidiruv fon rejimida ishlaydi va xabarni jonli yangilab turadi (🔍/🔎 qimirlaydi).
 */
import type { Env } from "./types";
import { escapeHtml, tg } from "./telegram";
import { svcAccId, uzumAccounts, uzumGet, uzumSellerId, uzumShops } from "./uzum";
import { getOwner } from "./auth";
import { sendText } from "./telegram";
import * as CL from "./clients";

type Btn = { text: string; callback_data: string; style?: string };
export interface LScreen {
  text: string;
  reply_markup: { inline_keyboard: Btn[][] };
}

interface FboLoss {
  accId: string;
  shopId: number;
  invId: number;
  problems: string[];
  title?: string;
  acc: string;
  shop: string;
  invoice: string;
  date: string;
  sku: string;
  sent: number;
  got: number;
  price: number;
  skuId?: number;
  barcode?: string;
  sell?: number;
  comm?: number;
}
interface FbsLoss {
  acc: string;
  invoice: string;
  date: string;
  orders: number;
  accepted: number;
  sum: number;
}
interface StockLoss {
  shop: string;
  sku: string;
  title: string;
  qty: number;
  price: number;
  barcode?: string;
  sell?: number;
  comm?: number;
}
interface ReturnWait {
  shop: string;
  id: string;
  type: string;
  days: number | null; // bepul saqlashgacha qolgan kun (manfiy — pullik boshlangan)
  slot: boolean;
}
/** FBS: xaridor qaytargan / bekor qilingan, lekin sotuvchiga qaytarish nakladnoyida kelmagan tovar */
interface FbsBack {
  shop: string;
  shopId: number;
  sku: string;
  title: string;
  barcode?: string;
  qty: number; // qaytmagan dona
  price: number; // sotuv narxi (buyurtmadagi)
  since: string; // eng eski qaytmagan voqea sanasi
  days: number; // necha kundan beri
  orders: string[]; // buyurtma raqamlari
}
/** Qaytarish nakladnoyida Uzum yig'a olmagan (topilmagan) tovar */
interface PackShort {
  shop: string;
  shopId: number;
  id: string; // qaytarish nakladnoyi
  type: string;
  status: string;
  sku: string;
  title: string;
  need: number;
  packed: number;
  price: number;
  date: string;
  barcode?: string;
  sell?: number;
}
/** FBS: yo'lda yoki punktda uzoq turib qolgan buyurtma */
interface Stuck {
  shop: string;
  shopId: number;
  order: string;
  status: string;
  days: number;
  sum: number;
  items: string;
}
/** Moliya: pul tushmagan buyurtma */
interface Unpaid {
  shopId: number;
  shop: string;
  order: string;
  sku: string;
  title: string;
  qty: number;
  sum: number; // sotuv narxi × dona
  days: number;
  why: string;
}
/** Moliya: e'tiroz bildirsa bo'ladigan ushlanma (pullik saqlash, jarima, bekor qilingan buyurtma logistikasi) */
interface Charge {
  shopId: number;
  shop: string;
  kind: "storage" | "fine" | "logistics";
  title: string;
  amount: number;
  date: string;
  ref: string; // nakladnoy yoki buyurtma raqami
}
interface Report {
  t: number;
  months: string[];
  fbo: FboLoss[];
  fbs: FbsLoss[];
  missing: StockLoss[];
  defected: StockLoss[];
  returns: ReturnWait[];
  fbsBack?: FbsBack[];
  packShort?: PackShort[];
  stuck?: Stuck[];
  unpaid?: Unpaid[];
  charges?: Charge[];
  checked: { shops: number; skus: number; invoices: number; fbsInvoices: number; returns: number; fbsReturns?: number };
  errs: string[];
}

const KEYP = "lost:report:v7";
const keyOf = (months: string[]) => `${KEYP}:${[...months].sort().join(",")}`;

/* ---------- Oylar ---------- */
const MONTHS_UZ = ["Yanvar", "Fevral", "Mart", "Aprel", "May", "Iyun", "Iyul", "Avgust", "Sentabr", "Oktabr", "Noyabr", "Dekabr"];
const TZ = 5 * 3600e3;
/** Oxirgi N oy (joriy oy birinchi), "YYYYMM" ko'rinishida — kelmagan oylar yo'q */
export function lastMonths(n = 6): string[] {
  const d = new Date(Date.now() + TZ);
  let y = d.getUTCFullYear(), m = d.getUTCMonth();
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(`${y}${String(m + 1).padStart(2, "0")}`);
    m--;
    if (m < 0) {
      m = 11;
      y--;
    }
  }
  return out;
}
export const monthLabel = (ym: string) => `${MONTHS_UZ[Number(ym.slice(4)) - 1]} ${ym.slice(0, 4)}`;
/** Sana (ms) tanlangan oylardan biriga tushadimi */
const inMonths = (ms: number | null, months: Set<string>) => {
  if (!ms) return true; // sanasi noma'lum — tashlab ketmaymiz
  const d = new Date(ms + TZ);
  return months.has(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
};
/** "25.09.2026" -> ms */
const parseDmy = (s: string): number | null => {
  const m = String(s ?? "").match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) - TZ + 12 * 3600e3 : null;
};
const money = (n: number) => `${Math.round(n).toLocaleString("ru-RU").replace(/\s/g, " ")} so'm`;
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const qs = (o: Record<string, string | number>) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
const day = (ms: number) => {
  const d = new Date(ms + 5 * 3600e3);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
};

const STEPS = ["📦 FBO ta'minlashlar (reja ↔ qabul)", "🏭 Ombordagi qoldiqlar (yo'qolgan / nuqsonli)", "🚚 FBS ta'minlashlar (topshirildi ↔ qabul)", "↩️ Qaytarishlar (olib ketilmagan)", "🔁 FBS qaytgan tovarlar va qaytarish nakladnoylari", "⏳ Yo'lda qotib qolgan FBS buyurtmalar", "💰 Moliya hisoboti (pul tushmagan, ushlanmalar)"];
/** Buyurtma shuncha kundan beri «Jarayonda» va yetkazilmagan — pul tushmagan */
const UNPAID_NODELIV_DAYS = 14;
/** Yetkazilganiga shuncha kun bo'ldi, lekin pul hali yechib olishga o'tmagan */
const UNPAID_DELIV_DAYS = 15;
/** Yo'lda (punktda qabul qilingan → saralash) shuncha kundan ko'p tursa — shubhali */
const STUCK_TRANSIT_DAYS = 7;
/** Xaridor punktida shuncha kundan ko'p tursa — shubhali (odatda qaytariladi) */
const STUCK_PICKUP_DAYS = 16;
const ST_UZ: Record<string, string> = { ACCEPTED_AT_DP: "punktda qabul qilingan", DELIVERING: "yo'lda", DELIVERED: "saralash markazida", DELIVERED_TO_CUSTOMER_DELIVERY_POINT: "xaridor punktida" };
/** Xaridor qaytargan FBS tovar shu kundan ko'p vaqt qaytarish nakladnoyida ko'rinmasa — shubhali */
const FBS_BACK_DAYS = 14;

/** Qidiruv doirasi: qaysi profil va qaysi do'konlar (mijoz uchun — faqat o'z do'konlari) */
export type LostScope = { acc: { id: string; label: string }; shops: { id: number; name: string }[] }[];

async function scan(env: Env, monthsArr: string[], progress: (step: number, note: string) => void, scope?: LostScope): Promise<Report> {
  const months = new Set(monthsArr);
  const oldest = Math.min(...monthsArr.map((ym) => Date.UTC(+ym.slice(0, 4), +ym.slice(4) - 1, 1) - TZ));
  const rep: Report = { t: Date.now(), months: monthsArr, fbo: [], fbs: [], missing: [], defected: [], returns: [], checked: { shops: 0, skus: 0, invoices: 0, fbsInvoices: 0, returns: 0 }, errs: [] };
  const accs = scope ? [] : await uzumAccounts(env);
  const all: { acc: { id: string; label: string }; shops: { id: number; name: string }[] }[] = scope ? scope.map((x) => ({ acc: x.acc, shops: x.shops })) : [];
  const allowed = scope ? new Set(scope.flatMap((x) => x.shops.map((sh) => sh.id))) : null;
  for (const a of accs) {
    try {
      all.push({ acc: a, shops: await uzumShops(env, a.id) });
    } catch (e) {
      rep.errs.push(`${a.label}: ${(e as Error).message.slice(0, 100)}`);
    }
  }
  rep.checked.shops = all.reduce((s, x) => s + x.shops.length, 0);

  // 1) FBO ta'minlashlar
  for (const { acc: a, shops } of all) {
    for (const s of shops) {
      progress(0, s.name);
      try {
        for (let page = 0; page < 6; page++) {
          const list = await uzumGet<any[]>(env, a.id, `/seller/shop/${s.id}/invoice?${qs({ page, size: 30 })}`);
          const arr = Array.isArray(list) ? list : [];
          rep.checked.invoices += arr.length;
          for (const inv of arr) {
            const sent = Number(inv.totalToStock ?? 0), got = Number(inv.totalAccepted ?? 0);
            const when = inv.dateAccepted ? Number(inv.dateAccepted) : parseDmy(inv.dateCreated);
            if (!inMonths(when, months)) continue;
            if (inv.invoiceStatus?.value !== "ACCEPTED" || got >= sent) continue;
            const num = String(inv.invoiceNumber ?? inv.id);
            const prods = await uzumGet<any[]>(env, a.id, `/seller/shop/${s.id}/invoice/getInvoiceProducts?${qs({ invoiceId: inv.id })}`).catch(() => []);
            for (const p of Array.isArray(prods) ? prods : []) {
              const skus: any[] = p.skuForInvoiceDtoList?.length ? p.skuForInvoiceDtoList : [p];
              for (const k of skus) {
                const q = Number(k.quantityToStock ?? 0), ac = Number(k.quantityAccepted ?? 0);
                if (ac >= q) continue;
                rep.fbo.push({
                  accId: a.id,
                  shopId: s.id,
                  invId: Number(inv.id),
                  problems: (k.issue?.problemTypes ?? []).map(String),
                  title: String(p.productTitle ?? ""),
                  acc: a.label,
                  shop: s.name,
                  invoice: num.length === 13 ? num.slice(0, 12) : num,
                  date: inv.dateAccepted ? day(Number(inv.dateAccepted)) : String(inv.dateCreated ?? ""),
                  sku: String(k.skuTitle ?? p.skuTitle ?? "SKU").trim(),
                  sent: q,
                  got: ac,
                  price: Number(k.purchasePrice ?? p.purchasePrice ?? 0),
                  skuId: Number(k.id ?? k.skuId ?? 0),
                  barcode: k.barcode ? String(k.barcode) : p.barcode ? String(p.barcode) : undefined,
                });
              }
            }
          }
          if (arr.length < 30) break;
          // Ro'yxat yangidan eskiga — tanlangan davrdan eski sahifalarga o'tmaymiz
          const last = arr[arr.length - 1];
          const lw = last?.dateAccepted ? Number(last.dateAccepted) : parseDmy(last?.dateCreated);
          if (lw && lw < oldest - 31 * 864e5) break;
        }
      } catch (e) {
        rep.errs.push(`FBO ${s.name}: ${(e as Error).message.slice(0, 100)}`);
      }
    }
  }

  // 2) Ombordagi qoldiqlar: Uzum belgilagan yo'qolgan / nuqsonli (+ SKU ma'lumoti: shtrix-kod, sotuv narxi, komissiya)
  const skuInfo = new Map<number, { barcode?: string; sell?: number; comm?: number }>();
  const pct = (v: any) => (v == null || v === "" || !isFinite(Number(v)) ? undefined : Number(v) > 1 ? Number(v) : Number(v) * 100);
  for (const { acc: a, shops } of all) {
    for (const s of shops) {
      progress(1, s.name);
      try {
        for (let page = 0; page < 20; page++) {
          const r = await uzumGet<any>(env, a.id, `/seller/shop/${s.id}/product/getProducts?${qs({ page, size: 100, filter: "ALL" })}`);
          const list: any[] = r?.productList ?? [];
          for (const p of list) {
            for (const k of p.skuList ?? []) {
              rep.checked.skus++;
              const info = {
                barcode: k.barcode ? String(k.barcode) : k.barCode ? String(k.barCode) : undefined,
                sell: Number(k.price ?? k.sellPrice ?? k.fullPrice ?? 0) || undefined,
                comm: pct(k.commission ?? k.commissionPercent ?? p.commission ?? p.commissionPercent),
              };
              for (const id of [k.skuId, k.id]) if (id) skuInfo.set(Number(id), info);
              const row = { shop: s.name, sku: String(k.skuFullTitle ?? k.skuTitle ?? ""), title: String(k.productTitle ?? p.title ?? ""), price: Number(k.purchasePrice ?? k.price ?? 0), ...info };
              if (Number(k.quantityMissing ?? 0) > 0) rep.missing.push({ ...row, qty: Number(k.quantityMissing) });
              if (Number(k.quantityDefected ?? 0) > 0) rep.defected.push({ ...row, qty: Number(k.quantityDefected) });
            }
          }
          if (list.length < 100) break;
        }
      } catch (e) {
        rep.errs.push(`Qoldiq ${s.name}: ${(e as Error).message.slice(0, 100)}`);
      }
    }
  }

  // Bir do'kon bir nechta profil orqali ko'rinsa — takrorlar olib tashlanadi
  const uniq = <T,>(a: T[], key: (x: T) => string) => {
    const seen = new Set<string>();
    return a.filter((x) => (seen.has(key(x)) ? false : (seen.add(key(x)), true)));
  };
  rep.fbo = uniq(rep.fbo, (x) => `${x.shopId}:${x.invId}:${x.skuId ?? x.sku}`);
  rep.missing = uniq(rep.missing, (x) => `${x.shop}:${x.barcode ?? x.sku}`);
  rep.defected = uniq(rep.defected, (x) => `${x.shop}:${x.barcode ?? x.sku}`);
  for (const f of rep.fbo) {
    const i = f.skuId ? skuInfo.get(f.skuId) : undefined;
    if (i) {
      f.barcode = f.barcode ?? i.barcode;
      f.sell = i.sell;
      f.comm = i.comm;
    }
  }

  // 3) FBS ta'minlashlar
  for (const { acc: a } of all) {
    progress(2, a.label);
    try {
      const sellerId = await uzumSellerId(env, a.id);
      for (let page = 0; page < 10; page++) {
        const list = await uzumGet<any[]>(env, a.id, `/seller/fbs/invoice?${qs({ sellerId, statuses: "ACCEPTED", page, size: 20 })}`);
        const arr = Array.isArray(list) ? list : [];
        rep.checked.fbsInvoices += arr.length;
        for (const x of arr) {
          if (allowed) {
            // Mijoz rejimi: faqat o'z do'konlariga tegishli nakladnoylar
            const sid = Number(x.shopId ?? x.shop?.id ?? 0);
            if (!sid || !allowed.has(sid)) continue;
          }
          const n = Number(x.numberOrders ?? 0), ok = Number(x.numberAcceptedOrders ?? 0);
          if (ok >= n) continue;
          if (!inMonths(x.acceptedDate ? Number(x.acceptedDate) : x.dateCreated ? Number(x.dateCreated) : null, months)) continue;
          rep.fbs.push({
            acc: a.label,
            invoice: String(x.number ?? x.id),
            date: x.acceptedDate ? day(Number(x.acceptedDate)) : "",
            orders: n,
            accepted: ok,
            sum: Number(x.fullPrice ?? 0) - Number(x.acceptedPrice ?? x.fullPrice ?? 0),
          });
        }
        if (arr.length < 20) break;
      }
    } catch (e) {
      rep.errs.push(`FBS ${a.label}: ${(e as Error).message.slice(0, 100)}`);
    }
  }

  rep.fbs = uniq(rep.fbs, (x) => x.invoice);
  // 4) Qaytarishlar: omborda kutayotganlar
  for (const { acc: a, shops } of all) {
    for (const s of shops) {
      progress(3, s.name);
      try {
        const r = await uzumGet<any[]>(env, a.id, `/seller/shop/${s.id}/return?${qs({ page: 0, size: 30 })}`);
        const arr = Array.isArray(r) ? r : [];
        rep.checked.returns += arr.length;
        for (const x of arr) {
          if (/COMPLETE|CANCEL|ISSUED|DONE/i.test(String(x.status ?? ""))) continue;
          if (!inMonths(x.dateCreated ? Number(x.dateCreated) : null, months)) continue;
          const start = x.paidStorage?.startDate ? Number(x.paidStorage.startDate) : null;
          rep.returns.push({
            shop: s.name,
            id: String(x.id),
            type: x.type === "FBS" ? "FBS qaytarish" : /DEFECT/i.test(String(x.type)) ? "Yaroqsiz" : String(x.type ?? ""),
            days: start ? Math.ceil((start - Date.now()) / 864e5) : null,
            slot: Boolean(x.timeSlotReservation?.timeFrom),
          });
        }
      } catch (e) {
        rep.errs.push(`Qaytarish ${s.name}: ${(e as Error).message.slice(0, 100)}`);
      }
    }
  }
  rep.returns = uniq(rep.returns, (x) => x.id);

  // 5) FBS: xaridor qaytargan yoki punktda qabul qilingandan keyin bekor qilingan tovarlar
  //    ↔ sotuvchiga qaytarish nakladnoylari (FBS turi). Qaytgan dona eng eski voqealarga taqsimlanadi (FIFO);
  //    FBS_BACK_DAYS kundan eski, hali qaytmagan qoldiq — "sizga qaytmagan".
  rep.fbsBack = [];
  rep.packShort = [];
  rep.stuck = [];
  rep.checked.fbsReturns = 0;
  const pages = async <T,>(f: (page: number) => Promise<T[]>, max = 30): Promise<T[]> => {
    const out: T[] = [];
    for (let page = 0; page < max; page++) {
      const a = await f(page);
      out.push(...a);
      if (a.length < 20) break;
    }
    return out;
  };
  // Uzum bir sotuvchining FBS qaytarishlarini BOSHQA do'koni nakladnoyiga birlashtirib yuborishi mumkin —
  // shuning uchun voqealar va qaytganlar butun hisob bo'yicha (SKU kodi bo'yicha) solishtiriladi.
  type Ev = { t: number; n: number; order: string; shop: string; shopId: number };
  const ev = new Map<string, Ev[]>();
  const evSeen = new Set<string>();
  const info = new Map<string, { title: string; barcode: string; price: number }>();
  const back = new Map<string, number>();
  const retSeen = new Set<string>();
  const add = (sku: string, e: Ev) => {
    if (!sku) return;
    const k = `${e.order}|${sku}|${e.t}`;
    if (evSeen.has(k)) return; // ikki profil orqali bir do'kon ko'rinsa — takrorlanmasin
    evSeen.add(k);
    const l = ev.get(sku) ?? [];
    l.push(e);
    ev.set(sku, l);
  };
  const now = Date.now();
  for (const { acc: a, shops } of all) {
    for (const s of shops) {
      progress(4, s.name);
      try {
        const note = (it: any) => {
          const sku = String(it?.skuTitle ?? "");
          if (!sku) return;
          const prev = info.get(sku);
          info.set(sku, { title: String(it.title ?? prev?.title ?? ""), barcode: String(it.barcode ?? prev?.barcode ?? ""), price: Number(it.price ?? 0) || prev?.price || 0 });
        };
        const v2 = (st: string) => (page: number) =>
          uzumGet<any>(env, a.id, `/seller/fbs/v2/orders?${qs({ page, size: 20, sortBy: "CREATED_DATE", sortOrder: "DESC", scheme: "FBS", statuses: st, shopIds: s.id, places: "STOCK,DROP_OFF" })}`).then((r) => (Array.isArray(r?.orders) ? r.orders : []));
        // Xaridor qaytargan (qisman qaytarish ham): returnCount + oxirgi qaytgan tovar
        const returned = await pages<any>((page) => uzumGet<any>(env, a.id, `/seller/fbs/v2/orders/returned?${qs({ page, size: 20, shopIds: s.id })}`).then((r) => (Array.isArray(r?.orders) ? r.orders : [])));
        for (const o of returned) {
          const it = o.lastReturnedItem;
          if (!it) continue;
          note(it);
          add(String(it.skuTitle ?? ""), { t: Number(o.returnDate ?? 0), n: Number(o.returnCount ?? it.amount ?? 1) || 1, order: String(o.publicId ?? o.id), shop: s.name, shopId: s.id });
        }
        // Narxlar: qaytgan buyurtmalardagi tovar narxi
        for (const o of await pages<any>(v2("RETURNED"), 10)) for (const it of o.orderItems ?? []) note(it);
        // Punktda qabul qilingan, keyin bekor qilingan — tovar Uzum qo'lida qolgan
        for (const o of await pages<any>(v2("CANCELED"), 15)) {
          if (!o.acceptedDate) continue;
          for (const it of o.orderItems ?? []) {
            note(it);
            add(String(it.skuTitle ?? ""), { t: Number(o.dateCancelled ?? o.acceptedDate ?? 0), n: Number(it.amount ?? 1) || 1, order: String(o.publicId ?? o.id), shop: s.name, shopId: s.id });
          }
        }
        // Sotuvchiga qaytarish nakladnoylari: FBS — qaytgan donalar; har qanday turi — yig'ilmay qolganlar
        const rets = await pages<any>((page) => uzumGet<any[]>(env, a.id, `/seller/shop/${s.id}/return?${qs({ page, size: 20 })}`).then((r) => (Array.isArray(r) ? r : [])), 20);
        for (const x of rets) {
          const status = String(x.status ?? "");
          if (/CANCEL/i.test(status) || retSeen.has(String(x.id))) continue;
          retSeen.add(String(x.id));
          const isFbs = String(x.type) === "FBS";
          const packedStage = /ASSEMBLED|COMPLETE|ISSUED|DONE/i.test(status);
          if (!isFbs && !packedStage) continue;
          if (isFbs) rep.checked.fbsReturns!++;
          const d = await uzumGet<any>(env, a.id, `/seller/shop/${s.id}/return/${x.id}`).catch(() => null);
          for (const it of d?.returnItems ?? []) {
            const sku = String(it.skuTitle ?? "");
            const need = Number(it.amount ?? 0), packed = it.packedAmount == null ? need : Number(it.packedAmount);
            if (isFbs) back.set(sku, (back.get(sku) ?? 0) + need); // yig'ilmagani alohida — packShort
            const t0 = Number(x.assembledDate ?? x.dateCreated ?? 0);
            if (packedStage && packed < need && inMonths(t0 || null, months)) {
              rep.packShort!.push({
                shop: s.name, shopId: s.id, id: String(x.id), type: String(x.type ?? ""), status, sku,
                title: String(it.productTitle ?? ""), need, packed,
                barcode: info.get(sku)?.barcode || skuInfo.get(Number(it.skuId))?.barcode || undefined,
                sell: info.get(sku)?.price || skuInfo.get(Number(it.skuId))?.sell || undefined,
                price: info.get(sku)?.price || skuInfo.get(Number(it.skuId))?.sell || Number(it.purchasePrice ?? 0) || 0,
                date: t0 ? day(t0) : "",
              });
            }
          }
        }
        // Yo'lda / punktda qotib qolgan FBS buyurtmalar
        for (const st of ["ACCEPTED_AT_DP", "DELIVERING", "DELIVERED", "DELIVERED_TO_CUSTOMER_DELIVERY_POINT"]) {
          const pickup = st === "DELIVERED_TO_CUSTOMER_DELIVERY_POINT";
          for (const o of await pages<any>(v2(st), 10).catch(() => [] as any[])) {
            const base = Number(pickup ? o.deliveredToDeliveryPointDate : o.acceptedDate ?? o.deliveringDate ?? o.dateCreated) || 0;
            if (!base) continue;
            const days = Math.floor((now - base) / 864e5);
            if (days < (pickup ? STUCK_PICKUP_DAYS : STUCK_TRANSIT_DAYS)) continue;
            const items = (o.orderItems ?? []) as any[];
            rep.stuck!.push({
              shop: s.name, shopId: s.id, order: String(o.publicId ?? o.id), status: ST_UZ[st] ?? st, days,
              sum: Number(o.price ?? items.reduce((t: number, i: any) => t + Number(i.price ?? 0) * Number(i.amount ?? 1), 0)),
              items: items.map((i) => `${i.skuTitle ?? ""} ×${i.amount ?? 1}`).join(", ").slice(0, 160),
            });
          }
        }
        progress(5, s.name);
      } catch (e) {
        rep.errs.push(`FBS qaytgan ${s.name}: ${(e as Error).message.slice(0, 100)}`);
      }
    }
  }
  for (const [sku, list] of ev) {
    list.sort((x, y) => x.t - y.t);
    let left = back.get(sku) ?? 0;
    const missBy = new Map<number, { shop: string; qty: number; oldest: number; ords: string[] }>();
    for (const e of list) {
      const used = Math.min(left, e.n);
      left -= used;
      const rest = e.n - used;
      if (rest <= 0) continue;
      if (now - e.t < FBS_BACK_DAYS * 864e5) continue; // yangi — hali yo'lda bo'lishi mumkin
      if (!inMonths(e.t || null, months)) continue;
      const m = missBy.get(e.shopId) ?? { shop: e.shop, qty: 0, oldest: 0, ords: [] };
      m.qty += rest;
      if (!m.oldest) m.oldest = e.t;
      m.ords.push(e.order);
      missBy.set(e.shopId, m);
    }
    const inf = info.get(sku);
    for (const [shopId, m] of missBy) {
      rep.fbsBack.push({
        shop: m.shop,
        shopId,
        sku,
        title: inf?.title ?? "",
        barcode: inf?.barcode || undefined,
        qty: m.qty,
        price: inf?.price ?? 0,
        since: m.oldest ? day(m.oldest) : "",
        days: m.oldest ? Math.floor((now - m.oldest) / 864e5) : 0,
        orders: [...new Set(m.ords)].slice(0, 20),
      });
    }
  }
  rep.fbsBack = uniq(rep.fbsBack, (x) => `${x.shopId}:${x.sku}`).sort((x, y) => y.qty * y.price - x.qty * x.price);
  // 6) Moliya hisoboti: sotilgan, lekin pul tushmagan; e'tiroz qilsa bo'ladigan ushlanmalar
  rep.unpaid = [];
  rep.charges = [];
  const soldAt = new Map<string, { p: number; t: number }>(); // SKU → oxirgi haqiqiy sotuv narxi (moliya hisobotidan)
  for (const { acc: a, shops } of all) {
    if (!shops.length) continue;
    progress(6, a.label);
    const ids = shops.map((x) => x.id).join(",");
    const shopName = new Map(shops.map((x) => [x.id, x.name]));
    try {
      const now = Date.now();
      const od: any[] = [];
      for (let page = 0; page < 40; page++) {
        const r = await uzumGet<any>(env, a.id, `/v1/seller/finance/orders?${qs({ page, size: 100, shopIds: ids, group: "false" })}`);
        const arr = Array.isArray(r?.items) ? r.items : [];
        od.push(...arr);
        if (arr.length < 100) break;
      }
      const ex: any[] = [];
      for (let page = 0; page < 40; page++) {
        const r = await uzumGet<any>(env, a.id, `/v1/seller/finance/expenses?${qs({ page, size: 100, shopIds: ids })}`);
        const arr = Array.isArray(r?.items) ? r.items : [];
        ex.push(...arr);
        if (arr.length < 100) break;
      }
      for (const o of od) {
        const sk = String(o.product?.skuTitle ?? ""), t = Date.parse(o.orderedAt ?? "") || 0, p = Number(o.sellPrice ?? 0);
        if (sk && p > 0 && String(o.status) !== "CANCELED" && (soldAt.get(sk)?.t ?? 0) < t) soldAt.set(sk, { p, t });
      }
      for (const o of od) {
        if (String(o.status) !== "PROCESSING" || !shopName.has(Number(o.shopId))) continue;
        const ordered = Date.parse(o.orderedAt ?? "");
        const deliv = o.deliveredAt ? Date.parse(o.deliveredAt) : 0;
        const dOrd = Math.floor((now - ordered) / 864e5), dDel = deliv ? Math.floor((now - deliv) / 864e5) : 0;
        let why = "";
        if (!deliv && dOrd >= UNPAID_NODELIV_DAYS) why = `${dOrd} kundan beri yetkazilmagan, pul tushmagan`;
        else if (deliv && dDel >= UNPAID_DELIV_DAYS) why = `yetkazilganiga ${dDel} kun bo'ldi, pul hali yechib olishga o'tmagan`;
        if (!why || !inMonths(ordered || null, months)) continue;
        rep.unpaid.push({
          shopId: Number(o.shopId), shop: shopName.get(Number(o.shopId)) ?? "", order: String(o.orderId), sku: String(o.product?.skuTitle ?? ""),
          title: String(o.product?.title ?? ""), qty: Number(o.quantity ?? 1), sum: Number(o.sellPrice ?? 0) * Number(o.quantity ?? 1), days: deliv ? dDel : dOrd, why,
        });
      }
      // Kompensatsiya qilingan (REFUND) saqlash/logistika — chiqarib tashlash uchun
      const refunded = new Map<string, number>();
      // Matn tili har xil bo'lishi mumkin (uz/ru) — raqamni «№ 123» yoki «[123]» dan olamiz
      const refOf = (t: string) => (t.match(/№\s*(\d{6,})/) ?? t.match(/\[(\d{6,})\]/) ?? t.match(/(\d{9,})/) ?? [])[1] ?? "";
      for (const e of ex) if (String(e.type) === "REFUND") { const r = `${e.sourceType}:${refOf(String(e.serviceName ?? ""))}`; refunded.set(r, (refunded.get(r) ?? 0) + Number(e.amount ?? 0)); }
      const ordStatus = new Map<string, string[]>();
      for (const o of od) { const k = String(o.orderId); ordStatus.set(k, [...(ordStatus.get(k) ?? []), String(o.status)]); }
      const agg = new Map<string, Charge>();
      for (const e of ex) {
        if (String(e.type) !== "PAYMENT" || !shopName.has(Number(e.shopId))) continue;
        const name = String(e.serviceName ?? ""), src = String(e.sourceType ?? ""), code = String(e.code ?? "");
        const t = Date.parse(e.serviceAt ?? e.paidAt ?? "");
        if (!inMonths(t || null, months)) continue;
        const ref = refOf(name);
        let kind: Charge["kind"] | null = null;
        // Kodlar: С000004 — qaytarishni saqlash; C000007 — qabuldagi farq jarimasi; FBS002/3/4 — FBS jarimalari
        if (src === "STORAGE" && /0{3}4$/.test(code)) kind = "storage";
        else if (/^FBS00[2-9]$|0{3}7$/.test(code) || /Штраф|jarima/i.test(name)) kind = "fine";
        else if (src === "LOGISTICS" && ref && (ordStatus.get(ref) ?? []).length && (ordStatus.get(ref) ?? []).every((x) => x === "CANCELED")) kind = "logistics";
        if (!kind) continue;
        const key = `${kind}:${e.shopId}:${ref || code}:${kind === "fine" ? e.id : ""}`;
        const c = agg.get(key) ?? { shopId: Number(e.shopId), shop: shopName.get(Number(e.shopId)) ?? "", kind, title: name.replace(/\s*-\s*\d{4}-\d{2}-\d{2}.*$/, "").slice(0, 140), amount: 0, date: t ? day(t) : "", ref };
        c.amount += Number(e.amount ?? 0);
        agg.set(key, c);
      }
      for (const c of agg.values()) {
        const back = c.ref ? refunded.get(`${c.kind === "storage" ? "STORAGE" : c.kind === "logistics" ? "LOGISTICS" : "x"}:${c.ref}`) ?? 0 : 0;
        const left = c.amount - back;
        if (left > 0) rep.charges.push({ ...c, amount: left });
      }
    } catch (e) {
      const m = (e as Error).message;
      rep.errs.push(/40[13]|forbidden|access|доступ/i.test(m)
        ? `Moliya hisoboti ochilmadi (${a.label}): Uzum kabinetida bot raqamiga moliya (Финансы) bo'limini ko'rish huquqini bering — Сотрудники → xodim → huquqlar.`
        : `Moliya ${a.label}: ${m.slice(0, 100)}`);
    }
  }
  // Kompensatsiya narxi: katalogdagi narx emas, oxirgi haqiqiy sotuv narxi (chegirma bilan)
  for (const x of rep.packShort ?? []) { const v = soldAt.get(x.sku); if (v) { x.sell = v.p; x.price = v.p; } }
  for (const x of rep.fbsBack ?? []) { const v = soldAt.get(x.sku); if (v && !x.price) x.price = v.p; }
  rep.unpaid = uniq(rep.unpaid, (x) => `${x.order}:${x.sku}`).sort((x, y) => y.days - x.days);
  rep.charges = uniq(rep.charges, (x) => `${x.shopId}:${x.kind}:${x.ref}:${x.title}:${x.amount}:${x.date}`);
  rep.charges.sort((x, y) => y.amount - x.amount);
  rep.packShort = uniq(rep.packShort, (x) => `${x.shopId}:${x.id}:${x.sku}`);
  rep.stuck = uniq(rep.stuck, (x) => `${x.shopId}:${x.order}`).sort((x, y) => y.days - x.days);
  return rep;
}

/* ---------- Natija ekrani ---------- */

export async function cachedLost(env: Env, months: string[]): Promise<Report | null> {
  const raw = await env.STATE.get(keyOf(months));
  if (!raw) return null;
  const r = JSON.parse(raw) as Report;
  return Date.now() - r.t < 15 * 60e3 ? r : null;
}

export function renderLost(r: Report): LScreen {
  const multi = new Set(r.fbo.map((x) => x.acc)).size > 1;
  const fboQty = r.fbo.reduce((s, x) => s + (x.sent - x.got), 0);
  const fboSum = r.fbo.reduce((s, x) => s + (x.sent - x.got) * x.price, 0);
  const fbsQty = r.fbs.reduce((s, x) => s + (x.orders - x.accepted), 0);
  const missQty = r.missing.reduce((s, x) => s + x.qty, 0);
  const defQty = r.defected.reduce((s, x) => s + x.qty, 0);
  const paidRet = r.returns.filter((x) => x.days !== null && x.days <= 0).length;

  const L = ["<b>🔎 Yo'qolgan tovarlar — natija</b>", `📅 ${(r.months ?? []).map(monthLabel).join(", ")}`, "<i>🏭 Ombor qoldig'i (yo'qolgan/nuqsonli) — joriy holat</i>", ""];
  // Xulosa
  L.push("<b>📋 Xulosa:</b>");
  L.push(`${missQty ? "🔴" : "✅"} Uzum omborida yo'qolgan: <b>${missQty ? `${missQty} dona` : "yo'q"}</b>`);
  L.push(`${fbsQty ? "🔴" : "✅"} FBS'da yo'qolgan (topshirildi, qabul qilinmadi): <b>${fbsQty ? `${fbsQty} ta buyurtma` : "yo'q"}</b>`);
  L.push(`${fboQty ? "🟡" : "✅"} FBO qabulida farq: <b>${fboQty ? `${fboQty} dona` : "yo'q"}</b>`);
  L.push(`${defQty ? "🟠" : "✅"} Omborda nuqsonli: <b>${defQty ? `${defQty} dona` : "yo'q"}</b>`);
  L.push(`${r.returns.length ? (paidRet ? "🔴" : "🟡") : "✅"} Olib ketilmagan qaytarishlar: <b>${r.returns.length ? `${r.returns.length} ta${paidRet ? ` (${paidRet} tasida pullik saqlash)` : ""}` : "yo'q"}</b>`);

  if (r.missing.length) {
    L.push("", "🏭 <b>Uzum omborida yo'qolgan</b> (Uzum o'zi belgilagan — kompensatsiya qilinishi kerak):");
    for (const x of r.missing.slice(0, 10)) L.push(`   🔴 <b>${escapeHtml(cut(x.sku, 40))}</b> · 🛍 <b>${escapeHtml(x.shop)}</b>`, `      📦 ${x.qty} dona · 💰 ${money(x.price)} × ${x.qty} = <b>${money(x.price * x.qty)}</b>`);
  }
  if (r.fbs.length) {
    L.push("", "🚚 <b>FBS: topshirilgan, lekin Uzum qabul qilmagan buyurtmalar</b>:");
    for (const x of r.fbs.slice(0, 8)) L.push(`   🔴 🧾 № ${escapeHtml(x.invoice)} · ${escapeHtml(x.date)}: ${x.orders} → ${x.accepted} · <b>−${x.orders - x.accepted}</b>${x.sum > 0 ? ` (${money(x.sum)})` : ""}`);
  }
  if (r.fbo.length) {
    L.push("", `📦 <b>FBO qabulida farq</b>: ${fboQty} dona · ≈ ${money(fboSum)}`, "<i>⚠️ Kam olib borilgan bo'lishi ham mumkin — batafsilda tekshiring.</i>");
    const byInv = new Map<string, FboLoss[]>();
    for (const x of r.fbo) byInv.set(x.invoice, [...(byInv.get(x.invoice) ?? []), x]);
    for (const [inv, items] of [...byInv.entries()].slice(0, 6)) {
      L.push(`📄 <b>№ ${inv}</b> · 🛍 <b>${escapeHtml(items[0].shop)}</b>${multi ? ` · 👤 ${escapeHtml(items[0].acc)}` : ""} · ${escapeHtml(items[0].date)}`);
      for (const x of items.slice(0, 4)) {
        const miss = x.sent - x.got;
        L.push(`   ${isLost(x.problems) ? "🟡" : "🟠"} <b>${escapeHtml(cut(x.sku, 36))}</b> · ${miss} dona · ${money(x.price)} × ${miss} = <b>${money(x.price * miss)}</b>`);
      }
    }
  }
  if (r.defected.length) {
    L.push("", "💔 <b>Omborda nuqsonli</b> (sotuvga chiqmaydi — qaytarib oling yoki Uzum aybi bo'lsa murojaat qiling):");
    for (const x of r.defected.slice(0, 8)) L.push(`   🟠 <b>${escapeHtml(cut(x.sku, 40))}</b> · 🛍 <b>${escapeHtml(x.shop)}</b> · ${x.qty} dona · ${money(x.price * x.qty)}`);
  }
  if (r.returns.length) {
    L.push("", "↩️ <b>Olib ketilmagan qaytarishlar</b> (Uzum omborida turibdi):");
    for (const x of r.returns.slice(0, 8)) {
      const st = x.days === null ? "" : x.days > 0 ? ` · 🆓 yana ${x.days} kun bepul` : " · 💸 pullik saqlash boshlangan";
      L.push(`   ${x.days !== null && x.days <= 0 ? "🔴" : "🟡"} № ${escapeHtml(x.id)} · ${escapeHtml(x.type)} · 🛍 <b>${escapeHtml(x.shop)}</b>${st}${x.slot ? " · 🕒 vaqt band" : " · ⏳ vaqt tanlanmagan"}`);
    }
  }
  const c = r.checked;
  const back = r.fbsBack ?? [];
  if (back.length) {
    const bq = back.reduce((t, x) => t + x.qty, 0), bs = back.reduce((t, x) => t + x.qty * x.price, 0);
    L.push("", `🔁 <b>FBS: xaridor qaytargan, sizga kelmagan</b> (${FBS_BACK_DAYS}+ kun): ${bq} dona · ≈ ${money(bs)}`);
    for (const x of back.slice(0, 8)) L.push(`• ${escapeHtml(cut(x.sku, 40))} — ${x.qty} dona · ${x.days} kun · ${escapeHtml(x.shop)}`);
  }
  if (r.packShort?.length) {
    L.push("", `📭 <b>Qaytarish nakladnoyida yig'ilmagan</b> (Uzum topa olmagan): ${r.packShort.reduce((t, x) => t + x.need - x.packed, 0)} dona`);
    for (const x of r.packShort.slice(0, 6)) L.push(`• № ${x.id} · ${escapeHtml(cut(x.sku, 36))} — ${x.need} kerak, ${x.packed} yig'ildi`);
  }
  if (r.stuck?.length) {
    L.push("", `⏳ <b>Yo'lda qotib qolgan FBS buyurtmalar</b>: ${r.stuck.length} ta`);
    for (const x of r.stuck.slice(0, 6)) L.push(`• ${escapeHtml(x.order)} — ${x.status}, ${x.days} kun · ${escapeHtml(x.shop)}`);
  }
  if (r.unpaid?.length) {
    L.push("", `💸 <b>Sotilgan, pul tushmagan</b>: ${r.unpaid.length} ta · ≈ ${money(r.unpaid.reduce((t, x) => t + x.sum, 0))}`);
    for (const x of r.unpaid.slice(0, 5)) L.push(`• № ${x.order} · ${escapeHtml(cut(x.sku, 30))} — ${escapeHtml(x.why)}`);
  }
  if (r.charges?.length) L.push("", `🧾 <b>E'tiroz qilsa bo'ladigan ushlanmalar</b>: ${r.charges.length} ta · ${money(r.charges.reduce((t, x) => t + x.amount, 0))}`);
  L.push("", `<i>🔍 Tekshirildi: ${c.shops} do'kon · ${c.skus} SKU · ${c.invoices} FBO ta'minlash · ${c.fbsInvoices} FBS ta'minlash · ${c.returns} qaytarish</i>`);
  if (r.errs.length) L.push("⚠️ " + r.errs.slice(0, 3).map(escapeHtml).join("\n⚠️ "));
  const ago = Math.round((Date.now() - r.t) / 60000);
  L.push(`<i>🕒 ${ago ? `${ago} daqiqa oldin` : "hozirgina"}</i>`);
  return {
    text: L.join("\n").slice(0, 4000),
    reply_markup: {
      inline_keyboard: [
        ...[...new Map(r.fbo.map((x) => [x.invId, x])).values()].slice(0, 6).map((x) => [
          { text: `📄 FBO № ${x.invoice} — batafsil`, callback_data: `u:lsd:${x.accId}:${x.shopId}:${x.invId}:v` },
        ]),
        ...(r.returns.length ? [[{ text: "↩️ Qaytarishlarga vaqt tanlash", callback_data: "u:fbo" }]] : []),
        [{ text: "📅 Oylarni o'zgartirish", callback_data: "u:lost" }, { text: "🔄 Qayta qidirish", callback_data: "u:lostf" }],
        [{ text: "⬅️ Orqaga", callback_data: "u:home" }],
      ],
    },
  };
}

/* ---------- 📅 Oy tanlash ekrani ---------- */

export async function getSelMonths(env: Env, chatId: number): Promise<string[]> {
  const all = lastMonths(6);
  const raw = await env.STATE.get(`lostsel:${chatId}`);
  const sel: string[] = raw ? JSON.parse(raw) : all.slice(0, 3); // standart: oxirgi 3 oy
  return sel.filter((x) => all.includes(x));
}

export async function toggleMonth(env: Env, chatId: number, ym: string): Promise<void> {
  const all = lastMonths(6);
  let sel = await getSelMonths(env, chatId);
  if (ym === "all") sel = sel.length === all.length ? [] : [...all];
  else sel = sel.includes(ym) ? sel.filter((x) => x !== ym) : [...sel, ym];
  await env.STATE.put(`lostsel:${chatId}`, JSON.stringify(sel), { expirationTtl: 90 * 86400 });
}

export async function monthPicker(env: Env, chatId: number): Promise<LScreen> {
  const all = lastMonths(6);
  const sel = await getSelMonths(env, chatId);
  const btns: Btn[] = all.map((ym) => ({
    text: `${sel.includes(ym) ? "✓ " : ""}${monthLabel(ym)}`,
    callback_data: `u:lm:${ym}`,
    ...(sel.includes(ym) ? { style: "primary" } : {}),
  }));
  const rows: Btn[][] = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([{ text: sel.length === all.length ? "♻️ Hammasini olib tashlash" : "✅ Hammasini tanlash (6 oy)", callback_data: "u:lm:all" }]);
  if (sel.length) rows.push([{ text: `🔎 Qidirish (${sel.length} oy)`, callback_data: "u:lostf", style: "success" }]);
  rows.push([{ text: "⬅️ Orqaga", callback_data: "u:home" }]);
  return {
    text:
      "<b>🔎 Yo'qolgan tovarlarni topish</b>\n\n📅 Qaysi oylarni tekshiramiz? Oylarni bosib tanlang — tanlanganlari <b>ko'k</b> bo'ladi.\n\n" +
      (sel.length ? `Tanlandi: <b>${[...sel].sort().map(monthLabel).join(", ")}</b>` : "<i>Hech bir oy tanlanmagan.</i>") +
      "\n\n<i>💡 Oxirgi 6 oy ko'rsatiladi — eski nakladnoylar bo'yicha Uzum odatda da'voni qabul qilmaydi.</i>",
    reply_markup: { inline_keyboard: rows },
  };
}

/** Kesh bor bo'lsa — darhol; bo'lmasa null (qidiruv kerak) */
export async function lostScreen(env: Env, months: string[]): Promise<LScreen | null> {
  const r = await cachedLost(env, months);
  return r ? renderLost(r) : null;
}

/**
 * Fon rejimida qidiruv: xabarni jonli yangilab turadi (🔍↔🔎 qimirlaydi, bosqichlar ✅/⏳),
 * oxirida natijani shu xabarning o'zida chiqaradi.
 */
export async function runLostSearch(env: Env, chatId: number, messageId: number, months: string[]): Promise<void> {
  const lockKey = `lost:job`;
  if (await env.STATE.get(lockKey)) return; // allaqachon qidirilmoqda
  await env.STATE.put(lockKey, "1", { expirationTtl: 600 });
  let step = 0, note = "", frame = 0, done = false;
  const started = Date.now();
  const draw = async () => {
    const icon = frame++ % 2 ? "🔎" : "🔍";
    const dots = ".".repeat((frame % 3) + 1);
    const sec = Math.round((Date.now() - started) / 1000);
    const L = [`<b>${icon} Yo'qolgan tovarlar qidirilmoqda${dots}</b>`, `📅 ${months.map(monthLabel).join(", ")}`, "", "⏱ Qidiruv <b>2–5 daqiqa</b> davom etishi mumkin — hisobotlar solishtirilmoqda.", ""];
    STEPS.forEach((s, i) => L.push(`${i < step ? "✅" : i === step ? icon : "⏳"} ${s}${i === step && note ? ` — <i>${escapeHtml(cut(note, 30))}</i>` : ""}`));
    L.push("", `<i>⏳ ${sec} soniya</i>`);
    await tg(env, "editMessageText", { chat_id: chatId, message_id: messageId, text: L.join("\n"), parse_mode: "HTML" }).catch(() => {});
  };
  await draw();
  const timer = setInterval(() => {
    if (!done) draw();
  }, 2500);
  try {
    const rep = await scan(env, months, (s, n) => {
      step = s;
      note = n;
    });
    await env.STATE.put(keyOf(months), JSON.stringify(rep), { expirationTtl: 86400 });
    done = true;
    clearInterval(timer);
    const sc = renderLost(rep);
    await tg(env, "editMessageText", { chat_id: chatId, message_id: messageId, text: sc.text, parse_mode: "HTML", reply_markup: sc.reply_markup }).catch(async () => {
      await tg(env, "sendMessage", { chat_id: chatId, text: sc.text, parse_mode: "HTML", reply_markup: sc.reply_markup }).catch(() => {});
    });
  } catch (e) {
    done = true;
    clearInterval(timer);
    await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: `⚠️ Qidiruvda xato: ${escapeHtml((e as Error).message.slice(0, 200))}`,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "🔄 Qayta urinish", callback_data: "u:lostf" }, { text: "⬅️ Orqaga", callback_data: "u:home" }]] },
    }).catch(() => {});
  } finally {
    await env.STATE.delete(lockKey);
  }
}

/* ---------- 📱 Mini App: fon rejimida qidiruv (holati KV'da) ---------- */

export interface LostProg { months: string[]; step: number; note: string; t0: number; err?: string }
export async function lostProgress(env: Env, store: KVNamespace = env.STATE): Promise<LostProg | null> {
  const raw = await store.get("lost:prog");
  return raw ? (JSON.parse(raw) as LostProg) : null;
}
/** Qidiruvni fonda boshlaydi. store — natija saqlanadigan joy (mijozda alohida), scope — qaysi do'konlar */
export async function startLostScan(env: Env, months: string[], store: KVNamespace = env.STATE, scope?: LostScope): Promise<boolean> {
  if (await store.get("lost:job")) return false;
  await store.put("lost:job", "1", { expirationTtl: 600 });
  const prog: LostProg = { months, step: 0, note: "", t0: Date.now() };
  await store.put("lost:prog", JSON.stringify(prog), { expirationTtl: 900 });
  (async () => {
    let last = 0;
    try {
      const rep = await scan(env, months, (st, n) => {
        prog.step = st;
        prog.note = n;
        if (Date.now() - last > 1500) {
          last = Date.now();
          store.put("lost:prog", JSON.stringify(prog), { expirationTtl: 900 }).catch(() => {});
        }
      }, scope);
      await store.put(keyOf(months), JSON.stringify(rep), { expirationTtl: 86400 * 3 });
      await store.delete("lost:prog");
    } catch (e) {
      prog.err = (e as Error).message.slice(0, 200);
      await store.put("lost:prog", JSON.stringify(prog), { expirationTtl: 900 }).catch(() => {});
    } finally {
      await store.delete("lost:job");
    }
  })();
  return true;
}
/** Oxirgi natija (yoshidan qat'i nazar) */
export async function lastLost(env: Env, months: string[], store: KVNamespace = env.STATE): Promise<Report | null> {
  const raw = await store.get(keyOf(months));
  return raw ? (JSON.parse(raw) as Report) : null;
}
export const LOST_STEPS = STEPS;

/* ---------- Muammo turlari ---------- */

const PROBLEM_UZ: Record<string, string> = {
  "Недостача": "kam qabul qilingan (yetishmovchilik)",
  "Брак": "nuqsonli (brak)",
  "Пересорт": "boshqa tovar kelgan (peresort)",
  "Излишек": "ortiqcha",
  "Нет маркировки": "markirovka yo'q",
  "Нет штрихкода": "shtrix-kod yo'q",
  "Не соответствует": "tavsifga mos emas",
  "Mahsulot yetishmasligi": "kam qabul qilingan (yetishmovchilik)",
  "Ortiqcha mahsulot": "ortiqcha",
};
const isLost = (p: string[]) => !p.length || p.some((x) => /Недостач|shortage|missing|yetishma|kamomad/i.test(x));
const problemUz = (p: string[]) => (p.length ? p.map((x) => PROBLEM_UZ[x] ?? x).join(", ") : "yetishmovchilik");
export type LostMode = "v" | "uz" | "ru";

/** Nakladnoy tafsiloti + Uzum supportiga murojaat matni (uz / ru) */
async function detailCore(env: Env, accId: string, shopId: number, invId: number) {
  const inv = await uzumGet<any>(env, accId, `/seller/shop/${shopId}/invoice/${invId}`);
  const prods = await uzumGet<any[]>(env, accId, `/seller/shop/${shopId}/invoice/getInvoiceProducts?${qs({ invoiceId: invId })}`);
  const shops = await uzumShops(env, accId);
  const shop = shops.find((x) => x.id === shopId)?.name ?? String(shopId);
  const numRaw = String(inv.invoiceNumber ?? invId);
  const num = numRaw.length === 13 ? numRaw.slice(0, 12) : numRaw;
  const sentAt = inv.timeSlotReservation?.timeFrom ? day(Number(inv.timeSlotReservation.timeFrom)) : String(inv.dateCreated ?? "");
  const accAt = inv.dateAccepted ? day(Number(inv.dateAccepted)) : "—";
  const stock = String(inv.stock?.title ?? "Fulfilment markazi");

  const rows: { title: string; sku: string; skuId: number; sent: number; got: number; price: number; problems: string[] }[] = [];
  for (const p of Array.isArray(prods) ? prods : []) {
    const skus: any[] = p.skuForInvoiceDtoList?.length ? p.skuForInvoiceDtoList : [p];
    for (const k of skus) {
      const q = Number(k.quantityToStock ?? 0), a = Number(k.quantityAccepted ?? 0);
      if (a >= q) continue;
      rows.push({
        title: String(p.productTitle ?? ""),
        sku: String(k.skuTitle ?? p.skuTitle ?? "").trim(),
        skuId: Number(k.id ?? 0),
        sent: q,
        got: a,
        price: Number(k.purchasePrice ?? p.purchasePrice ?? 0),
        problems: (k.issue?.problemTypes ?? []).map(String),
      });
    }
  }
  const lost = rows.filter((x) => isLost(x.problems));
  const rejected = rows.filter((x) => !isLost(x.problems));
  const lostQty = lost.reduce((s, x) => s + x.sent - x.got, 0);
  const lostSum = lost.reduce((s, x) => s + (x.sent - x.got) * x.price, 0);

  const appeal = (lang: "uz" | "ru") => {
  const T: string[] = [];
  if (lang === "uz") {
    T.push("Assalomu alaykum!", "", `Do'kon: ${shop} (ID ${shopId})`, `FBO ta'minlash № ${num}`, `Ta'minlash sloti: ${sentAt}, qabul qilingan: ${accAt} (${stock})`, "");
    if (lost.length) {
      T.push("Qabul qilishda quyidagi tovarlar «yetishmovchilik» deb belgilangan:");
      lost.forEach((x, i) => T.push(`${i + 1}) ${x.sku} (SKU ID ${x.skuId}) — ${x.title}: yuborilgan ${x.sent} dona, qabul qilingan ${x.got} dona, yetishmaydi ${x.sent - x.got} dona. Narxi: ${money(x.price)} × ${x.sent - x.got} = ${money(x.price * (x.sent - x.got))}.`));
      T.push("", "Biz barcha tovarlarni yuborish dalolatnomasidagi miqdorda to'liq topshirganmiz.", "Iltimos:", "1) Omborda qayta qidirib, topilgan tovarlarni qoldiqqa qo'shing;", `2) Topilmasa, yetishmagan ${lostQty} dona uchun tannarx bo'yicha ${money(lostSum)} kompensatsiya to'lab bering.`);
    }
    if (rejected.length) {
      T.push("", "Quyidagi tovarlar qabul qilinmagan:");
      rejected.forEach((x, i) => T.push(`${i + 1}) ${x.sku} (SKU ID ${x.skuId}) — ${x.sent - x.got} dona, sabab: ${problemUz(x.problems)}.`));
      T.push("Iltimos, sababini fotosuratlar bilan tasdiqlang va tovarlarni qaytarish (qaytarish talabnomasi) uchun tayyorlang.");
    }
    T.push("", "Farq dalolatnomasi va yuborish dalolatnomasini ilova qilaman. Rahmat!");
  } else {
    T.push("Здравствуйте!", "", `Магазин: ${shop} (ID ${shopId})`, `Поставка FBO № ${num}`, `Слот поставки: ${sentAt}, принята: ${accAt} (${stock})`, "");
    if (lost.length) {
      T.push("При приёмке по следующим товарам зафиксирована недостача:");
      lost.forEach((x, i) => T.push(`${i + 1}) ${x.sku} (SKU ID ${x.skuId}) — ${x.title}: отправлено ${x.sent} шт., принято ${x.got} шт., недостача ${x.sent - x.got} шт. Себестоимость: ${money(x.price).replace("so'm", "сум")} × ${x.sent - x.got} = ${money(x.price * (x.sent - x.got)).replace("so'm", "сум")}.`));
      T.push("", "Все товары были переданы в полном объёме согласно акту отправки.", "Прошу:", "1) Провести повторный поиск на складе и оприходовать найденные товары;", `2) В случае ненахождения — выплатить компенсацию за ${lostQty} шт. по себестоимости: ${money(lostSum).replace("so'm", "сум")}.`);
    }
    if (rejected.length) {
      T.push("", "Следующие товары не приняты:");
      rejected.forEach((x, i) => T.push(`${i + 1}) ${x.sku} (SKU ID ${x.skuId}) — ${x.sent - x.got} шт., причина: ${x.problems.join(", ") || "не указана"}.`));
      T.push("Прошу подтвердить причину фотографиями и подготовить товары к возврату.");
    }
    T.push("", "Акт расхождений и акт отправки прилагаю. Спасибо!");
  }
  return T.join("\n");
  };
  return { num, shop, stock, sentAt, accAt, rows, lost, rejected, lostQty, lostSum, appeal };
}

/** Mini App uchun: nakladnoy tafsiloti va ikki tildagi murojaat matni */
export async function lostDetailData(env: Env, accId: string, shopId: number, invId: number) {
  const d = await detailCore(env, accId, shopId, invId);
  const row = (x: (typeof d.rows)[number]) => ({ ...x, miss: x.sent - x.got, why: problemUz(x.problems) });
  return { num: d.num, shop: d.shop, stock: d.stock, sentAt: d.sentAt, accAt: d.accAt, lost: d.lost.map(row), rejected: d.rejected.map(row), lostQty: d.lostQty, lostSum: d.lostSum, uz: d.appeal("uz"), ru: d.appeal("ru") };
}

/** Nakladnoy tafsiloti + Uzum supportiga murojaat matni (uz / ru) */
export async function lostDetail(env: Env, accId: string, shopId: number, invId: number, mode: LostMode): Promise<LScreen> {
  const lang: "uz" | "ru" = mode === "ru" ? "ru" : "uz";
  const { num, shop, stock, sentAt, accAt, rows, lost, rejected, lostQty, lostSum, appeal } = await detailCore(env, accId, shopId, invId);
  const L = [`<b>📄 FBO ta'minlash № ${num}</b>`, `🛍 <b>${escapeHtml(shop)}</b> · 🏭 ${escapeHtml(stock)}`, `🕒 Slot: ${sentAt} · ✅ Qabul qilingan: ${accAt}`, ""];
  if (lost.length) {
    L.push(`🟡 <b>Kam qabul qilingan</b> (yetishmovchilik): <b>${lostQty} dona · ${money(lostSum)}</b>`);
    for (const x of lost) {
      const miss = x.sent - x.got;
      L.push(
        "",
        `   🏷 <b>${escapeHtml(x.sku)}</b> (SKU ID ${x.skuId})`,
        `   📝 ${escapeHtml(cut(x.title, 70))}`,
        `   📦 Soni: <b>${miss} dona</b> kam (yuborildi ${x.sent}, qabul qilindi ${x.got})`,
        `   💰 Narxi: ${money(x.price)} × ${miss} dona = <b>${money(x.price * miss)}</b>`,
      );
    }
    L.push("");
  }
  if (rejected.length) {
    L.push("🟠 <b>Nuqson va h.k. sababli qabul qilinmagan</b> (tovar omborda, qoldiqqa qo'shilmagan):");
    for (const x of rejected) {
      const miss = x.sent - x.got;
      L.push(
        "",
        `   🏷 <b>${escapeHtml(x.sku)}</b> (SKU ID ${x.skuId}) · ${escapeHtml(problemUz(x.problems))}`,
        `   📝 ${escapeHtml(cut(x.title, 70))}`,
        `   📦 Soni: <b>${miss} dona</b> · 💰 ${money(x.price)} × ${miss} = <b>${money(x.price * miss)}</b>`,
      );
    }
    L.push("");
  }
  if (!rows.length) L.push("✅ Bu nakladnoyda farq yo'q.");

  const T = [appeal(lang)];
  if (rows.length && mode === "v") {
    L.push(
      "❓ <b>Avval tekshiring:</b> shu tovarlarni haqiqatan to'liq olib borganmisiz? Yuborish dalolatnomasi va qadoqlash paytidagi hisob bilan solishtiring.",
      "",
      "• Kam olib borgan bo'lsangiz — murojaat qilmang, farq sizniki.",
      "• To'liq topshirgan bo'lsangiz — pastdagi tugmani bosing, Uzum supportiga murojaat matni chiqadi.",
    );
  }
  if (rows.length && mode !== "v") {
    L.push(`<b>✉️ Uzum supportiga murojaat (${lang === "uz" ? "o'zbekcha" : "ruscha"})</b> — matn ustiga bosing, nusxa olinadi:`);
    L.push(`<pre>${escapeHtml(T.join("\n"))}</pre>`);
    L.push("<i>📎 Kabinetdagi shu nakladnoydan «Farq dalolatnomasi» va «Yuborish dalolatnomasi»ni yuklab, murojaatga ilova qiling. Murojaat: Uzum Seller → Yordam xizmati (chat).</i>");
  }
  return {
    text: L.join("\n").slice(0, 4090),
    reply_markup: {
      inline_keyboard:
        rows.length && mode === "v"
          ? [
              [{ text: "✅ To'liq topshirganman — murojaat matni", callback_data: `u:lsd:${accId}:${shopId}:${invId}:uz`, style: "success" }],
              [{ text: "⬅️ Orqaga", callback_data: "u:lostr" }],
            ]
          : [
              [
                { text: lang === "uz" ? "• 🇺🇿 O'zbekcha •" : "🇺🇿 O'zbekcha", callback_data: `u:lsd:${accId}:${shopId}:${invId}:uz` },
                { text: lang === "ru" ? "• 🇷🇺 Ruscha •" : "🇷🇺 Ruscha", callback_data: `u:lsd:${accId}:${shopId}:${invId}:ru` },
              ],
              [{ text: "⬅️ Orqaga", callback_data: `u:lsd:${accId}:${shopId}:${invId}:v` }],
            ],
    },
  };
}


/* ---------- ⏰ Haftalik avtomatik tekshiruv ---------- */

/** Topilmalarning kalitlari (ilovadagi «Kerak emas» kalitlari bilan bir xil) — yangi topilmani aniqlash uchun */
function findingKeys(r: Report): Map<string, number> {
  const m = new Map<string, number>();
  const lostRe = /Недостач|shortage|missing|yetishma|kamomad/i;
  for (const x of r.missing) m.set(`miss:${x.shop}:${x.barcode ?? x.sku}`, x.qty * x.price);
  for (const x of r.fbo) if (!x.problems.length || x.problems.some((p) => lostRe.test(p))) m.set(`fbo:${x.shopId}:${x.invId}:${x.skuId ?? x.sku}`, (x.sent - x.got) * x.price);
  for (const x of r.fbs) m.set(`fbs:${x.invoice}`, Math.max(0, x.sum));
  for (const x of r.fbsBack ?? []) m.set(`fbr:${x.shopId}:${x.sku}`, x.qty * x.price);
  for (const x of r.packShort ?? []) m.set(`pck:${x.shopId}:${x.id}:${x.sku}`, (x.need - x.packed) * x.price);
  for (const x of r.stuck ?? []) m.set(`stk:${x.shopId}:${x.order}`, x.sum);
  for (const x of r.unpaid ?? []) m.set(`unp:${x.shopId}:${x.order}:${x.sku}`, x.sum);
  return m;
}

/** Bitta egasi uchun: qidiradi, natijani saqlaydi, yangi topilma bo'lsa Telegram'ga xabar beradi */
async function autoOne(env: Env, chat: number, store: KVNamespace, scope?: LostScope) {
  if (await store.get("lost:job")) return;
  await store.put("lost:job", "1", { expirationTtl: 1800 });
  try {
    const months = lastMonths(3);
    const rep = await scan(env, months, () => {}, scope);
    await store.put(keyOf(months), JSON.stringify(rep), { expirationTtl: 86400 * 8 });
    const hidden = new Set<string>(JSON.parse((await store.get("lost:hidden")) ?? "[]"));
    for (const c of JSON.parse((await store.get("lost:claims")) ?? "[]") as any[]) for (const i of c.items ?? []) if (i.key) hidden.add(String(i.key)); // arizasi yuborilganlar
    const keys = findingKeys(rep);
    const seen = new Set<string>(JSON.parse((await store.get("lost:autoSeen")) ?? "[]"));
    const fresh = [...keys.entries()].filter(([k]) => !hidden.has(k) && !seen.has(k));
    await store.put("lost:autoSeen", JSON.stringify([...new Set([...seen, ...keys.keys()])].slice(-3000)));
    if (!fresh.length) return;
    const sum = fresh.reduce((t, [, v]) => t + v, 0);
    const url = await env.STATE.get("app:url");
    await sendText(
      env,
      chat,
      `🔎 <b>Haftalik tekshiruv: yo'qolgan tovarlar</b>\n\nYangi topildi: <b>${fresh.length} ta yozuv</b>${sum > 0 ? ` · ≈ <b>${money(sum)}</b>` : ""}.\nIlovada «Yo'qolgan tovarlar» bo'limida ko'rib, Uzum'dan kompensatsiya so'rang.`,
      url ? { reply_markup: { inline_keyboard: [[{ text: "📱 Ko'rish", web_app: { url } }]] } } : {},
    ).catch(() => {});
  } finally {
    await store.delete("lost:job");
  }
}

/** Dushanba 10:00 (Toshkent) — haftada bir marta, egasi va faol mijozlar uchun navbat bilan (fonda) */
export async function weeklyLost(env: Env): Promise<void> {
  const t = new Date(Date.now() + 5 * 3600e3);
  if (t.getUTCDay() !== 1 || t.getUTCHours() < 10) return;
  const wk = t.toISOString().slice(0, 10);
  if ((await env.STATE.get("lost:weekly")) === wk) return;
  await env.STATE.put("lost:weekly", wk, { expirationTtl: 14 * 86400 });
  (async () => {
    const owner = await getOwner(env);
    if (owner) await autoOne(env, owner, env.STATE).catch((e) => console.log("lost weekly owner:", (e as Error).message));
    const svc = await svcAccId(env);
    if (!svc) return;
    for (const c of await CL.listClientsAll(env)) {
      if (!CL.subActive(c) || !c.shops.length || c.uid === owner) continue;
      const store = CL.prefixedKV(env.STATE, `t:${c.uid}:`);
      await autoOne(env, c.uid, store, [{ acc: { id: svc, label: c.name }, shops: c.shops.map((x) => ({ id: x.id, name: x.name })) }]).catch((e) => console.log("lost weekly", c.uid, (e as Error).message));
    }
  })();
}
