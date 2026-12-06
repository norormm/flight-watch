import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Tracker } from "../lib/core.mjs";
import { memStore, mockFetch } from "./mock.mjs";

const ENV = { TRAVELPAYOUTS_TOKEN: "t", SERPAPI_KEY: "k", NTFY_TOPIC: "fish-jipiao-demo123" };
let clock = new Date("2026-11-20T03:00:00Z");
const store = memStore(); const mf = mockFetch({ cal: true }); mf.state.bagMode = true;
const t = new Tracker({ store, env: (k) => ENV[k], fetchImpl: mf.f, now: () => clock });
// 造 15 天的歷史
const a = await t.addRoute({ dest: "PUS", trip: "oneway" });
const b = await t.addRoute({ dest: "PRG", trip: "round", stayMin: 7, stayMax: 10, months: 6, target: 22000 });
for (let i = 0; i < 15; i++) {
  mf.state.googlePrice = 4600 - i * 40 + (i % 4) * 90; mf.state.tpBase = 4300 - i * 35;
  await t.runRoute(a.id, { manual: true });
  clock = new Date(clock.getTime() + 86400e3);
}
for (const [d, gp] of [["2026-12-20", 3600], ["2026-12-24", 4100], ["2027-01-08", 2900], ["2027-01-15", 3300], ["2027-02-05", 5200]]) { mf.state.googlePrice = gp; await t.checkDate(a.id, d, null); }
mf.state.tpEmpty = true; mf.state.googlePrice = 23800;
await t.runRoute(b.id, { manual: true });
mf.state.tpEmpty = false;
const hol = await t.addRoute({ dest: "TYO", trip: "round", holidays: "leave", adults: 2 });
await t.runRoute(hol.id, { manual: true });
const fav = await t.addRoute({ dest: "PUS", fixedDate: "2027-01-05", fixedReturn: "2027-01-09", fav: true, savedPrice: 3400 });
await t.runRoute(fav.id, { manual: true });
const any = await t.addRoute({ dest: { tp: "ANY" }, trip: "round", stayMin: 3, stayMax: 5, target: 4000 });
await t.runRoute(any.id, { manual: true });
clock = new Date();
t.now = () => clock;
// 模擬「最近跌價」：布拉格前天 24,000、今天 21,500
{ const st = await t.getState(b.id); const day = 86400000;
  st.history.push({ t: new Date(Date.now() - 2 * day).toISOString(), k: "g", p: 24000, d: "2027-02-10", r: "2027-02-18" },
                  { t: new Date(Date.now() - 3600000).toISOString(), k: "g", p: 21500, d: "2027-02-12", r: "2027-02-20" });
  await t.saveState(b.id, st); }

const pub = path.resolve("public");
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname.startsWith("/api/")) {
    const parts = u.pathname.slice(5).split("/");
    let out;
    if (parts[0] === "state") { out = await t.publicState(); out.config.isOwner = true; }
    if (parts[0] === "routes" && req.method === "PATCH") {
      let body = ""; for await (const c of req) body += c;
      try { out = await t.updateRoute(parts[1], JSON.parse(body)); } catch (e) { res.statusCode = e.status || 500; out = { error: e.message }; }
    }
    if (parts[0] === "users") out = [{ id: "u1", name: "男友", key: "abc123", routes: 2 }];
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(out || {})); return;
  }
  const f = path.join(pub, u.pathname === "/" ? "index.html" : u.pathname);
  if (fs.existsSync(f)) { res.end(fs.readFileSync(f)); } else { res.statusCode = 404; res.end(); }
}).listen(8787, () => console.log("ready"));
