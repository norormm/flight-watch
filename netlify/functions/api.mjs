import { getStore } from "@netlify/blobs";
import { Tracker, HttpError } from "../../lib/core.mjs";

const env = (k) => Netlify.env.get(k);

function authorized(req, context) {
  if (context.user) return true; // Netlify 團隊登入保護已驗證
  const key = env("APP_KEY");
  if (!key) return false;
  return req.headers.get("x-app-key") === key;
}

export default async (req, context) => {
  if (!authorized(req, context)) {
    return Response.json({ error: "需要登入", needKey: !!env("APP_KEY") }, { status: 401 });
  }
  const tracker = new Tracker({
    store: getStore({ name: "flights", consistency: "strong" }),
    env,
    siteUrl: env("URL") || context.site?.url || "",
  });
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  try {
    if (req.method === "GET" && parts[0] === "places") {
      return Response.json(await tracker.searchPlaces(url.searchParams.get("q")));
    }
    if (req.method === "GET" && parts[0] === "state") {
      return Response.json(await tracker.publicState());
    }
    if (parts[0] === "routes") {
      const id = parts[1];
      if (req.method === "POST" && !id) {
        const route = await tracker.addRoute(await req.json());
        // 新增後馬上檢查一次
        const result = await tracker.runRoute(route.id, { manual: true }).catch((e) => ({ error: String(e.message || e) }));
        return Response.json({ route, result });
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
