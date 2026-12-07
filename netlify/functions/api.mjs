import { getStore } from "@netlify/blobs";
import { Tracker, HttpError, listUsers, createUser, deleteUser, userForKey } from "../../lib/core.mjs";

const env = (k) => Netlify.env.get(k);

export default async (req, context) => {
  const store = getStore({ name: "flights", consistency: "strong" });
  // 誰在用：Netlify 團隊登入 → 你自己；否則看密鑰（你的 APP_KEY 或朋友的分享密鑰）
  const user = context.user ? { id: "owner" } : await userForKey(store, env, req.headers.get("x-app-key"));
  if (!user) return Response.json({ error: "需要登入", needKey: true }, { status: 401 });

  const tracker = new Tracker({ store, env, user, siteUrl: env("URL") || context.site?.url || "" });
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const ownerOnly = () => { if (user.id !== "owner") throw new HttpError(403, "只有擁有者可以管理分享"); };
  try {
    if (req.method === "GET" && parts[0] === "places") {
      return Response.json(await tracker.searchPlaces(url.searchParams.get("q")));
    }
    if (req.method === "GET" && parts[0] === "state") {
      return Response.json(await tracker.publicState());
    }
    // 自己的 SerpApi 金鑰（朋友：自己的額度；擁有者：備用金鑰，主要的用完自動換）
    if (parts[0] === "key") {
      const b = await req.json().catch(() => ({}));
      if (req.method === "POST") return Response.json(await tracker.setKey(b.key));
      if (req.method === "DELETE") return Response.json(await tracker.setKey(b.key, { remove: true }));
    }
    if (parts[0] === "users") {
      ownerOnly();
      if (req.method === "GET") {
        const users = await listUsers(store);
        const counts = await Promise.all(users.map(async (u) => ((await store.get(`routes:${u.id}`, { type: "json" })) || []).length));
        return Response.json(users.map((u, i) => ({ ...u, serpKey: u.serpKey ? "••••" + u.serpKey.slice(-4) : "", routes: counts[i] })));
      }
      if (req.method === "POST") return Response.json(await createUser(store, (await req.json()).name));
      if (req.method === "DELETE" && parts[1]) { await deleteUser(store, parts[1]); return Response.json({ ok: true }); }
    }
    if (parts[0] === "routes") {
      const id = parts[1];
      if (req.method === "POST" && !id) {
        const route = await tracker.addRoute(await req.json());
        // 新增後馬上檢查一次（從全球帶入價格的就不用，等每天的例行檢查）
        const result = route.seeded ? { log: [] } : await tracker.runRoute(route.id, { manual: true }).catch((e) => ({ error: String(e.message || e) }));
        return Response.json({ route, result });
      }
      if (req.method === "POST" && id && parts[2] === "nearby") {
        const b = await req.json();
        return Response.json(await tracker.checkNearby(id, b.date, b.returnDate));
      }
      if (req.method === "POST" && id && parts[2] === "check") {
        const b = await req.json();
        return Response.json(await tracker.checkDate(id, b.date, b.returnDate));
      }
      if (req.method === "POST" && id && parts[2] === "run") {
        const result = await tracker.runRoute(id, { manual: true });
        return Response.json({ log: result.log });
      }
      if (req.method === "PATCH" && id) {
        return Response.json(await tracker.updateRoute(id, await req.json()));
      }
      if (req.method === "DELETE" && id) {
        await tracker.deleteRoute(id);
        return Response.json({ ok: true });
      }
    }
    if (req.method === "POST" && parts[0] === "notify-test") {
      const ok = await tracker.notify({ title: "測試通知 ✈️", message: "收到這則代表機票提醒設定成功了！", priority: 4 });
      return Response.json({ ok });
    }
    return Response.json({ error: "找不到" }, { status: 404 });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return Response.json({ error: String(e.message || e) }, { status });
  }
};

export const config = { path: "/api/*" };
