/**
 * 📄 Uzum kompensatsiya hujjatlari (Sotuvchilar uchun yo'riqnoma, 6.8-band):
 *  1) Претензия (da'vo arizasi) — faqat .docx, elektron to'ldiriladi
 *  2) Дополнительное соглашение (qo'shimcha shartnoma) — to'ldirilib, chop etiladi, imzolanadi, skanerlanadi
 * Uzum'ning o'z shablonlari to'ldiriladi — formati o'zgarmaydi.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { AGREE_DOCX, CLAIM_DOCX } from "./claimtpl";

export interface Seller {
  kind: "yatt" | "mchj";
  fio: string; // F.I.Sh. (YATT egasi yoki MChJ direktori)
  org: string; // MChJ nomi (YATT uchun bo'sh)
  inn: string; // YATT — JSHSHIR, MChJ — STIR
  account: string; // hisob raqam
  bank: string;
  mfo: string;
  address: string;
  oked: string; // faqat MChJ
  cert: string; // YATT guvohnomasi / ro'yxatdan o'tish ID raqami
  offerNo: string; // kabinetdagi oferta (vositachilik shartnomasi) raqami
  offerDate: string; // dd.mm.yyyy
}
export interface ClaimItem {
  name: string;
  barcode: string;
  reason: "loss" | "damage";
  unit: number; // tovon miqdori (sotuv narxi − komissiya)
  qty: number;
}

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));
const x = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const sum = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/g, " ");
export const orgName = (s: Seller) => (s.kind === "mchj" ? `ООО «${s.org.replace(/^(ООО|MChJ|МЧЖ|OOO)\s*/i, "").replace(/[«»"]/g, "")}»` : `ИП ${s.fio}`);
const MON = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

/** Paragraf matni (barcha w:t) */
const ptext = (p: string) => [...p.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("");
/** Paragraf ichidagi barcha run'larni bitta run bilan almashtiradi (birinchi run formati saqlanadi) */
function setPara(p: string, text: string, bold?: boolean): string {
  const rPr = (p.match(/<w:r(?: [^>]*)?>\s*(<w:rPr>[\s\S]*?<\/w:rPr>)/) ?? p.match(/<w:pPr>[\s\S]*?(<w:rPr>[\s\S]*?<\/w:rPr>)[\s\S]*?<\/w:pPr>/) ?? [])[1] ?? "";
  const rp = bold === undefined ? rPr : rPr.replace(/<w:b\/>|<w:b [^>]*\/>/g, "").replace("<w:rPr>", bold ? "<w:rPr><w:b/>" : "<w:rPr>");
  const body = p.replace(/<w:r(?: [^>]*)?>[\s\S]*?<\/w:r>/g, "").replace(/<w:hyperlink[\s\S]*?<\/w:hyperlink>/g, "");
  const run = `<w:r>${rp}<w:t xml:space="preserve">${x(text)}</w:t></w:r>`;
  return body.replace(/<\/w:p>$/, run + "</w:p>");
}
/** Bo'sh paragrafga matn qo'shadi (pPr ichidagi rPr formati bilan) */
function fillEmpty(p: string, text: string, size?: number) {
  let rPr = (p.match(/<w:pPr>[\s\S]*?(<w:rPr>[\s\S]*?<\/w:rPr>)[\s\S]*?<\/w:pPr>/) ?? [])[1] ?? "<w:rPr></w:rPr>";
  if (size) rPr = rPr.replace(/<w:sz w:val="\d+"\/>/, `<w:sz w:val="${size}"/>`).replace(/<w:szCs w:val="\d+"\/>/, `<w:szCs w:val="${size}"/>`).replace(/<w:highlight [^>]*\/>/, "");
  return p.replace(/<\/w:p>$/, `<w:r>${rPr}<w:t xml:space="preserve">${x(text)}</w:t></w:r></w:p>`);
}
const mapParas = (xml: string, fn: (p: string, t: string) => string) => xml.replace(/<w:p[ >][\s\S]*?<\/w:p>/g, (p) => fn(p, ptext(p)));

function pack(tpl: string, edit: (xml: string) => string): Uint8Array {
  const files = unzipSync(b64(tpl));
  files["word/document.xml"] = strToU8(edit(strFromU8(files["word/document.xml"])));
  return zipSync(files, { level: 6 });
}

/** 1) Претензия */
export function buildClaim(s: Seller, items: ClaimItem[]): Uint8Array {
  const total = items.reduce((t, i) => t + i.unit * i.qty, 0);
  return pack(CLAIM_DOCX, (xml) => {
    // Rekvizitlar: "______________________________" ketma-ket to'ldiriladi
    const vals = [s.fio, orgName(s), s.inn, s.account, s.mfo];
    let k = 0;
    xml = xml.replace(/_{20,}(?=<\/w:t>)/g, (m) => (k < vals.length ? x(vals[k++]) : m));
    // Jadval
    const trs = xml.match(/<w:tr[ >][\s\S]*?<\/w:tr>/g) ?? [];
    if (trs.length >= 3) {
      const tpl = trs[1];
      const rows = items.map((it) => {
        const cells = [it.name, it.barcode, it.reason === "loss" ? "Утеря" : "Повреждение", `${sum(it.unit)} сум`, String(it.qty), `${sum(it.unit * it.qty)} сум`];
        let ci = 0;
        return tpl.replace(/<w:p[ >][\s\S]*?<\/w:p>/g, (p) => fillEmpty(p, cells[ci++] ?? "", 20));
      });
      const last = trs[trs.length - 1];
      const tot = last.replace(/<w:p[ >][\s\S]*?<\/w:p>/g, (p) => {
        const t = ptext(p).trim();
        if (/^Сумма/.test(t)) return setPara(p, `Сумма: ${sum(total)} сум`);
        return p;
      });
      const start = xml.indexOf(trs[1]);
      const end = xml.indexOf(last) + last.length;
      xml = xml.slice(0, start) + rows.join("") + tot + xml.slice(end);
    }
    // Itoговая сумма
    xml = xml.replace(/_{10,}<\/w:t>([\s\S]*?)_{3,}( сум\.)/, `${sum(total)}</w:t>$1$2`);
    return xml;
  });
}

/** 2) Дополнительное соглашение */
export function buildAgreement(s: Seller, now = new Date()): Uint8Array {
  const d = new Date(now.getTime() + 5 * 3600e3);
  const today = `«${String(d.getUTCDate()).padStart(2, "0")}» ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}г.`;
  const offer = s.offerNo || "___________";
  const offerDate = s.offerDate || "__.__.____";
  const basis = s.kind === "mchj" ? "Устава" : `свидетельства № ${s.cert || "_______________"}`;
  const who = s.kind === "mchj" ? `${orgName(s)}, в лице директора ${s.fio},` : `${orgName(s)}, в лице ${s.fio},`;
  return pack(AGREE_DOCX, (xml) => {
    // Tomon 2: jadvalning 2-katagi (nomi) va 4-katagi (rekvizitlar)
    const cells = xml.match(/<w:tc>[\s\S]*?<\/w:tc>/g) ?? [];
    if (cells.length >= 4) {
      const nameCell = cells[1].replace(/>ИП\s*<\/w:t>/, "></w:t>").replace(/Наименование организации\s*/, x(orgName(s)));
      let sig = 0;
      const det = mapParas(cells[3], (p, t) => {
        const tt = t.trim();
        if (/^Адрес:?$/.test(tt)) return setPara(p, `Адрес: ${s.address}`);
        if (/^ИНН\s*[\\/]\s*ПИНФЛ:?$/.test(tt)) return setPara(p, `${s.kind === "mchj" ? "ИНН" : "ПИНФЛ"}: ${s.inn}`);
        if (/^ОКЭД:?$/.test(tt)) return setPara(p, `ОКЭД: ${s.kind === "mchj" ? s.oked : "—"}`);
        if (/^Р\/С:?$/.test(tt)) return setPara(p, `Р/С: ${s.account}`);
        if (/^Банк:?$/.test(tt)) return setPara(p, `Банк: ${s.bank}`);
        if (/^МФО:?$/.test(tt)) return setPara(p, `МФО: ${s.mfo}`);
        if (/^_{8,}/.test(tt) && !sig++) return setPara(p, `_______________ / ${s.fio}`);
        return p;
      });
      xml = xml.replace(cells[1], () => nameCell).replace(cells[3], () => det);
    }
    xml = mapParas(xml, (p, t) => {
      const tt = t.replace(/\s+/g, " ").trim();
      if (/^к Посредническому Договору/.test(tt)) return setPara(p, `к Посредническому Договору № ${offer} от ${offerDate} (Оферта)`);
      if (/^г\. Ташкент/.test(tt)) return setPara(p, `г. Ташкент${" ".repeat(70)}${today}`);
      if (/^ИП ООО «UZUM MARKET», в лиц/.test(tt))
        return setPara(
          p,
          `ИП ООО «UZUM MARKET», в лице _____________________________ действующего на основании ______________________ с одной стороны далее Сторона 1 и ${who} действующего на основании ${basis}, с другой стороны далее Сторона 2 заключили настоящее Дополнительное соглашение №______ от ________. (далее Соглашение) к посредническому договору № ${offer} от ${offerDate}г. (далее Оферта) о нижеследующем:`,
          false,
        );
      return p;
    });
    // Rekvizitlar jadvali bitta sahifaga sig'sin: shrift 14 → 11 pt, matn chapga tekislanadi, qatorlar bo'linmaydi
    xml = xml.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, (tbl) =>
      tbl
        .replace(/<w:sz w:val="\d+"\/>/g, '<w:sz w:val="22"/>')
        .replace(/<w:szCs w:val="\d+"\/>/g, '<w:szCs w:val="22"/>')
        .replace(/<w:jc w:val="(?:both|distribute)"\/>/g, '<w:jc w:val="left"/>')
        .replace(/<w:p>(?!<w:pPr>)/g, '<w:p><w:pPr><w:jc w:val="left"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>')
        .replace(/<w:pPr>(?![\s\S]{0,400}?<w:jc )/g, '<w:pPr><w:jc w:val="left"/>')
        .replace(/<w:trPr>/g, "<w:trPr><w:cantSplit/>")
        .replace(/<w:tr>(?!<w:trPr>)/g, "<w:tr><w:trPr><w:cantSplit/></w:trPr>")
        .replace(/<w:spacing [^>]*\/>/g, '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>')
        .replace(/<w:pPr>(?![\s\S]{0,400}?<w:spacing )/g, '<w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>')
        .replace(/<w:trHeight w:val="\d+"\/>/g, ""),
    );
    return xml;
  });
}
