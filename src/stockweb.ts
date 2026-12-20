import type { Env } from "./types";
import { UZ_SKIPPED, catalog, forgetLast, loadConf, loadItems, loadLog, normalizeItems, saveConf, saveItems, score, stockSync, type Listing, type Master } from "./fbsstock";
import { dropMerko, getMerko, merkoProducts, merkoWarehouses, saveMerko, type MerkoProduct } from "./merko";
import { buildIndex, prep, topMatches } from "./match";

/** Mini App «🏬 FBS ombor» API (faqat egasi uchun) */

const MPN: Record<string, string> = { uz: "Uzum", oz: "Ozon", wb: "WB" };
/** Mahsulot nomi: uzun bo'lsa ham variant (· 13 Pro, · АЛЫЙ) saqlanadi */
const itemName = (t: string) => {
  if (t.length <= 80) return t;
  const i = t.lastIndexOf(" · ");
  if (i < 0) return t.slice(0, 79) + "…";
  const v = t.slice(i);
  return t.slice(0, Math.max(20, 79 - v.length)).trimEnd() + "…" + v;
};
const lview = (l: Listing | undefined, k: string) =>
  l ? { k, mp: l.mp, shop: l.shop, code: l.code, title: l.title, qty: l.qty, img: l.img } : { k, mp: k.slice(0, 2), shop: "marketda topilmadi", code: k.split(":").pop() ?? k, title: "(topilmadi)", qty: null, gone: true };

export async function stockApi(env: Env, sub: string, q: URLSearchParams, body: any): Promise<Record<string, unknown>> {
  const items = await loadItems(env);
  const find = (id: string) => {
    const m = items.find((x) => x.id === id);
    if (!m) throw new Error("Mahsulot topilmadi");
    return m;
  };
  /** Bog'lashdan keyin saqlash: takrorlar birlashtiriladi, sinxron qilinadigan id'lar yangilanadi */
  const saveNorm = async (ids: string[] = []) => {
    const nz = normalizeItems(items);
    items.splice(0, items.length, ...nz.items);
    await saveItems(env, items);
    return [...new Set(ids.map((id) => nz.into.get(id) ?? id))];
  };
  if (sub === "" || sub === "/") {
    {
      const nz = normalizeItems(items);
      if (nz.changed) { items.splice(0, items.length, ...nz.items); await saveItems(env, items); }
    }
    const { list, errs } = await catalog(env, q.get("force") === "1");
    const byK = new Map(list.map((l) => [l.k, l]));
    const linked = new Set(items.flatMap((m) => m.links));
    const conf = await loadConf(env);
    const mk = await getMerko(env);
    return {
      ok: true,
      conf: { on: conf.on, autoSale: !!conf.autoSale, lastRun: conf.lastRun ?? null, lastErr: conf.lastErr ?? [] },
      merko: mk ? { tenant: mk.tenant, wh: mk.wh ?? null, whName: mk.whName ?? null, linked: items.filter((m) => m.merko).length } : null,
      errs,
      // Kartochkalari marketda topilmagan (bloklangan/arxivlangan) tovarlar ko'rsatilmaydi — katalog to'liq o'qilgan bo'lsa
      items: items
        .filter((m) => errs.length || !m.links.length || m.links.some((k) => byK.has(k)))
        .map((m) => ({ ...m, links: m.links.map((k) => lview(byK.get(k), k)) })),
      skipped: UZ_SKIPPED.slice(0, 300),
      free: { uz: list.filter((l) => l.mp === "uz" && !linked.has(l.k)).length, oz: list.filter((l) => l.mp === "oz" && !linked.has(l.k)).length, wb: list.filter((l) => l.mp === "wb" && !linked.has(l.k)).length },
      total: { uz: list.filter((l) => l.mp === "uz").length, oz: list.filter((l) => l.mp === "oz").length, wb: list.filter((l) => l.mp === "wb").length },
      log: (await loadLog(env)).slice(0, 15),
    };
  }
  if (sub === "/cand") {
    const { list } = await catalog(env);
    const linked = new Set(items.flatMap((m) => m.links));
    const m = q.get("id") ? items.find((x) => x.id === q.get("id")) : null;
    const text = String(q.get("q") ?? "").trim().toLowerCase();
    const mp = String(q.get("mp") ?? "");
    let c = list.filter((l) => !linked.has(l.k) && (!mp || l.mp === mp));
    if (text) c = c.filter((l) => (l.title + " " + l.code + " " + l.shop).toLowerCase().includes(text));
    const name = m ? m.name + " " + m.links.map((k) => list.find((l) => l.k === k)?.code ?? "").join(" ") : String(q.get("name") ?? "");
    const scored = c.map((l) => ({ l, s: name ? score(name, l) : 0 })).sort((a, b) => b.s - a.s || (b.l.qty ?? 0) - (a.l.qty ?? 0));
    const out: any[] = scored.slice(0, 60).map((x) => ({ ...lview(x.l, x.l.k), s: Math.round(x.s * 100) }));
    // Boshqa tovarga ulangan kartochkalar ham (masalan Ucare'dagisi) — tanlansa ikki tovar birlashtiriladi
    const owner = new Map<string, Master>();
    for (const it of items) if (it !== m) for (const k of it.links) owner.set(k, it);
    let lk = list.filter((l) => owner.has(l.k) && (!mp || l.mp === mp));
    if (text) lk = lk.filter((l) => (l.title + " " + l.code + " " + l.shop + " " + owner.get(l.k)!.name).toLowerCase().includes(text));
    const lks = lk.map((l) => ({ l, s: name ? score(name, l) : 0 })).filter((x) => text || x.s >= 0.45).sort((a, b) => b.s - a.s).slice(0, 15);
    for (const x of lks) {
      const it = owner.get(x.l.k)!;
      out.push({ ...lview(x.l, x.l.k), s: Math.round(x.s * 100), item: it.id, itemName: it.name, itemMerko: it.merko?.name ?? null });
    }
    // Eng mos kartochkalar tepada: boshqa tovarga ulangan (masalan Ucare'dagi xuddi shu mahsulot) ham o'xshashligi bo'yicha
    // erkin kartochkalar orasida turadi. Tovarda allaqachon bor do'kondagi erkin kartochkalar pastroqqa tushadi.
    const ownShops = new Set((m?.links ?? []).map((k) => list.find((l) => l.k === k)).filter((l): l is Listing => !!l && l.mp === "uz").map((l) => l.shop));
    const rank = (x: any) => x.s - (!x.item && x.mp === "uz" && ownShops.has(x.shop) ? 25 : 0);
    out.sort((a, b) => rank(b) - rank(a));
    return { ok: true, list: out };
  }
  // 🧩 Moslashtirish ustasi: Merko mahsulotlari bo'yicha takliflar
  if (sub === "/msug") {
    const mk = await getMerko(env);
    if (!mk) throw new Error("Merko ulanmagan");
    const [prods, { list }] = await Promise.all([merkoProducts(mk), catalog(env)]);
    const byK = new Map(list.map((l) => [l.k, l]));
    const pool = prods.map((p) => ({ p: prep(p.name + " " + p.sku, [p.barcode, p.sku]), v: p }));
    const idx = buildIndex(pool);
    // Merko'da o'chirilgan/arxivlangan mahsulotga ulangan tovarlar ham qayta ulash uchun chiqadi
    const alive = new Set(prods.map((p) => p.id));
    const used = new Set(items.filter((m) => m.merko && alive.has(m.merko.pid)).map((m) => m.merko!.pid));
    const out = items.filter((m) => !m.merko || !alive.has(m.merko.pid)).map((m) => {
      const ls = m.links.map((k) => byK.get(k)).filter(Boolean) as Listing[];
      const a = prep([m.name, ...ls.map((l) => l.title + " " + l.code)].join(" "), ls.flatMap((l) => [l.code, l.ref?.barcode, l.ref?.offer]), ls.filter((l) => l.mp === "uz").map((l) => l.code).join(" "));
      const c = topMatches(a, pool, idx, 4).map((x) => ({ pid: x.v.id, name: x.v.name, sku: x.v.sku, barcode: x.v.barcode, s: Math.round(x.s * 100), used: used.has(x.v.id) }));
      return { id: m.id, name: m.name, img: m.img, links: ls.map((l) => lview(l, l.k)), c, gone: m.merko ? m.merko.name : null };
    });
    out.sort((x, y) => (y.c[0]?.s ?? 0) - (x.c[0]?.s ?? 0));
    return { ok: true, list: out, total: prods.length };
  }
  // 🧩 Ozon / WB kartochkalari bo'yicha takliflar (shu marketda kartochkasi yo'q mahsulotlar uchun)
  if (sub === "/lsug") {
    const mp = String(q.get("mp") ?? "");
    if (mp !== "oz" && mp !== "wb" && mp !== "uz") throw new Error("Market noto'g'ri");
    const { list } = await catalog(env);
    const byK = new Map(list.map((l) => [l.k, l]));
    const linked = new Set(items.flatMap((m) => m.links));
    const free = list.filter((l) => l.mp === mp && !linked.has(l.k));
    const pool = free.map((l) => ({ p: prep(l.title + " " + l.code, [l.code, l.ref?.barcode, l.ref?.offer]), v: l }));
    const idx = buildIndex(pool);
    // Uzum: bir tovar bir nechta do'konda bo'lishi mumkin (masalan Ucare va ONEURI) — shu do'konda kartochkasi yo'q tovarlarga taklif qilamiz
    const shopsOf = (m: { links: string[] }) => new Set(m.links.map((k) => byK.get(k)).filter((l): l is Listing => !!l && l.mp === "uz").map((l) => l.shop));
    const out = items
      .filter((m) => (mp === "uz" ? true : !m.links.some((k) => k.startsWith(mp + ":"))))
      .map((m) => {
        const ls = m.links.map((k) => byK.get(k)).filter(Boolean) as Listing[];
        const a = prep([m.name, m.merko?.name ?? "", ...ls.map((l) => l.title + " " + l.code)].join(" "), ls.flatMap((l) => [l.code, l.ref?.barcode, l.ref?.offer]), ls.filter((l) => l.mp === "uz").map((l) => l.code).join(" "));
        const has = mp === "uz" ? shopsOf(m) : new Set<string>();
        const c = topMatches(a, pool, idx, 8).filter((x) => !has.has(x.v.shop)).slice(0, 4).map((x) => ({ ...lview(x.v, x.v.k), s: Math.round(x.s * 100) }));
        return { id: m.id, name: m.name, img: m.img, merko: m.merko?.name ?? null, links: m.links.map((k) => lview(byK.get(k), k)), c };
      })
      .filter((x) => x.c.length);
    // To'g'ridan-to'g'ri Merko: Uzum'da yo'q (MarketHub'da hali tovari yo'q) Merko mahsulotlari ham ro'yxatga kiradi —
    // WB/Ozon kartochkasi tanlansa, shu Merko mahsuloti uchun yangi tovar yaratiladi (id «mk:<pid>»)
    const mk = await getMerko(env).catch(() => null);
    if (mk) {
      const prods = await merkoProducts(mk).catch(() => [] as MerkoProduct[]);
      const alive = new Set(prods.map((p) => p.id));
      const stale = (m: Master) => !!m.merko && prods.length > 0 && !alive.has(m.merko.pid);
      const used = new Set(items.filter((m) => m.merko && !stale(m)).map((m) => m.merko!.pid));
      // Merko'ga bog'lanmagan (yoki Merko'da o'chirilgan mahsulotga ulangan) tovarlarning kartochkalari ham taklif qilinadi —
      // tanlansa, Merko mahsuloti o'sha tovarga bog'lanadi (yangi tovar yaratilmaydi)
      const owner = new Map<string, Master>();
      for (const m of items) if (!m.merko || stale(m)) for (const k of m.links) if (k.startsWith(mp + ":")) owner.set(k, m);
      const pool2 = [...pool, ...[...owner.keys()].map((k) => byK.get(k)).filter((l): l is Listing => !!l).map((l) => ({ p: prep(l.title + " " + l.code, [l.code, l.ref?.barcode, l.ref?.offer]), v: l }))];
      const idx2 = buildIndex(pool2);
      for (const p of prods) {
        if (used.has(p.id)) continue;
        const a = prep(p.name + " " + (p.sku ?? ""), [p.barcode, p.sku]);
        const c = topMatches(a, pool2, idx2, 4).map((x) => {
          const it = owner.get(x.v.k);
          return { ...lview(x.v, x.v.k), s: Math.round(x.s * 100), ...(it ? { item: it.id, itemName: it.name, itemGone: it.merko ? it.merko.name : null } : {}) };
        });
        if (!c.length) continue;
        out.push({ id: "mk:" + p.id, name: p.name, img: undefined, merko: p.name, links: [], c, src: "merko" } as any);
      }
    }
    // Tartib: 1) Merko'ga ulangan tovarlar (asosiy), 2) hali tovari yo'q Merko mahsulotlari, 3) Merko'siz tovarlar;
    // har guruh ichida — eng ishonchli moslik birinchi
    const grp = (x: any) => (x.src === "merko" ? 1 : x.merko ? 0 : 2);
    out.sort((x, y) => grp(x) - grp(y) || (y.c[0]?.s ?? 0) - (x.c[0]?.s ?? 0));
    return { ok: true, list: out, free: free.length };
  }
  if (sub === "/mwh") {
    const mk = await getMerko(env);
    if (!mk) throw new Error("Merko ulanmagan");
    return { ok: true, list: (await merkoWarehouses(mk)).filter((w) => w.active) };
  }
  if (sub === "/mprod") {
    const mk = await getMerko(env);
    if (!mk) throw new Error("Merko ulanmagan");
    const list = await merkoProducts(mk, String(q.get("q") ?? "").trim().slice(0, 60), 400);
    return { ok: true, list: list.slice(0, 60) };
  }
  if (sub !== "/act") throw new Error("Noma'lum so'rov");
  const act = String(body.act ?? "");
  const conf = await loadConf(env);
  const sync = async (ids: string[]) => {
    if (!conf.on) return "";
    const r = await stockSync(env, { only: ids, force: true, manual: true });
    return r.errors.length ? " · ⚠️ " + r.errors[0] : " · marketlarga yozildi";
  };
  switch (act) {
    case "toggle": {
      conf.on = !conf.on;
      await saveConf(env, conf);
      if (conf.on) {
        const r = await stockSync(env, { force: true, manual: true });
        return { ok: true, msg: "✅ Sinxronlash yoqildi" + (r.errors.length ? " · ⚠️ " + r.errors[0] : "") };
      }
      return { ok: true, msg: "⏸ Sinxronlash to'xtatildi" };
    }
    case "sync": {
      const r = await stockSync(env, { force: true, manual: true });
      return { ok: true, msg: r.errors.length ? "⚠️ " + r.errors.slice(0, 2).join(" · ") : "✅ Hammasi marketlarga yozildi" };
    }
    case "create": {
      // Tanlangan kartochkadan yangi mahsulot (qoldiq — shu kartochkadagi FBS qoldiq)
      const { list } = await catalog(env);
      const l = list.find((x) => x.k === String(body.k));
      if (!l) throw new Error("Kartochka topilmadi");
      if (items.some((m) => m.links.includes(l.k))) throw new Error("Bu kartochka allaqachon bog'langan");
      const m: Master = { id: Math.random().toString(36).slice(2, 10), name: itemName(l.title), qty: Math.max(0, l.qty ?? 0), links: [l.k], on: true, img: l.img };
      items.unshift(m);
      await saveItems(env, items);
      await forgetLast(env, [l.k]);
      return { ok: true, msg: "Mahsulot qo'shildi", id: m.id };
    }
    case "bulk": {
      if (await getMerko(env)) throw new Error("Merko ulangan — mahsulotlar Merko'dan bog'lanadi («Shtrix-kod bo'yicha avtomatik bog'lash»)");
      // Uzum'dagi FBS qoldig'i bor, bog'lanmagan hamma kartochkadan mahsulot yaratish
      const { list } = await catalog(env);
      const linked = new Set(items.flatMap((m) => m.links));
      const add = list.filter((l) => l.mp === "uz" && !linked.has(l.k) && (l.qty ?? 0) > 0);
      for (const l of add) items.push({ id: Math.random().toString(36).slice(2, 10), name: itemName(l.title), qty: l.qty ?? 0, links: [l.k], on: true, img: l.img });
      await saveItems(env, items);
      await forgetLast(env, add.map((l) => l.k));
      return { ok: true, msg: `${add.length} ta mahsulot qo'shildi` };
    }
    case "link": {
      const m = find(String(body.id));
      const k = String(body.k);
      // Boshqa mahsulotga bog'langan bo'lsa — o'sha yerdan olib, bo'sh qolsa o'sha mahsulotni o'chiramiz
      for (const o of items) if (o !== m && o.links.includes(k)) o.links = o.links.filter((x) => x !== k);
      if (!m.links.includes(k)) m.links.push(k);
      const left = items.filter((o) => o === m || o.links.length);
      await saveItems(env, left);
      await forgetLast(env, [k]);
      return { ok: true, msg: "Bog'landi" + (await sync([m.id])) };
    }
    case "unlink": {
      const rid = String(body.id);
      // «mk:<pid>» — Merko mahsulotidan to'g'ridan-to'g'ri yaratilgan tovar
      const m = rid.startsWith("mk:") ? items.find((x) => x.merko?.pid === rid.slice(3)) : find(rid);
      if (!m) throw new Error("Mahsulot topilmadi");
      m.links = m.links.filter((x) => x !== String(body.k));
      await saveItems(env, rid.startsWith("mk:") && !m.links.length ? items.filter((x) => x !== m) : items);
      await forgetLast(env, [String(body.k)]);
      return { ok: true, msg: "Uzildi" };
    }
    case "merko_wh": {
      const mk = await getMerko(env);
      if (!mk) throw new Error("Merko ulanmagan");
      const w = (await merkoWarehouses(mk)).find((x) => x.id === String(body.wh));
      if (!w) throw new Error("Ombor topilmadi");
      mk.wh = w.id;
      mk.whName = w.name;
      await saveMerko(env, mk);
      return { ok: true, msg: "Ombor: " + w.name + (await sync(items.filter((m) => m.merko).map((m) => m.id))) };
    }
    case "autosale": {
      // Marketdagi sotuv Merko'ga avtomatik yozilsinmi (yoqilgan) yoki Merko'da qo'lda rasmiylashtirilsinmi (o'chiq)
      conf.autoSale = !!body.on;
      for (const m of items) { delete m.res; delete m.late; delete m.mq; }
      await saveConf(env, conf);
      await saveItems(env, items);
      return { ok: true, msg: conf.autoSale ? "Marketdagi sotuv Merko'dan avtomatik ayiriladi" : "Marketdagi buyurtma Merko'da sotilguncha boshqa marketlarda band turadi (3 kungacha)" };
    }
    case "late_ok": {
      // «Rasmiylashtirilmagan sotuv» eslatmasini yopish
      for (const m of items) delete m.late;
      await saveItems(env, items);
      return { ok: true, msg: "Eslatma yopildi" };
    }
    case "merko_off": {
      await dropMerko(env);
      for (const m of items) delete m.merko;
      await saveItems(env, items);
      return { ok: true, msg: "Merko ulanishi uzildi — qoldiq endi MarketHub'da yuritiladi" };
    }
    case "merko_auto": {
      // Shtrix-kod / artikul bo'yicha Merko mahsulotlariga avtomatik bog'lash (+ yangi mahsulotlar yaratish)
      const mk = await getMerko(env);
      if (!mk) throw new Error("Merko ulanmagan");
      const [prods, { list }] = await Promise.all([merkoProducts(mk), catalog(env)]);
      const byCode = new Map<string, MerkoProduct>();
      for (const p of prods) {
        if (p.barcode) byCode.set(p.barcode.trim().toLowerCase(), p);
        if (p.sku) byCode.set(p.sku.trim().toLowerCase(), p);
      }
      const match = (l: Listing | undefined) => {
        if (!l) return undefined;
        for (const c of [l.ref?.barcode, l.code, l.ref?.offer]) {
          const p = c ? byCode.get(String(c).trim().toLowerCase()) : undefined;
          if (p) return p;
        }
        return undefined;
      };
      const byK = new Map(list.map((l) => [l.k, l]));
      let linkedOld = 0, created = 0, attached = 0;
      for (const m of items) {
        if (m.merko) continue;
        const p = m.links.map((k) => match(byK.get(k))).find(Boolean);
        if (p) {
          m.merko = { pid: p.id, name: p.name };
          linkedOld++;
        }
      }
      const linked = new Set(items.flatMap((m) => m.links));
      const byPid = new Map(items.filter((m) => m.merko).map((m) => [m.merko!.pid, m]));
      for (const l of list) {
        if (linked.has(l.k)) continue;
        const p = match(l);
        if (!p) continue;
        let m = byPid.get(p.id);
        if (m) {
          m.links.push(l.k);
          attached++;
        } else {
          m = { id: Math.random().toString(36).slice(2, 10), name: p.name.slice(0, 80), qty: 0, links: [l.k], on: true, img: l.img, merko: { pid: p.id, name: p.name } };
          items.push(m);
          byPid.set(p.id, m);
          created++;
        }
        linked.add(l.k);
        await forgetLast(env, [l.k]);
      }
      await saveNorm();
      const r = conf.on ? await stockSync(env, { force: true, manual: true }) : null;
      return { ok: true, msg: `Merko bilan bog'landi: ${linkedOld} ta mahsulot, ${created} ta yangi, ${attached} ta kartochka qo'shildi` + (r?.errors.length ? " · ⚠️ " + r.errors[0] : "") };
    }
    case "merko_link": {
      const m = find(String(body.id));
      const pid = String(body.pid ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(pid)) throw new Error("Merko mahsuloti noto'g'ri");
      m.merko = { pid, name: String(body.name ?? "").slice(0, 120) };
      const merged = items.some((o) => o !== m && o.merko?.pid === pid);
      const ids = await saveNorm([m.id]);
      return { ok: true, id: ids[0], msg: (merged ? "Bu Merko mahsuloti boshqa tovarda ham bor edi — ikkalasi bittaga birlashtirildi" : "Merko mahsulotiga bog'landi") + (await sync(ids)) };
    }
    case "merko_link_many": {
      const pairs: any[] = Array.isArray(body.pairs) ? body.pairs.slice(0, 1000) : [];
      let n = 0;
      for (const p of pairs) {
        const m = items.find((x) => x.id === String(p.id));
        const pid = String(p.pid ?? "");
        if (!m || !/^[0-9a-f-]{36}$/i.test(pid)) continue;
        m.merko = { pid, name: String(p.name ?? "").slice(0, 120) };
        n++;
      }
      const ids = await saveNorm(pairs.map((p) => String(p.id)));
      return { ok: true, msg: `✅ ${n} ta mahsulot Merko'ga bog'landi` + (await sync(ids)) };
    }
    case "link_many": {
      const pairs: any[] = Array.isArray(body.pairs) ? body.pairs.slice(0, 1000) : [];
      const { list } = await catalog(env);
      const known = new Set(list.map((l) => l.k));
      let n = 0;
      const ks: string[] = [];
      let mkProds: MerkoProduct[] | null = null;
      for (const p of pairs) {
        let m = items.find((x) => x.id === String(p.id));
        const k = String(p.k ?? "");
        if (!m && String(p.id).startsWith("mk:") && known.has(k)) {
          // Merko mahsulotiga to'g'ridan-to'g'ri bog'lash — yangi tovar yaratamiz
          const pid = String(p.id).slice(3);
          m = items.find((x) => x.merko?.pid === pid);
          if (!m) {
            if (!mkProds) { const mk = await getMerko(env); mkProds = mk ? await merkoProducts(mk) : []; }
            const mp0 = mkProds.find((x) => x.id === pid);
            if (!mp0) continue;
            m = { id: Math.random().toString(36).slice(2, 10), name: mp0.name.slice(0, 80), qty: 0, links: [], on: true, img: list.find((l) => l.k === k)?.img, merko: { pid, name: mp0.name } } as Master;
            items.push(m);
          }
        }
        if (!m || !known.has(k)) continue;
        for (const o of items) if (o !== m && o.links.includes(k)) o.links = o.links.filter((x) => x !== k);
        if (!m.links.includes(k)) m.links.push(k);
        ks.push(k);
        n++;
      }
      if (!n) throw new Error("Bog'lanmadi: kartochka marketda topilmadi yoki ro'yxat eskirgan — oynani yopib qayta oching");
      await saveNorm();
      await forgetLast(env, ks);
      const ids = items.filter((m) => m.links.some((x) => ks.includes(x))).map((m) => m.id);
      return { ok: true, msg: `✅ ${n} ta kartochka bog'landi` + (await sync(ids)) };
    }
    case "merko_unlink": {
      const m = find(String(body.id));
      delete m.merko;
      await saveItems(env, items);
      return { ok: true, msg: "Merko'dan uzildi — bu mahsulot qoldig'i MarketHub'da yuritiladi" };
    }
    case "set":
    case "add": {
      const m = find(String(body.id));
      if (m.merko && (await getMerko(env))) throw new Error("Bu mahsulot qoldig'i Merko'dan olinadi — sonni Merko'da (kirim/inventarizatsiya) o'zgartiring");
      const n = Math.round(Number(body.n));
      if (!Number.isFinite(n)) throw new Error("Son noto'g'ri");
      m.qty = Math.max(0, act === "set" ? n : m.qty + n);
      await saveItems(env, items);
      return { ok: true, msg: `Qoldiq: ${m.qty} ta` + (await sync([m.id])) };
    }
    case "rename": {
      const m = find(String(body.id));
      const n = String(body.name ?? "").trim().slice(0, 80);
      if (n) m.name = n;
      await saveItems(env, items);
      return { ok: true, msg: "Saqlandi" };
    }
    case "onoff": {
      const m = find(String(body.id));
      m.on = !m.on;
      await saveItems(env, items);
      return { ok: true, msg: m.on ? "Sinxronlash yoqildi" : "Bu mahsulot sinxronlanmaydi" };
    }
    case "merge": {
      // Ikki tovarni bittaga birlashtirish: kartochkalar va Merko ulanishi «into» tovariga o'tadi
      const from = find(String(body.id));
      const to = find(String(body.into));
      if (from === to) throw new Error("Bu o'sha tovarning o'zi");
      if (from.merko && to.merko && from.merko.pid !== to.merko.pid) {
        // keep: "to" | "from" — qaysi Merko mahsuloti to'g'ri ekanini egasi tanlaydi
        const keep = String(body.keep ?? "");
        if (keep !== "to" && keep !== "from") {
          return { ok: true, conflict: true, a: { name: to.merko.name }, b: { name: from.merko.name }, msg: "Ikkala tovar Merko'dagi turli mahsulotlarga ulangan" };
        }
        if (keep === "from") to.merko = from.merko;
      }
      for (const k of from.links) if (!to.links.includes(k)) to.links.push(k);
      if (!to.merko && from.merko) to.merko = from.merko;
      if (!to.img && from.img) to.img = from.img;
      await saveItems(env, items.filter((x) => x !== from));
      return { ok: true, id: to.id, msg: "Birlashtirildi — endi bitta qoldiqdan ishlaydi" + (await sync([to.id])) };
    }
    case "del": {
      const m = find(String(body.id));
      await saveItems(env, items.filter((x) => x !== m));
      await forgetLast(env, m.links);
      return { ok: true, msg: "O'chirildi" };
    }
  }
  throw new Error("Noma'lum amal");
}
