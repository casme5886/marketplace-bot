/**
 * 💬 Mijoz ↔ admin chat (Mini App ichida).
 * KV: chat:{uid} → Msg[] (oxirgi 200 ta) · chatidx → Record<uid, Thread>
 */
import type { Env } from "./types";
import { escapeHtml, sendText } from "./telegram";

export interface Msg { f: "u" | "a"; x: string; t: number; img?: string }
export interface Thread { uid: number; name: string; phone: string; last: string; t: number; unread: number; uread: number }

const MAX = 200;
const IDX = "chatidx";

async function idx(env: Env): Promise<Record<string, Thread>> {
  return JSON.parse((await env.STATE.get(IDX)) ?? "{}");
}
async function thread(env: Env, uid: number): Promise<Msg[]> {
  return JSON.parse((await env.STATE.get(`chat:${uid}`)) ?? "[]");
}

function clean(x: string, hasImg = false) {
  const s = String(x ?? "").replace(/\r/g, "").trim().slice(0, 1500);
  if (!s && !hasImg) throw new Error("Xabar bo'sh");
  return s;
}

/** Rasmni alohida saqlaymiz (chat ro'yxati yengil qolsin) */
async function saveImg(env: Env, uid: number, data?: string): Promise<string | undefined> {
  if (!data) return undefined;
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) throw new Error("Rasm formati noto'g'ri");
  if (data.length > 1_600_000) throw new Error("Rasm juda katta");
  const id = `${uid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await env.STATE.put(`chatimg:${id}`, data, { expirationTtl: 180 * 86400 });
  return id;
}

/** Rasmni o'qish — faqat shu suhbat egasi yoki admin */
export async function chatImg(env: Env, id: string, uid: number, admin: boolean): Promise<string> {
  if (!/^\d+-[a-z0-9]+$/.test(id)) throw new Error("Topilmadi");
  if (!admin && !id.startsWith(`${uid}-`)) throw new Error("Ruxsat yo'q");
  const d = await env.STATE.get(`chatimg:${id}`);
  if (!d) throw new Error("Rasm topilmadi");
  return d;
}

/** Mijoz o'z chatini oladi (va admin javoblarini o'qilgan deb belgilaydi); send bo'lsa — yuboradi */
export async function userChat(env: Env, user: any, uid: number, send?: string, img?: string) {
  const list = await thread(env, uid);
  const ix = await idx(env);
  const th: Thread = ix[uid] ?? { uid, name: "", phone: "", last: "", t: 0, unread: 0, uread: 0 };
  th.name = [user?.first_name, user?.last_name].filter(Boolean).join(" ") + (user?.username ? ` @${user.username}` : "") || th.name || String(uid);
  th.phone = (await env.STATE.get(`phone:${uid}`)) ?? th.phone;
  let changed = false;
  if (send !== undefined || img) {
    const x = clean(send ?? "", !!img);
    const im = await saveImg(env, uid, img);
    list.push({ f: "u", x, t: Date.now(), ...(im ? { img: im } : {}) });
    await env.STATE.put(`chat:${uid}`, JSON.stringify(list.slice(-MAX)));
    th.last = (im ? "📷 " : "") + (x || (im ? "Rasm" : "")).slice(0, 120);
    th.t = Date.now();
    th.unread += 1;
    changed = true;
  }
  if (th.uread) {
    th.uread = 0;
    changed = true;
  }
  if (changed) {
    ix[uid] = th;
    await env.STATE.put(IDX, JSON.stringify(ix));
  }
  return list.slice(-MAX);
}

/** Admin: barcha suhbatlar ro'yxati */
export async function adminThreads(env: Env): Promise<Thread[]> {
  return Object.values(await idx(env)).sort((a, b) => b.t - a.t);
}

/** Admin: bitta suhbat (o'qilgan deb belgilanadi); send bo'lsa — javob yuboradi */
export async function adminChat(env: Env, uid: number, send?: string, img?: string) {
  const list = await thread(env, uid);
  const ix = await idx(env);
  const th = ix[uid];
  if (send !== undefined || img) {
    const x = clean(send ?? "", !!img);
    const im = await saveImg(env, uid, img);
    list.push({ f: "a", x, t: Date.now(), ...(im ? { img: im } : {}) });
    await env.STATE.put(`chat:${uid}`, JSON.stringify(list.slice(-MAX)));
    if (th) {
      th.last = "Siz: " + (im ? "📷 " : "") + (x || "Rasm").slice(0, 110);
      th.t = Date.now();
      th.uread = (th.uread ?? 0) + 1;
    }
    await sendText(env, uid, `💬 <b>Admin javobi:</b>\n${escapeHtml(x || "📷 Rasm")}\n\n<i>Ilovadagi chatda davom ettiring.</i>`).catch(() => {});
  }
  if (th) {
    th.unread = 0;
    ix[uid] = th;
    await env.STATE.put(IDX, JSON.stringify(ix));
  }
  return { thread: th ?? null, list: list.slice(-MAX) };
}
