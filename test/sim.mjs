import assert from "node:assert/strict";
import { Tracker } from "../lib/core.mjs";
import { memStore, mockFetch } from "./mock.mjs";

const ENV = { TRAVELPAYOUTS_TOKEN: "t", SERPAPI_KEY: "k", NTFY_TOPIC: "fish-test" };
let clock = new Date("2026-12-05T07:00:00Z");
const mk = (store, mf, env = ENV) => new Tracker({ store, env: (k) => env[k], fetchImpl: mf.f, now: () => clock, siteUrl: "https://x.netlify.app" });
const notes = (mf) => mf.calls.filter((c) => c.url.startsWith("https://ntfy.sh")).map((c) => JSON.parse(c.init.body));

// 1. 單程：新增 → 首次通知
{
  const store = memStore(); const mf = mockFetch(); const t = mk(store, mf);
  const r = await t.addRoute({ origin: "TPE", dest: "PUS", trip: "oneway", months: 6 });
  const res = await t.runRoute(r.id, { manual: true });
  console.log("log:", res.log);
  const s = res.state;
  assert.ok(s.lastScan.byDate.length > 50, "should scan many dates");
  assert.ok(s.lastScan.byDate.every((x) => x.date > "2026-12-05" && x.date <= "2027-06-09"), "date window");
  assert.equal(s.lastGoogle.p, 4200);
  assert.equal(s.lowGoogle.p, 4200);
  let n = notes(mf);
  assert.equal(n.length, 1); assert.match(n[0].title, /開始追蹤/); console.log("notify1:", n[0].title, "|", n[0].message);
  const tpCalls = mf.calls.filter((c) => c.url.includes("travelpayouts")).length;
  console.log("travelpayouts calls:", tpCalls);

  // 同一天排程再跑：不應再用 Google 額度（除非有新低）
  clock = new Date(clock.getTime() + 3 * 3600e3);
  const serpBefore = mf.calls.filter((c) => c.url.includes("search.json")).length;
  await t.runScheduled();
  const serpAfter = mf.calls.filter((c) => c.url.includes("search.json")).length;
  // Aviasales 有比 Google 確認價更便宜的日期 → 最多多查 1 次；同一天再跑就不再查
  assert.ok(serpAfter - serpBefore <= 1, "at most one extra check for a cheaper Aviasales date");
  clock = new Date(clock.getTime() + 1 * 3600e3);
  const serp2 = mf.calls.filter((c) => c.url.includes("search.json")).length;
  await t.runScheduled();
  assert.equal(mf.calls.filter((c) => c.url.includes("search.json")).length, serp2, "no repeat same day");

  // 掃描出現新低 → 觸發 Google 確認 → 若 Google 也新低 → 通知
  mf.state.tpBase = 3000; mf.state.googlePrice = 3600;
  clock = new Date(clock.getTime() + 3 * 3600e3);
  await t.runScheduled();
  n = notes(mf);
  assert.equal(n.length, 2); assert.match(n[1].title, /歷史新低/); assert.equal(n[1].priority, 5);
  console.log("notify2:", n[1].title, "|", n[1].message);

  // 價格回升：不通知
  mf.state.googlePrice = 3900; mf.state.tpBase = 3500;
  clock = new Date("2026-12-06T02:00:00Z");
  await t.runScheduled();
  assert.equal(notes(mf).length, 2, "no alert when price rises");
  const st = await t.getState(r.id);
  assert.equal(st.lowGoogle.p, 3600);
  assert.equal(st.lastGoogle.p, 3900);

  // 目標價
  await t.updateRoute(r.id, { target: 3950 });
  clock = new Date(clock.getTime() + 3 * 3600e3);
  await t.runRoute(r.id, { manual: true });
  const n3 = notes(mf);
  assert.equal(n3.length, 3); assert.match(n3[2].title, /目標價/); console.log("notify3:", n3[2].title);
  // 再跑一次同價：不重複提醒
  await t.runRoute(r.id, { manual: true });
  assert.equal(notes(mf).length, 3, "target alert not repeated");
  const ps = await t.publicState();
  assert.equal(ps.routes.length, 1);
  console.log("budget:", ps.budget);
}

// 2. 來回：停留天數過濾
{
  clock = new Date("2026-12-05T07:00:00Z");
  const store = memStore(); const mf = mockFetch(); const t = mk(store, mf);
  const r = await t.addRoute({ dest: "PRG", trip: "round", stayMin: 3, stayMax: 5, months: 3 });
  const res = await t.runRoute(r.id, { manual: true });
  assert.ok(res.state.lastScan.byDate.length > 0);
  assert.ok(res.state.lastScan.byDate.every((x) => x.returnDate));
  const serp = mf.calls.find((c) => c.url.includes("search.json") && c.url.includes("engine=google_flights&"));
  const su = new URL(serp.url);
  assert.equal(su.searchParams.get("type"), "1"); assert.ok(su.searchParams.get("return_date"));
  assert.equal(su.searchParams.get("arrival_id"), "PRG");
  // 停留 7 天應被過濾
  const t2 = mk(memStore(), mockFetch());
  const r2 = await t2.addRoute({ dest: "PRG", trip: "round", stayMin: 6, stayMax: 9, months: 3 });
  const res2 = await t2.runRoute(r2.id, { manual: true });
  assert.equal(res2.state.lastScan.byDate.length, 0, "stay 4 filtered out by 6-9");
  console.log("round trip ok; fallback log:", res2.log);
}

// 3. Aviasales 沒資料 → 仍用 Google 抽查
{
  const mf = mockFetch({ tpEmpty: true }); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "REK", months: 6 });
  const res = await t.runRoute(r.id, { manual: true });
  assert.equal(res.state.lastGoogle.p, 4200); assert.equal(res.state.lastGoogle.d, "2027-02-10"); assert.ok(mf.calls.some((c) => c.url.includes("google_travel_explore")));
  console.log("empty scan log:", res.log);
}

// 4. 沒有 SerpApi 金鑰 → 用掃描新低通知
{
  const env = { TRAVELPAYOUTS_TOKEN: "t", NTFY_TOPIC: "x" };
  const mf = mockFetch(); const t = mk(memStore(), mf, env);
  const r = await t.addRoute({ dest: "TYO" });
  await t.runRoute(r.id, { manual: true });
  mf.state.tpBase = 2000;
  await t.runRoute(r.id, { manual: true });
  const n = notes(mf);
  assert.equal(n.length, 1); assert.match(n[0].title, /掃到新低/);
  console.log("no-serp mode:", n[0].title);
}

// 5. 輸入檢查
{
  const t = mk(memStore(), mockFetch());
  await assert.rejects(() => t.addRoute({ dest: "XX" }), /機場代碼/);
  await assert.rejects(() => t.addRoute({ origin: "TPE", dest: "TPE" }), /不能一樣/);
  const c = await t.addRoute({ dest: "fuk", destName: "福岡" });
  assert.equal(c.dest.tp, "FUK"); assert.equal(c.dest.name, "福岡");
}

// 6. 排程時間預算：多條航線
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const t = mk(memStore(), mf);
  for (const d of ["PUS", "TYO", "PRG", "REK"]) await t.addRoute({ dest: d });
  const done = await t.runScheduled(28000);
  console.log("scheduled processed:", done.length, "routes");
  assert.ok(done.length >= 1);
}
console.log("\nALL TESTS PASSED");

// 7. 多機場（國家）
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: { name: "紐西蘭", tp: "AKL,CHC,ZQN,WLG", gf: "AKL,CHC,ZQN,WLG" }, trip: "round", stayMin: 3, stayMax: 5, months: 6 });
  const res = await t.runRoute(r.id, { manual: true });
  const tp = mf.calls.filter((c) => c.url.includes("travelpayouts"));
  const dests = new Set(tp.map((c) => new URL(c.url).searchParams.get("destination")));
  assert.deepEqual([...dests].sort(), ["AKL", "CHC", "WLG", "ZQN"]);
  const g = new URL(mf.calls.find((c) => c.url.includes("search.json") && c.url.includes("engine=google_flights&")).url);
  assert.ok(["AKL","CHC","ZQN","WLG"].includes(g.searchParams.get("arrival_id")), "single airport first");
  console.log("multi-airport: tp calls", tp.length, "| log", res.log);
  await assert.rejects(() => t.addRoute({ dest: { name: "x", tp: "AKL,CHC,ZQN,WLG,DUD" } }), /代碼不正確/);
  await assert.rejects(() => t.addRoute({ dest: { name: "x", tp: "TPE,AKL" } }), /不能一樣/);
  const pl = await new Tracker({ store: memStore(), env: () => "", fetchImpl: async () => ({ ok: true, json: async () => [{ type: "city", code: "NCE", name: "Nice", country_name: "France" }] }) }).searchPlaces("nice");
  assert.equal(pl[0].tp, "NCE");
}
console.log("MULTI OK");

// 8. 多機場 Google 查無結果 → 改查單一機場
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const t = mk(memStore(), mf);
  const orig = mf.f;
  const f2 = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/search.json" && (u.searchParams.get("arrival_id") || "").includes(",")) {
      mf.calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ error: "Google Flights hasn't returned any results for this query." }) };
    }
    return orig(url, init);
  };
  const t2 = new Tracker({ store: memStore(), env: (k) => ENV[k], fetchImpl: f2, now: () => clock });
  const r = await t2.addRoute({ dest: { name: "紐西蘭", tp: "AKL,CHC", gf: "AKL,CHC" } });
  // 模擬掃描結果帶 to
  const res = await t2.runRoute(r.id, { manual: true });
  console.log("fallback log:", res.log);
  assert.ok(res.state.lastGoogle && res.state.lastGoogle.p, "should get price after single-airport retry or probe");
}
console.log("FALLBACK OK");

// 9. 資料少 → Google 彈性日期；指定航空公司；額度用完時 Aviasales 新低照樣通知
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch({ tpEmpty: true }); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: { name: "紐西蘭", tp: "AKL,CHC", gf: "AKL,CHC" }, trip: "round", stayMin: 12, stayMax: 16, airlines: ["CX", "nz", "bad!"] });
  assert.deepEqual(r.airlines, ["CX", "NZ"]);
  const res = await t.runRoute(r.id, { manual: true });
  console.log("explore log:", res.log);
  assert.equal(res.state.lastGoogle.p, 4200); assert.equal(res.state.lastGoogle.d, "2027-02-10"); assert.ok(mf.calls.some((c) => c.url.includes("google_travel_explore")));
  const ex = new URL(mf.calls.find((c) => c.url.includes("google_travel_explore")).url);
  assert.equal(ex.searchParams.get("include_airlines"), "CX,NZ"); assert.equal(ex.searchParams.get("travel_duration"), "3");
  // 同一天排程不再重複用彈性日期
  const before = mf.calls.filter((c) => c.url.includes("serpapi.com/search")).length;
  clock = new Date(clock.getTime() + 3 * 3600e3); await t.runScheduled();
  assert.equal(mf.calls.filter((c) => c.url.includes("serpapi.com/search")).length, before);

  // 航空公司過濾掃描結果（mock 都是 BR）
  const mf2 = mockFetch(); const t2 = mk(memStore(), mf2);
  const r2 = await t2.addRoute({ dest: "PUS", airlines: ["CI"] });
  const res2 = await t2.runRoute(r2.id, { manual: true });
  assert.equal(res2.state.lastScan.byDate.length, 0);
  const r3 = await t2.addRoute({ dest: "PUS", airlines: ["BR"] });
  assert.ok((await t2.runRoute(r3.id, { manual: true })).state.lastScan.byDate.length > 50);
  assert.equal(new URL(mf2.calls.filter((c) => c.url.includes("google_flights")).pop().url).searchParams.get("include_airlines"), "BR");

  // 額度用完：例行檢查做不了，但 Aviasales 新低照樣通知
  clock = new Date("2026-12-05T07:00:00Z");
  const mf3 = mockFetch(); const t3 = mk(memStore(), mf3);
  const r4 = await t3.addRoute({ dest: "PUS" });
  await t3.runRoute(r4.id);
  mf3.state.serpLeft = 0; mf3.state.tpBase = 2500;
  clock = new Date("2026-12-06T07:00:00Z");
  const res4 = await t3.runRoute(r4.id);
  const n = notes(mf3);
  assert.match(n[n.length - 1].title, /掃到新低/); console.log("exhausted:", res4.log, "|", n[n.length - 1].title);

  // 月份進度用完時，每天的例行檢查仍會做
  const mf5 = mockFetch({ serpLeft: 20 }); const t5 = mk(memStore(), mf5);
  const r5 = await t5.addRoute({ dest: "PUS" });
  clock = new Date("2026-12-02T07:00:00Z"); // 230/250 已用 > 2 號的進度
  const res5 = await t5.runRoute(r5.id);
  assert.ok(res5.state.lastGoogle, "routine check still runs"); console.log("routine ok:", res5.log);
}
console.log("ROUND2 OK");

// 10. 自訂日期區間
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "PUS", dateFrom: "2027-02-01", dateTo: "2027-02-20" });
  const res = await t.runRoute(r.id, { manual: true });
  assert.ok(res.state.lastScan.byDate.length > 0);
  assert.ok(res.state.lastScan.byDate.every((x) => x.date >= "2027-02-01" && x.date <= "2027-02-20"), "window respected");
  const tpMonths = new Set(mf.calls.filter((c) => c.url.includes("travelpayouts") && !c.url.includes("month-matrix")).map((c) => new URL(c.url).searchParams.get("departure_at")));
  assert.deepEqual([...tpMonths], ["2027-02"]);
  assert.ok(res.state.lastGoogle.d >= "2027-02-01");
  // 改成未來 3 個月（範圍變大）→ 2 月的價格仍然符合，保留
  const u = await t.updateRoute(r.id, { dateFrom: null, dateTo: null, months: 3 });
  assert.equal(u.reset, true); assert.equal(u.dateFrom, null);
  assert.equal((await t.getState(r.id)).lowGoogle.d, "2027-02-05");
  const u2 = await t.updateRoute(r.id, { target: 3000 });
  assert.equal(u2.reset, false);
  await assert.rejects(() => t.addRoute({ dest: "PUS", dateFrom: "2027-03-01", dateTo: "2027-02-01" }), /之後/);
  // 稀疏航線：彈性日期 month 參數 / 區間外結果被擋
  const mf2 = mockFetch({ tpEmpty: true }); const t2 = mk(memStore(), mf2);
  const r2 = await t2.addRoute({ dest: "AKL", trip: "round", stayMin: 12, stayMax: 16, dateFrom: "2027-03-01", dateTo: "2027-03-31" });
  const res2 = await t2.runRoute(r2.id, { manual: true });
  const ex = new URL(mf2.calls.find((c) => c.url.includes("google_travel_explore")).url);
  assert.equal(ex.searchParams.get("month"), "3");
  console.log("window explore log:", res2.log);
  assert.ok(res2.state.lastGoogle.d >= "2027-03-01" && res2.state.lastGoogle.d <= "2027-03-31");
  // 過期區間
  const r3 = await t2.addRoute({ dest: "PUS", dateFrom: "2026-11-01", dateTo: "2026-11-30" });
  const res3 = await t2.runRoute(r3.id, { manual: true });
  console.log("expired:", res3.log);
}
console.log("WINDOW OK");

// 11. 行李
{
  clock = new Date("2026-12-05T07:00:00Z");
  const { parseBaggage } = await import("../lib/core.mjs");
  assert.deepEqual(parseBaggage({ flights: [{ extensions: ["Checked baggage for a fee"] }] }), { checked: "fee", carry: "unknown" });
  assert.deepEqual(parseBaggage({ extensions: ["1 free carry-on", "1 checked bag included"] }), { checked: "included", carry: "included" });
  const mf = mockFetch(); mf.state.bagMode = true; const t = mk(memStore(), mf);
  const a = await t.addRoute({ dest: "PUS" });
  const ra = await t.runRoute(a.id, { manual: true });
  assert.equal(ra.state.lastGoogle.p, 3000); assert.equal(ra.state.lastGoogle.airline, "台灣虎航");
  assert.equal(ra.state.lastGoogle.bag.checked, "fee");
  assert.deepEqual(ra.state.lastGoogle.bagPrices, ["隨身行李 1 件免費", "第 1 件託運：NT$1,200"]);
  const b = await t.addRoute({ dest: "PUS", needBag: true });
  const rb = await t.runRoute(b.id, { manual: true });
  assert.equal(rb.state.lastGoogle.p, 5200); assert.equal(rb.state.lastGoogle.airline, "長榮航空");
  assert.equal(rb.state.lastGoogle.level, ""); assert.equal(rb.state.lastGoogle.cheapestAny.p, 3000);
  assert.equal(ra.state.lastGoogle.level, "low");
  const n = notes(mf); console.log("bag notify:", n[n.length - 1].message);
  assert.match(n[n.length - 1].message, /🧳/);
}
console.log("BAG OK");

// 12. 額度不夠時輪流、排程時間限制、連續失敗通知
{
  const { routineEvery } = await import("../lib/core.mjs");
  assert.equal(routineEvery({ enabled: true, left: 200 }, 2, "2026-12-05"), 1);
  assert.equal(routineEvery({ enabled: true, left: 60 }, 10, "2026-12-05"), 12); // 60*0.8/27=1.78/天，每條每次約 2 次 → 10 條要 12 天一輪
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch({ serpLeft: 30 }); const t = mk(memStore(), mf);
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await t.addRoute({ dest: "PUS" })).id);
  await t.runRoute(ids[0]);                // 30*0.8/27 < 6 → 每 7 天一次
  const s0 = await t.getState(ids[0]);
  assert.ok(s0.lastGoogle, "first routine runs (never checked before)");
  clock = new Date("2026-12-06T07:00:00Z");
  const r2 = await t.runRoute(ids[0]);
  assert.equal(r2.state.lastGoogle.t, s0.lastGoogle.t, "skips next day due to rotation");
  // 排程截止：deadline 已到就不打 Google
  const mf2 = mockFetch(); const t2 = mk(memStore(), mf2);
  const rr = await t2.addRoute({ dest: "PUS" });
  const res = await t2.runRoute(rr.id, { deadline: Date.now() + 5000 });
  assert.equal(mf2.calls.filter((c) => c.url.includes("serpapi.com/search")).length, 0);
  // 連續失敗
  const failFetch = async (url, init) => { if (url.includes("travelpayouts")) return { ok: false, status: 401, json: async () => ({ success: false, error: "Unauthorized" }) }; return mf2.f(url, init); };
  const t3 = new Tracker({ store: memStore(), env: (k) => ({ ...ENV, SERPAPI_KEY: "" })[k], fetchImpl: failFetch, now: () => clock });
  const rf = await t3.addRoute({ dest: "PUS" });
  for (let i = 0; i < 4; i++) await t3.runRoute(rf.id);
  const warn = mf2.calls.filter((c) => c.url.startsWith("https://ntfy.sh")).map((c) => JSON.parse(c.init.body)).filter((n) => /連續 3 次/.test(n.title));
  assert.equal(warn.length, 1); console.log("fail alert:", warn[0].title, "|", warn[0].message.split("\n")[0]);
}
console.log("ROBUST OK");

// 13. 要託運時排除廉航掃描結果；多機場一律先查單一機場
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const orig = mf.f;
  const f2 = async (url, init) => {
    const r = await orig(url, init);
    if (url.includes("travelpayouts")) { const b = await r.json(); const fix = (x) => ({ ...x, airline: (parseInt(x.departure_at.slice(8, 10)) % 4 === 1) ? "IT" : "BR" }); if (Array.isArray(b.data)) b.data = b.data.map(fix); else b.data = Object.fromEntries(Object.entries(b.data).map(([k, v]) => [k, fix(v)])); return { ok: true, status: 200, json: async () => b }; }
    return r;
  };
  const t = new Tracker({ store: memStore(), env: (k) => ENV[k], fetchImpl: f2, now: () => clock });
  const r = await t.addRoute({ dest: "PUS", needBag: true });
  const res = await t.runRoute(r.id, { manual: true });
  assert.ok(res.state.lastScan.byDate.length > 0 && res.state.lastScan.byDate.every((x) => x.airline !== "IT"), "LCC removed");
  const mf3 = mockFetch({ tpEmpty: true }); mf3.state.exploreEmpty = true; const t3 = mk(memStore(), mf3);
  const r3 = await t3.addRoute({ dest: { name: "土耳其", tp: "IST,AYT", gf: "IST,AYT" } });
  await t3.runRoute(r3.id, { manual: true });
  const g = mf3.calls.filter((c) => c.url.includes("engine=google_flights")).map((c) => new URL(c.url).searchParams.get("arrival_id"));
  console.log("multi first query:", g);
  assert.ok(!g[0].includes(","), "single airport first");
}
console.log("BAGFILTER OK");

// 14. month-matrix 加查、Google 日期累積、彈性日期月份輪替
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const orig = mf.f;
  const f2 = async (url, init) => {
    if (url.includes("month-matrix")) {
      mf.calls.push({ url, init });
      const u = new URL(url); const m = u.searchParams.get("month").slice(0, 7);
      return { ok: true, status: 200, json: async () => ({ success: true, data: [2, 4, 6].map((d) => ({ depart_date: `${m}-${String(d).padStart(2, "0")}`, return_date: null, value: 3333, number_of_changes: 0, destination: "PUS" })) }) };
    }
    return orig(url, init);
  };
  const t = new Tracker({ store: memStore(), env: (k) => ENV[k], fetchImpl: f2, now: () => clock });
  const r = await t.addRoute({ dest: "PUS" });
  const res = await t.runRoute(r.id, { manual: true });
  const mm = res.state.lastScan.byDate.filter((x) => x.price === 3333);
  assert.ok(mm.length >= 10, "month-matrix rows merged"); assert.match(mm[0].link, /^https:\/\/www\.aviasales\.com\/search\/TPE\d{4}PUS1$/);
  assert.equal(res.state.gDates.length, 1);
  // 指定航空公司時不用 month-matrix
  const before = mf.calls.filter((c) => c.url.includes("month-matrix")).length;
  const r2 = await t.addRoute({ dest: "PUS", airlines: ["BR"] }); await t.runRoute(r2.id, { manual: true });
  assert.equal(mf.calls.filter((c) => c.url.includes("month-matrix")).length, before);
}
console.log("COVERAGE OK");

// 15. 全球目的地、停留天數提示
{
  clock = new Date("2026-12-05T07:00:00Z");
  const calls = [];
  const fx = async (url, init = {}) => {
    calls.push({ url, init });
    const u = new URL(url);
    const j = (o) => ({ ok: true, status: 200, json: async () => o });
    if (u.pathname === "/v1/prices/cheap") {
      const m = u.searchParams.get("depart_date");
      return j({ success: true, data: {
        BKK: { 0: { price: 3000 + (+m.slice(5)) * 10, airline: "IT", departure_at: m + "-10T08:00:00+08:00", return_at: m + "-14T20:00:00+07:00", transfers: 0 } },
        NRT: { 0: { price: 5000, airline: "BR", departure_at: m + "-12T08:00:00+08:00", return_at: m + "-16T08:00:00+08:00", transfers: 0 } },
      } });
    }
    if (u.host === "serpapi.com" && u.pathname === "/account.json") return j({ total_searches_left: 200 });
    if (u.searchParams.get("engine") === "google_travel_explore") return j({ destinations: [
      { name: "大阪", country: "日本", flight_price: 4100, start_date: "2027-01-08", end_date: "2027-01-12", airline: "樂桃航空", airline_code: "MM", number_of_stops: 0, destination_airport: { code: "KIX" } },
      { name: "曼谷", country: "泰國", flight_price: 3500, start_date: "2027-01-10", end_date: "2027-01-14", airline_code: "BR", destination_airport: { code: "BKK" } },
    ] });
    if (u.host === "ntfy.sh") return j({});
    throw new Error("unexpected " + url);
  };
  const t = new Tracker({ store: memStore(), env: (k) => ENV[k], fetchImpl: fx, now: () => clock });
  const r = await t.addRoute({ dest: { tp: "ANY" }, trip: "round", stayMin: 3, stayMax: 5 });
  assert.equal(r.dest.name, "全球");
  const res = await t.runRoute(r.id, { manual: true });
  console.log("anywhere:", res.log, res.state.anywhere.list.map((x) => [x.code, x.price, x.src]));
  assert.equal(res.state.anywhere.list[0].code, "BKK"); assert.equal(res.state.anywhere.list[0].src, "g");
  const ntf = calls.filter((c) => c.url.startsWith("https://ntfy.sh")).map((c) => JSON.parse(c.init.body));
  assert.match(ntf[0].title, /開始追蹤/);
  // 跌價通知
  const before = ntf.length;
  clock = new Date("2026-12-06T07:00:00Z");
  const fx2 = async (url, init) => { const r = await fx(url, init); const u = new URL(url); if (u.searchParams.get("engine") === "google_travel_explore") return { ok: true, status: 200, json: async () => ({ destinations: [{ name: "曼谷", flight_price: 2900, start_date: "2027-01-10", end_date: "2027-01-14", destination_airport: { code: "BKK" } }] }) }; return r; };
  t.fetch = fx2;
  await t.runRoute(r.id, { manual: true });
  const ntf2 = calls.filter((c) => c.url.startsWith("https://ntfy.sh")).map((c) => JSON.parse(c.init.body));
  assert.ok(ntf2.length > before && /曼谷 跌到/.test(ntf2[ntf2.length - 1].title)); console.log("any drop:", ntf2[ntf2.length - 1].title);
  // 停留天數提示
  const mf = mockFetch(); const t2 = mk(memStore(), mf);
  const r2 = await t2.addRoute({ dest: "PRG", trip: "round", stayMin: 6, stayMax: 9 });
  const res2 = await t2.runRoute(r2.id, { manual: true });
  assert.equal(res2.state.lastScan.stayAlt.stay, 4); console.log("stayAlt:", res2.state.lastScan.stayAlt);
}
console.log("ANYWHERE OK");

// 16. 卡片大字取 3 天內最便宜的 Google 價格
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch({ googlePrice: 3000 }); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "PUS" });
  const a = await t.runRoute(r.id, { manual: true });
  mf.state.googlePrice = 3600;
  const b = await t.runRoute(r.id, { manual: true }); // 第二次會挑今天還沒查過的日期
  assert.notEqual(b.state.lastGoogle.d, a.state.lastGoogle.d);
  assert.equal(b.state.bestGoogle.p, 3000); assert.equal(b.state.bestGoogle.d, a.state.lastGoogle.d);
  clock = new Date("2026-12-09T07:00:00Z"); // 4 天後舊的不算
  mf.state.googlePrice = 3700;
  const c = await t.runRoute(r.id, { manual: true });
  assert.equal(c.state.bestGoogle.p, 3700);
}
console.log("BEST OK");

// 17. 連假模式、人數、建議、全球預算、指定日期查詢
{
  const { adviceFor, holidayWindows } = await import("../lib/core.mjs");
  clock = new Date("2026-12-05T07:00:00Z");
  // 連假：Aviasales mock 每 2 天一筆、停留 4 天 → 春節 2/4–2/10 不會中；清明 4/3–4/6：出發 4/3（單數日）回 4/7 ✗；這裡改用 Google 抽查連假
  const mf = mockFetch(); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "PUS", trip: "round", holidays: "holiday", months: 6 });
  assert.equal(r.holidays, "holiday");
  const hs = holidayWindows(r, "2026-12-05"); console.log("holiday windows:", hs.map((h) => h.name + " " + h.start).join(", "));
  assert.ok(hs.some((h) => h.name === "春節") && !hs.some((h) => h.type === "leave"));
  const res = await t.runRoute(r.id, { manual: true });
  console.log("holiday log:", res.log);
  const gq = mf.calls.filter((c) => c.url.includes("engine=google_flights")).map((c) => new URL(c.url)).pop();
  assert.ok(hs.some((h) => h.start === gq.searchParams.get("outbound_date") && h.end === gq.searchParams.get("return_date")), "google checks a holiday window");
  assert.ok(res.state.lastScan.byDate.every((x) => x.hol), "scan rows match holidays");
  // 人數
  const r2 = await t.addRoute({ dest: "PUS", adults: 2 });
  const res2 = await t.runRoute(r2.id, { manual: true });
  const gq2 = new URL(mf.calls.filter((c) => c.url.includes("engine=google_flights")).pop().url);
  assert.equal(gq2.searchParams.get("adults"), "2");
  assert.ok(res2.state.lastScan.byDate[0].price >= 8000, "aviasales price doubled");
  // 建議
  assert.equal(adviceFor({ p: 5000, d: "2026-12-20", level: "typical" }, "2026-12-05").kind, "buy");
  assert.equal(adviceFor({ p: 5000, d: "2027-05-20", level: "high" }, "2026-12-05").kind, "wait");
  assert.equal(adviceFor({ p: 5000, d: "2027-05-20", level: "typical", trend: { last: 5000, prev: 5600, min: 4800, max: 6000 } }, "2026-12-05").kind, "wait");
  assert.ok(res2.state.lastGoogle.advice && res2.state.lastGoogle.advice.text);
  // 指定日期查詢
  const e = await t.checkDate(r2.id, "2027-02-04", null);
  assert.equal(e.p, 4200); assert.equal(e.hol, "春節");
  // 全球預算
  const mf3 = mockFetch(); const t3 = mk(memStore(), mf3);
  const a = await t3.addRoute({ dest: { tp: "ANY" }, trip: "round", stayMin: 3, stayMax: 5, target: 4200 });
  await t3.runRoute(a.id, { manual: true });
  const n = notes(mf3).filter((x) => /進入預算/.test(x.title));
  console.log("budget:", n.map((x) => x.title));
  assert.equal(n.length, 2); // 曼谷 3500、大阪 4100
  await t3.runRoute(a.id, { manual: true });
  assert.equal(notes(mf3).filter((x) => /進入預算/.test(x.title)).length, 2, "no repeat");
}
console.log("FEATURES OK");

// 18. 收藏／指定日期
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch({ tpEmpty: true }); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "PUS", fixedDate: "2027-01-05", fixedReturn: "2027-01-09" });
  assert.equal(r.trip, "round"); assert.equal(r.stayMin, 4);
  const res = await t.runRoute(r.id, { manual: true });
  const q = new URL(mf.calls.filter((c) => c.url.includes("engine=google_flights")).pop().url);
  assert.equal(q.searchParams.get("outbound_date"), "2027-01-05"); assert.equal(q.searchParams.get("return_date"), "2027-01-09");
  assert.ok(!mf.calls.some((c) => c.url.includes("google_travel_explore")), "no explore for fixed");
  const u = await t.updateRoute(r.id, { target: 3000 });
  assert.deepEqual(u.fixed, { d: "2027-01-05", r: "2027-01-09" }); assert.equal(u.reset, false);
  console.log("fixed log:", res.log);
}
console.log("FIXED OK");

// 19. 分享給朋友：各自的航線和推播
{
  const { createUser, userForKey, listUsers, deleteUser, runScheduledAll } = await import("../lib/core.mjs");
  clock = new Date("2026-12-05T07:00:00Z");
  const store = memStore(); const mf = mockFetch();
  const env = (k) => ({ ...ENV, APP_KEY: "OWNERKEY" })[k];
  const bf = await createUser(store, "男友");
  assert.equal((await userForKey(store, env, "OWNERKEY")).id, "owner");
  assert.equal((await userForKey(store, env, bf.key)).id, bf.id);
  assert.equal(await userForKey(store, env, "nope"), null);
  const me = new Tracker({ store, env, fetchImpl: mf.f, now: () => clock });
  bf.serpKey = "f".repeat(64); // 他自己的金鑰
  const him = new Tracker({ store, env, fetchImpl: mf.f, now: () => clock, user: bf });
  await me.addRoute({ dest: "PUS" });
  const hr = await him.addRoute({ dest: "TYO" });
  assert.equal((await me.getRoutes()).length, 1); assert.equal((await him.getRoutes()).length, 1);
  await assert.rejects(() => me.runRoute(hr.id), /找不到/);
  await him.runRoute(hr.id, { manual: true });
  const n = mf.calls.filter((c) => c.url.startsWith("https://ntfy.sh")).map((c) => JSON.parse(c.init.body));
  assert.equal(n[n.length - 1].topic, bf.topic);
  const done = await runScheduledAll({ store, env, fetchImpl: mf.f, now: () => clock });
  console.log("scheduled all:", done);
  assert.ok(done.some((x) => x.startsWith("owner:")));
  await deleteUser(store, bf.id);
  assert.equal((await listUsers(store)).length, 0);
  assert.equal(await userForKey(store, env, bf.key), null);
}
console.log("SHARE OK");

// 20. 排除廉航、精緻航空
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); mf.state.bagMode = true; const t = mk(memStore(), mf);
  const a = await t.addRoute({ dest: "PUS", excludeLcc: true });
  const ra = await t.runRoute(a.id, { manual: true });
  assert.equal(ra.state.lastGoogle.p, 5200); assert.equal(ra.state.lastGoogle.cheapestAny.p, 3000);
  const b = await t.addRoute({ dest: "PUS", premium: true });
  const rb = await t.runRoute(b.id, { manual: true });
  assert.equal(rb.state.lastGoogle.p, 5200);
  const q = new URL(mf.calls.filter((c) => c.url.includes("engine=google_flights")).pop().url);
  assert.equal(q.searchParams.get("include_airlines"), null); // 精緻航空自己篩，Google 才會給價格判斷
  assert.ok(rb.state.lastScan.byDate.every((x) => x.airline === "BR"));
}
console.log("PREMIUM OK");

// 21. 查前後 2 天
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "PUS", trip: "round", stayMin: 4, stayMax: 4 });
  await t.runRoute(r.id, { manual: true });
  const out = await t.checkNearby(r.id, "2027-01-10", "2027-01-14");
  assert.equal(out.length, 4); assert.deepEqual(out.map((x) => x.d), ["2027-01-08", "2027-01-09", "2027-01-11", "2027-01-12"]);
  assert.equal(out[0].r, "2027-01-12");
  const st = await t.getState(r.id);
  assert.ok(st.gDates.filter((x) => x.how === "手動查詢").length === 4);
}
console.log("NEARBY OK");

// 22. 放寬天數：符合新條件的 Google 價格保留；改篩選條件才清空
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch(); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "PUS", trip: "round", stayMin: 4, stayMax: 4 });
  await t.runRoute(r.id, { manual: true });
  await t.checkNearby(r.id, "2027-01-10", "2027-01-14");
  const before = await t.getState(r.id);
  const n0 = before.gDates.length;
  assert.ok(n0 >= 4 && before.lowGoogle);
  const up = await t.updateRoute(r.id, { stayMin: 3, stayMax: 15 });
  assert.equal(up.reset, true); assert.equal(up.kept, n0);
  const after = await t.getState(r.id);
  assert.equal(after.gDates.length, n0); assert.equal(after.lowGoogle.p, before.lowGoogle.p); assert.ok(after.bestGoogle);
  // 縮成 6–8 天：4 天的價格都不符合，清掉
  const up2 = await t.updateRoute(r.id, { stayMin: 6, stayMax: 8 });
  assert.equal(up2.kept, 0); assert.equal((await t.getState(r.id)).lowGoogle, null);
  // 改成要託運：全部重來
  await t.updateRoute(r.id, { stayMin: 3, stayMax: 15 });
  const up3 = await t.updateRoute(r.id, { needBag: true });
  assert.equal(up3.kept, 0); assert.deepEqual((await t.getState(r.id)).history, []);
}
console.log("KEEP OK");

// 23. Google 日曆：一次拿整個範圍每天的價格，最便宜那天再用 Google Flights 確認
{
  clock = new Date("2026-12-05T07:00:00Z");
  const mf = mockFetch({ cal: true }); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: "PUS", trip: "round", stayMin: 4, stayMax: 6, months: 6 });
  const res = await t.runRoute(r.id, { manual: true });
  const st = res.state;
  assert.ok(st.cal && st.cal.items.length >= 50, "calendar items stored");
  const calls = mf.calls.filter((c) => c.url.includes("google_flights_calendar")).map((c) => new URL(c.url));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].searchParams.get("round_trip_days"), "5"); // 先查中間的天數
  const end0 = calls[0].searchParams.get("date_range_end"), start0 = calls[0].searchParams.get("date_range_start");
  assert.ok((new Date(end0) - new Date(start0)) / 86400000 <= 59, "60-day chunk");
  const cheapDay = st.cal.items.find((x) => x.p === 2950).d;
  const verified = mf.calls.filter((c) => new URL(c.url).searchParams.get("engine") === "google_flights").map((c) => new URL(c.url).searchParams.get("outbound_date"));
  assert.ok(verified.includes(cheapDay), "cheapest calendar day verified");
  console.log("cal log:", res.log);
  // 隔天例行檢查：換停留天數、從上次查到的地方接著查
  clock = new Date("2026-12-06T07:00:00Z");
  await t.runRoute(r.id, { manual: true });
  const c2 = mf.calls.filter((c) => c.url.includes("google_flights_calendar")).map((c) => new URL(c.url));
  assert.equal(c2.length, 2); assert.equal(c2[1].searchParams.get("round_trip_days"), "5"); // 同一天數接著查下一段
  assert.ok(c2[1].searchParams.get("date_range_start") > end0);
  // 要託運：排除廉航
  const r2 = await t.addRoute({ dest: "PUS", trip: "oneway", needBag: true });
  await t.runRoute(r2.id, { manual: true });
  const c3 = new URL(mf.calls.filter((c) => c.url.includes("google_flights_calendar")).pop().url);
  assert.ok(c3.searchParams.get("exclude_airlines").includes("IT")); assert.equal(c3.searchParams.get("type"), "2");
}
console.log("CAL OK");

// 24. 從全球追蹤：帶入 Google 價格、首爾城市代碼換成機場
{
  clock = new Date("2026-12-07T02:00:00Z");
  const mf = mockFetch({ cal: true }); const t = mk(memStore(), mf);
  const r = await t.addRoute({ dest: { name: "首爾", tp: "SEL", gf: "SEL" }, trip: "round", stayMin: 6, stayMax: 8,
    seed: { src: "g", price: 6209, date: "2027-05-10", returnDate: "2027-05-16", airline: "台灣虎航", url: "https://www.google.com/travel/flights?x" } });
  assert.equal(r.dest.gf, "ICN,GMP"); assert.equal(r.seeded, true);
  const st = await t.getState(r.id);
  assert.equal(st.bestGoogle.p, 6209); assert.equal(st.lowGoogle.p, 6209); assert.equal(st.gDates.length, 1);
  const n0 = mf.calls.length;
  assert.equal(n0, 0, "no queries when seeded");
  // 參考價不帶入
  const r2 = await t.addRoute({ dest: "PUS", seed: { src: "a", price: 3000, date: "2027-01-10" } });
  assert.ok(!r2.seeded);
}
console.log("SEED OK");

// 25. 金鑰：朋友用自己的、擁有者主要用完換備用
{
  clock = new Date("2026-12-07T03:00:00Z");
  const { createUser, listUsers } = await import("../lib/core.mjs");
  const mf = mockFetch({ cal: true });
  const acct = { main: 0, backup: 120, friend: 250 };
  const base = mf.f;
  const f = async (url, o) => {
    const u = new URL(url);
    if (u.pathname === "/account.json") {
      const k = u.searchParams.get("api_key");
      const name = k === "k" ? "main" : k.startsWith("b") ? "backup" : k.startsWith("f") ? "friend" : null;
      if (!name) return new Response(JSON.stringify({ error: "Invalid API key." }));
      return new Response(JSON.stringify({ searches_per_month: 250, total_searches_left: acct[name] }));
    }
    return base(url, o);
  };
  const store = memStore();
  const owner = new Tracker({ store, env: (k) => ENV[k], fetchImpl: f, now: () => clock });
  await owner.setKey("b".repeat(64));
  const b1 = await owner.serpBudget();
  assert.equal(b1.keyNo, 2); assert.equal(b1.left, 120);
  await assert.rejects(owner.setKey("c".repeat(64)), /無效/);
  const u = await createUser(store, "男友");
  const friend = new Tracker({ store, env: (k) => ENV[k], fetchImpl: f, now: () => clock, user: u });
  assert.equal((await friend.serpBudget()).enabled, false, "friend without key: no Google");
  await friend.setKey("f".repeat(64));
  const fu = (await listUsers(store)).find((x) => x.id === u.id);
  const friend2 = new Tracker({ store, env: (k) => ENV[k], fetchImpl: f, now: () => clock, user: fu });
  assert.equal((await friend2.serpBudget()).left, 250);
  assert.equal(await friend2.serpKey(), "f".repeat(64));
  // 移除備用（只給後 4 碼）
  await owner.setKey("••••bbbb", { remove: true });
  owner._key = undefined;
  assert.deepEqual((await owner.keyInfo()).backups, []);
}
console.log("KEYS OK");

// 26. 日曆找到最便宜日期但沒時間細查 → 下一輪自動補查
{
  clock = new Date("2026-12-07T04:00:00Z");
  const mf = mockFetch({ cal: true });
  const slow = { f: async (url, o) => { if (url.includes("google_flights_calendar")) await new Promise((r) => setTimeout(r, 4500)); return mf.f(url, o); } };
  const t = new Tracker({ store: memStore(), env: (k) => ENV[k], fetchImpl: slow.f, now: () => clock });
  const r = await t.addRoute({ dest: "PUS", trip: "round", stayMin: 4, stayMax: 6 });
  // 時限很緊：日曆有做（4.5 秒）、細查來不及
  const res = await t.runRoute(r.id, { manual: true, deadline: Date.now() + 14000 });
  const st = res.state;
  assert.ok(st.cal.items.length > 0);
  assert.ok(st.calPending, "pending detail check recorded");
  // 下一輪排程：補查那天
  clock = new Date("2026-12-07T04:20:00Z");
  const before = mf.calls.filter((c) => c.url.includes("engine=google_flights&")).length;
  await t.runScheduled();
  const vs = mf.calls.filter((c) => c.url.includes("engine=google_flights&")).slice(before).map((c) => new URL(c.url).searchParams.get("outbound_date"));
  assert.ok(vs.includes(st.calPending.d), "follow-up verifies pending date");
  const st2 = await t.getState(r.id);
  assert.equal(st2.calPending, null); assert.ok(st2.lastGoogle);
}
console.log("PENDING OK");
