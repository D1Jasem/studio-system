// Studio System — phone notifications (Web Push), runs every 5 minutes from pg_cron.
// - Sends: reminder before each session, morning summary, "session ended — confirm the final price".
// - Each notification is sent once (push_sent table).
// - VAPID keys are generated here on first run and kept in push_config (nobody has to copy secrets).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

const TZ = "Asia/Jerusalem";
const TYPES: Record<string, string> = { recording: "تسجيل", mixing: "ميكس", mastering: "ماستر", rehearsal: "بروفة", show: "عرض", reels: "ريلز", podcast: "بودكاست", production: "إنتاج/توزيع", other: "جلسة" };
const UPFRONT = (t: string) => t === "rehearsal" || t === "show"; // owed from booking
const DAYS = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const money = (n: number) => Math.round(n).toLocaleString("en-US") + " ₪";

function now() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
const mins = (d: string, hm: string) => { const [y, m, dd] = d.split("-").map(Number); const [h, mi] = hm.split(":").map(Number); return Date.UTC(y, m - 1, dd, h, mi) / 60000; };
const addDays = (d: string, n: number) => { const [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10); };
const dow = (d: string) => { const [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd)).getUTCDay(); };

async function vapid() {
  const { data } = await db.from("push_config").select("data").eq("id", "vapid").maybeSingle();
  if (data?.data?.publicKey) return data.data as { publicKey: string; privateKey: string };
  const k = webpush.generateVAPIDKeys();
  await db.from("push_config").upsert({ id: "vapid", data: k });
  return k;
}

async function all(table: string) {
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select("id,data").range(from, from + 999);
    if (error) throw error;
    rows.push(...data.map((r: any) => ({ ...r.data, id: r.id })));
    if (data.length < 1000) break;
  }
  return rows;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const v = await vapid();
    if (body.pub) return json({ publicKey: v.publicKey });
    webpush.setVapidDetails("https://d1jasem.github.io/studio-system/", v.publicKey, v.privateKey);

    const { data: subs } = await db.from("push_subs").select("endpoint,sub");
    const send = async (title: string, text: string, tag: string) => {
      let ok = 0;
      for (const s of subs || []) {
        try { await webpush.sendNotification(s.sub, JSON.stringify({ title, body: text, tag }), { TTL: 3 * 3600 }); ok++; }
        catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await db.from("push_subs").delete().eq("endpoint", s.endpoint); else console.error("push", e?.statusCode, e?.body); }
      }
      return ok;
    };
    if (body.test) return json({ sent: await send("Studio System", "✅ الإشعارات شغّالة على هالجهاز", "test"), devices: subs?.length || 0 });

    const { data: st } = await db.from("settings").select("data").eq("id", "main").maybeSingle();
    const N = { on: false, channel: "push", before: 60, morning: "09:00", morningOn: true, beforeOn: true, doneOn: true, ...(st?.data?.notify || {}) };
    if (!N.on || N.channel !== "push" || !subs?.length) return json({ skip: true });

    // once-only helper
    const once = async (key: string, title: string, text: string) => {
      const { error } = await db.from("push_sent").insert({ key });
      if (error) return false; // already sent
      await send(title, text, key);
      return true;
    };

    const [bookings, clients, projects, payments] = await Promise.all([all("bookings"), all("clients"), all("projects"), all("payments")]);
    const cname = (id: string) => clients.find((c) => c.id === id)?.name || "عميل";
    const projPrice = (id: string) => +(projects.find((p) => p.id === id)?.price || 0);
    const fromProject = (b: any) => !(+b.price > 0) && b.projectId && projPrice(b.projectId) > 0;
    const charged = (b: any) => !["cancelled", "pending", "rejected", "noshow"].includes(b.status) && (UPFRONT(b.type) || (b.status === "done" && b.priceOk !== false));
    const needsConfirm = (b: any) => b.status === "done" && !UPFRONT(b.type) && b.priceOk === false && !fromProject(b);
    const balance = (cid: string) =>
      bookings.filter((b) => b.clientId === cid && charged(b)).reduce((s, b) => s + (+b.price || 0), 0) +
      projects.filter((p) => p.clientId === cid && p.status === "done").reduce((s, p) => s + (+p.price || 0), 0) -
      payments.filter((p) => p.clientId === cid).reduce((s, p) => s + (+p.amount || 0), 0);

    const t = now(), nowM = mins(t.date, t.hm), before = +N.before || 60;
    const out: string[] = [];
    for (const b of bookings) {
      if (!b.date || !b.start || b.date < addDays(t.date, -1) || b.date > addDays(t.date, 1)) continue;
      const conf = needsConfirm(b);
      if (b.status !== "scheduled" && !conf) continue;
      const stM = mins(b.date, b.start);
      let enM = b.end ? mins(b.date, b.end) : null; if (enM !== null && enM <= stM) enM += 1440;
      const type = TYPES[b.type] || "جلسة", who = cname(b.clientId), time = `${b.start}${b.end ? "–" + b.end : ""}`;
      if (N.beforeOn && !conf) {
        const left = stM - nowM;
        if (left > 0 && left <= before) {
          const owes = balance(b.clientId);
          if (await once(`b|${b.id}|${b.date}${b.start}`, `⏰ ${type} الساعة ${b.start}`, `👤 ${who} · ${time} (بعد ${Math.round(left)} دقيقة)${owes > 0 ? `\n💰 عليه لهلأ: ${money(owes)}` : ""}`)) out.push("before " + b.id);
        }
      }
      if (N.doneOn && enM !== null) {
        const ago = nowM - enM;
        if (ago >= 30 && ago <= 720) {
          const msg = UPFRONT(b.type)
            ? [`✅ ${type} ${who} — تمّ؟`, `${time} — علّمها «تمّ» بالبرنامج`]
            : [`✅ خلصت جلسة ${who}`, `${time} — شو السعر النهائي اللي اتفقتوا عليه؟${+b.price > 0 ? ` (كان متوقع ${money(+b.price)})` : ""}\nأكّده بالبرنامج، وبعدها إذا ما دفع بينحسب عليه`];
          if (await once(`d|${b.id}|${b.date}`, msg[0], msg[1])) out.push("done " + b.id);
        }
      }
    }

    if (N.morningOn) {
      const mM = mins(t.date, N.morning || "09:00");
      if (nowM >= mM && nowM - mM <= 240) {
        const tod = bookings.filter((b) => b.date === t.date && ["scheduled", "done"].includes(b.status)).sort((a, b) => (a.start || "").localeCompare(b.start || ""));
        const tomN = bookings.filter((b) => b.date === addDays(t.date, 1) && b.status === "scheduled").length;
        const debts = clients.map((c) => balance(c.id)).filter((x) => x > 0);
        const pend = bookings.filter((b) => b.status === "pending").length;
        let msg = tod.length ? `عندك ${tod.length} ${tod.length === 1 ? "جلسة" : "جلسات"} اليوم:` + tod.map((b) => `\n• ${b.start || ""} ${TYPES[b.type] || ""} — ${cname(b.clientId)}`).join("") : "ما في جلسات اليوم";
        if (tomN) msg += `\nبكرا: ${tomN} ${tomN === 1 ? "جلسة" : "جلسات"}`;
        if (debts.length) msg += `\n💰 مصاري عند الناس: ${money(debts.reduce((s, x) => s + x, 0))} (${debts.length})`;
        if (pend) msg += `\n📥 ${pend} طلبات حجز بانتظارك`;
        if (await once(`m|${t.date}`, `☀️ صباح الخير — ${DAYS[dow(t.date)]}`, msg)) out.push("morning");
      }
    }

    await db.from("push_sent").delete().lt("at", new Date(Date.now() - 10 * 864e5).toISOString());
    return json({ ok: true, sent: out });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
