/**
 * 💬 Mijoz ↔ admin chat (Mini App ichida).
 * KV: chat:{uid} → Msg[] (oxirgi 200 ta) · chatidx → Record<uid, Thread>
 */
import type { Env } from "./types";
import { escapeHtml, sendText } from "./telegram";

export interface Msg { f: "u" | "a"; x: string; t: number }
export interface Thread { uid: number; name: string; phone: string; last: string; t: number; unread: number; uread: number }

const MAX = 200;
const IDX = "chatidx";

async function idx(env: Env): Promise<Record<string, Thread>> {
  return JSON.parse((await env.STATE.get(IDX)) ?? "{}");
}
async function thread(env: Env, uid: number): Promise<Msg[]> {
  return JSON.parse((await env.STATE.get(`chat:${uid}`)) ?? "[]");
}

function clean(x: string) {
  const s = String(x ?? "").replace(/\r/g, "").trim().slice(0, 1500);
  if (!s) throw new Error("Xabar bo'sh");
  return s;
}

/** Mijoz o'z chatini oladi (va admin javoblarini o'qilgan deb belgilaydi); send bo'lsa — yuboradi */
export async function userChat(env: Env, user: any, uid: number, send?: string) {
  const list = await thread(env, uid);
  const ix = await idx(env);
  const th: Thread = ix[uid] ?? { uid, name: "", phone: "", last: "", t: 0, unread: 0, uread: 0 };
  th.name = [user?.first_name, user?.last_name].filter(Boolean).join(" ") + (user?.username ? ` @${user.username}` : "") || th.name || String(uid);
  th.phone = (await env.STATE.get(`phone:${uid}`)) ?? th.phone;
  let changed = false;
  if (send !== undefined) {
    const x = clean(send);
    list.push({ f: "u", x, t: Date.now() });
    await env.STATE.put(`chat:${uid}`, JSON.stringify(list.slice(-MAX)));
    th.last = x.slice(0, 120);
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
export async function adminChat(env: Env, uid: number, send?: string) {
  const list = await thread(env, uid);
  const ix = await idx(env);
  const th = ix[uid];
  if (send !== undefined) {
    const x = clean(send);
    list.push({ f: "a", x, t: Date.now() });
    await env.STATE.put(`chat:${uid}`, JSON.stringify(list.slice(-MAX)));
    if (th) {
      th.last = "Siz: " + x.slice(0, 110);
      th.t = Date.now();
      th.uread = (th.uread ?? 0) + 1;
    }
    await sendText(env, uid, `💬 <b>Admin javobi:</b>\n${escapeHtml(x)}\n\n<i>Ilovada «Do'kon ulash» bo'limidagi chatda davom ettiring.</i>`).catch(() => {});
  }
  if (th) {
    th.unread = 0;
    ix[uid] = th;
    await env.STATE.put(IDX, JSON.stringify(ix));
  }
  return { thread: th ?? null, list: list.slice(-MAX) };
}
