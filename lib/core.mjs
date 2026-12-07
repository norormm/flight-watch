// 機票最低價追蹤：核心邏輯
import { AIRLINE_ZH } from "./airlines.mjs";
import { HOLIDAYS } from "./holidays.mjs";
// 兩層資料：Aviasales 快取（掃全部日期，免費）→ Google Flights 即時價（SerpApi，確認最便宜的日期）

// Aviasales 的城市代碼 Google 不認得，換成機場
export const CITY_AIRPORTS = { SEL: "ICN,GMP", TYO: "NRT,HND", OSA: "KIX,ITM", NYC: "JFK,EWR", LON: "LHR,LGW", PAR: "CDG,ORY", ROM: "FCO", MIL: "MXP,LIN", JKT: "CGK", BJS: "PEK,PKX", STO: "ARN", MOW: "SVO,DME", WAS: "IAD,DCA", CHI: "ORD", YTO: "YYZ", BUE: "EZE", SAO: "GRU", RIO: "GIG", SPK: "CTS", YMQ: "YUL", REK: "KEF", BUH: "OTP", OSL: "OSL", NGO: "NGO" };
export const fixGf = (gf) => [...new Set(String(gf || "").split(",").flatMap((c) => (CITY_AIRPORTS[c] && CITY_AIRPORTS[c] !== c ? CITY_AIRPORTS[c].split(",") : [c])))].join(",");
export const PRESETS = [
  { key: "PUS", name: "釜山", tp: "PUS", gf: "PUS" },
  { key: "TYO", name: "東京", tp: "TYO", gf: "NRT,HND" },
  { key: "OSA", name: "大阪", tp: "OSA", gf: "KIX" },
  { key: "SEL", name: "首爾", tp: "SEL", gf: "ICN,GMP" },
  { key: "PRG", name: "布拉格", tp: "PRG", gf: "PRG" },
  { key: "REK", name: "冰島（雷克雅維克）", tp: "REK", gf: "KEF" },
];

export const ORIGINS = [
  { key: "TPE", name: "桃園", tp: "TPE", gf: "TPE" },
  { key: "TSA", name: "松山", tp: "TSA", gf: "TSA" },
  { key: "KHH", name: "高雄", tp: "KHH", gf: "KHH" },
];

const TZ = "Asia/Taipei";
const SCAN_INTERVAL_MS = 3 * 60 * 60 * 1000; // 每條航線至少 3 小時掃一次
const HISTORY_CAP = 3000;
const FETCH_TIMEOUT_MS = 9000;

// ---------- 日期工具（台灣時間） ----------
export function taipeiDay(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
export function addDays(day, n) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(a, b) {
  return Math.round((new Date(b.slice(0, 10) + "T00:00:00Z") - new Date(a.slice(0, 10) + "T00:00:00Z")) / 86400000);
}
function addMonths(ym, n) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

// 追蹤的出發日期區間：自訂區間優先，否則「未來 N 個月」
export function routeWindow(route, today) {
  const tomorrow = addDays(today, 1);
  const maxLast = addDays(today, 366);
  if (route.dateFrom && route.dateTo) {
    const first = route.dateFrom > tomorrow ? route.dateFrom : tomorrow;
    const last = route.dateTo < maxLast ? route.dateTo : maxLast;
    return { first, last, empty: first > last };
  }
  return { first: tomorrow, last: addDays(today, route.months * 31), empty: false };
}

// ---------- 主類別 ----------
export class Tracker {
  constructor({ store, env, fetchImpl, now, siteUrl, user, activeTotal }) {
    this.store = store;
    this.env = (k) => (env(k) || "").trim();
    this.fetch = fetchImpl || fetch;
    this.now = now || (() => new Date());
    this.siteUrl = siteUrl || "";
    // 使用者：owner 是你自己（資料沿用原本的 key）；其他人用自己的航線清單和推播頻道
    this.user = user || { id: "owner" };
    this.activeTotal = activeTotal || null; // 所有使用者的航線總數（Google 額度大家共用）
  }
  get routesKey() { return this.user.id === "owner" ? "routes" : `routes:${this.user.id}`; }
  get usagePrefix() { return this.user.id === "owner" ? "usage/" : `usage-${this.user.id}/`; }

  // ----- 儲存 -----
  async getRoutes() {
    return (await this.store.get(this.routesKey, { type: "json", consistency: "strong" })) || [];
  }
  async saveRoutes(routes) {
    await this.store.setJSON(this.routesKey, routes);
  }
  async getState(id) {
    return (await this.store.get(`route/${id}`, { type: "json", consistency: "strong" })) || { history: [] };
  }
  async saveState(id, s) {
    if (s.history.length > HISTORY_CAP) s.history = s.history.slice(-HISTORY_CAP);
    await this.store.setJSON(`route/${id}`, s);
  }

  async addRoute(input) {
    const route = normalizeRoute(input);
    const routes = await this.getRoutes();
    routes.push(route);
    await this.saveRoutes(routes);
    // 從「全球」追蹤：把那邊已經查到的 Google 價格直接帶過來，不用再查一次
    const sd = input.seed;
    if (sd && sd.src === "g" && sd.price > 0 && /^\d{4}-\d{2}-\d{2}$/.test(sd.date || "")) {
      const t = new Date(this.now()).toISOString(), today = taipeiDay(this.now());
      const g = { t, p: Math.round(sd.price), d: sd.date, r: sd.returnDate || null, level: "", typical: null, airline: String(sd.airline || "").slice(0, 60),
        stops: sd.stops ?? null, url: typeof sd.url === "string" && sd.url.startsWith("https://") ? sd.url : "", to: route.dest.gf.split(",")[0], how: "從全球帶入" };
      g.advice = adviceFor({ p: g.p, d: g.d, level: "", trend: null }, today);
      await this.saveState(route.id, { history: [{ t, k: "g", p: g.p, d: g.d, r: g.r, l: "" }], gDates: [g], lastGoogle: g, bestGoogle: g,
        lowGoogle: { p: g.p, d: g.d, r: g.r, t, url: g.url }, lastRunAt: t, lastLog: [`從全球帶入 Google 價格 NT$${fmt(g.p)}（${g.d}）`] });
      route.seeded = true;
    }
    return route;
  }
  async updateRoute(id, patch) {
    const routes = await this.getRoutes();
    const i = routes.findIndex((r) => r.id === id);
    if (i < 0) throw new HttpError(404, "找不到這條航線");
    const base = { ...routes[i] };
    if (base.fixed && patch.fixedDate === undefined) { base.fixedDate = base.fixed.d; base.fixedReturn = base.fixed.r; }
    const merged = normalizeRoute({ ...base, ...patch, id });
    merged.createdAt = routes[i].createdAt;
    // 搜尋條件改了，舊的歷史最低就不能比，重新開始記錄
    const keyOf = (r) => JSON.stringify([r.trip, r.stayMin, r.stayMax, r.months, r.dateFrom, r.dateTo, r.direct, r.airlines, r.needBag, r.adults, r.holidays, r.fixed, r.excludeLcc, r.premium]);
    const prev = routes[i];
    const changed = keyOf(merged) !== keyOf(prev);
    routes[i] = merged;
    await this.saveRoutes(routes);
    let kept = 0;
    if (changed) {
      // 只改日期範圍或停留天數（篩選條件沒變）：之前 Google 查到、仍然符合新條件的價格保留，不用從零開始
      const filt = (r) => JSON.stringify([r.trip, r.direct, r.airlines, r.needBag, r.adults, r.holidays, r.excludeLcc, r.premium, !!r.fixed]);
      const old = filt(merged) === filt(prev) ? await this.getState(id) : null;
      if (old) {
        const win = routeWindow(merged, taipeiDay(this.now()));
        const fits = (d, r) => d && d >= win.first && d <= win.last && (merged.trip !== "round" || (r && (() => { const n = daysBetween(d, r); return merged.fixed ? (d === merged.fixed.d && r === merged.fixed.r) : n >= merged.stayMin && n <= merged.stayMax; })()));
        const gDates = (old.gDates || []).filter((x) => fits(x.d, x.r));
        const history = (old.history || []).filter((x) => x.k === "g" && fits(x.d, x.r));
        const lowE = history.length ? history.reduce((m, x) => (x.p < m.p ? x : m)) : null;
        const lowGoogle = old.lowGoogle && fits(old.lowGoogle.d, old.lowGoogle.r) ? old.lowGoogle
          : lowE ? { p: lowE.p, d: lowE.d, r: lowE.r, t: lowE.t } : null;
        kept = gDates.length;
        const nowMs = this.now().getTime();
        const fresh = gDates.filter((x) => nowMs - new Date(x.t).getTime() < 3 * 86400000);
        const bestGoogle = fresh.length ? fresh.reduce((m, x) => (x.p < m.p ? x : m)) : null;
        const cal = old.cal ? { items: (old.cal.items || []).filter((x) => calItemFits(merged, x, taipeiDay(this.now()))), idx: 0, t: null } : undefined;
        await this.saveState(id, { history, gDates, lowGoogle, bestGoogle, cal, lastGoogle: old.lastGoogle && fits(old.lastGoogle.d, old.lastGoogle.r) ? old.lastGoogle : null, lastRoutineDay: old.lastRoutineDay || null });
      } else {
        await this.store.delete(`route/${id}`);
      }
    }
    return { ...merged, reset: changed, kept };
  }
  async deleteRoute(id) {
    const routes = (await this.getRoutes()).filter((r) => r.id !== id);
    await this.saveRoutes(routes);
    await this.store.delete(`route/${id}`);
  }

  // ----- 第一層：Aviasales 掃描 -----
  async tpGet(path, params) {
    const token = this.env("TRAVELPAYOUTS_TOKEN");
    const u = new URL("https://api.travelpayouts.com" + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    const res = await timedFetch(this.fetch, u.toString(), { headers: { "X-Access-Token": token, "Accept-Encoding": "gzip" } });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.success === false) {
      throw new Error(`Aviasales ${res.status}${body && body.error ? "：" + body.error : ""}`);
    }
    return body;
  }

  async scan(route, { stopAt = null } = {}) {
    if (!this.env("TRAVELPAYOUTS_TOKEN")) return { byDate: [], errors: ["尚未設定 Aviasales 金鑰"], calls: 0 };
    const today = taipeiDay(this.now());
    const { first, last, empty } = routeWindow(route, today);
    if (empty) return { byDate: [], errors: ["設定的出發日期區間已經過了，請按 ⋯ 修改"], calls: 0 };
    const months = [];
    for (let ym = first.slice(0, 7); ym <= last.slice(0, 7); ym = addMonths(ym, 1)) months.push(ym);
    const markets = (this.env("TP_MARKETS") || "ru,us").split(",").map((s) => s.trim()).filter(Boolean);

    const jobs = [];
    const dests = route.dest.tp.split(",").filter(Boolean);
    if (dests.length > 1) markets.splice(1); // 多機場時只查一個市場，避免一次發太多請求
    for (const destination of dests) for (const market of markets) {
      for (const ym of months) {
        const base = { origin: route.origin.tp, destination, currency: "twd", market, direct: route.direct ? "true" : "false" };
        if (route.trip === "oneway") {
          jobs.push(() =>
            this.tpGet("/aviasales/v3/grouped_prices", { ...base, departure_at: ym, group_by: "departure_at" }).then((b) =>
              Object.values(b.data || {}).map((x) => ({ ...x, _market: market }))
            )
          );
        } else {
          for (const rym of [ym, addMonths(ym, 1)]) {
            jobs.push(() =>
              this.tpGet("/aviasales/v3/prices_for_dates", {
                ...base, departure_at: ym, return_at: rym, one_way: "false", sorting: "price", limit: 1000, page: 1,
              }).then((b) => (b.data || []).map((x) => ({ ...x, _market: market })))
            );
          }
        }
      }
    }
    // 加查 month-matrix（show_to_affiliates=false 會回傳所有人的搜尋紀錄，資料比較多）；
    // 它沒有航空公司欄位，所以指定航空公司或要託運時不用
    const weeksOk = (w) => w * 7 >= route.stayMin - 1 && w * 7 <= route.stayMax + 1;
    const weeks = route.trip === "round" ? [1, 2, 3].find(weeksOk) : null;
    if (!(route.airlines && route.airlines.length) && !route.needBag && (route.trip === "oneway" || weeks)) {
      for (const destination of dests) for (const ym of months) {
        jobs.push(() => this.tpGet("/v2/prices/month-matrix", {
          origin: route.origin.tp, destination, currency: "twd", market: markets[0], month: ym + "-01", show_to_affiliates: "false", limit: 31,
          one_way: route.trip === "oneway" ? "true" : "false", trip_duration: weeks || undefined,
        }).then((b) => (b.data || []).filter((x) => !route.direct || x.number_of_changes === 0).map((x) => ({
          departure_at: x.depart_date, return_at: route.trip === "round" ? x.return_date : null, price: x.value,
          transfers: x.number_of_changes, destination: x.destination || destination, _market: "matrix",
          link: aviasalesPath(route.origin.tp, destination, x.depart_date, route.trip === "round" ? x.return_date : null),
        }))));
      }
    }
    const results = (await runPool(jobs, 12, stopAt)).filter(Boolean); // 排程快沒時間時，沒開始的請求就略過
    const errors = [];
    const best = new Map();
    let stayAlt = null;
    const hols = holidayWindows(route, today);
    for (const r of results) {
      if (r.status === "rejected") { errors.push(String(r.reason && r.reason.message || r.reason)); continue; }
      for (const x of r.value) {
        if (!x || !x.departure_at || !(x.price > 0)) continue;
        if (route.airlines && route.airlines.length && !route.airlines.includes(String(x.airline || "").toUpperCase())) continue;
        if (!airlineOk(route, String(x.airline || "").toUpperCase())) continue; // 排除廉航／只看精緻航空／要託運
        const d = x.departure_at.slice(0, 10);
        if (d < first || d > last) continue;
        let rd = null;
        let hol = null;
        if (route.holidays && route.holidays !== "off") {
          // 連假模式：出發日要在連假第一天或前一天，回程在連假最後一天或前一天（不看停留天數）
          rd = route.trip === "round" ? (x.return_at ? x.return_at.slice(0, 10) : null) : null;
          if (route.trip === "round" && !rd) continue;
          hol = matchHoliday(hols, d, rd);
          if (!hol) continue;
        } else if (route.trip === "round") {
          if (!x.return_at) continue;
          rd = x.return_at.slice(0, 10);
          const stay = daysBetween(d, rd);
          if (stay < route.stayMin || stay > route.stayMax) {
            // 記下因為停留天數被篩掉、但更便宜的票，提示你要不要放寬
            if (stay >= 1 && stay <= 30 && (!stayAlt || x.price < stayAlt.price)) stayAlt = { date: d, returnDate: rd, stay, price: Math.round(x.price), airline: x.airline || "" };
            continue;
          }
        }
        const cur = best.get(d);
        if (!cur || x.price * (route.adults || 1) < cur.price) {
          best.set(d, {
            date: d, returnDate: rd, price: Math.round(x.price) * (route.adults || 1), airline: x.airline || "", to: x.destination_airport || x.destination || "", hol: hol ? hol.name : null,
            transfers: x.transfers ?? null, link: x.link ? (x.link.startsWith("http") ? x.link : "https://www.aviasales.com" + x.link) : "", market: x._market,
          });
        }
      }
    }
    const byDate = [...best.values()].sort((a, b) => a.date.localeCompare(b.date));
    // 全部失敗才回報錯誤；部分失敗屬正常（某些月份沒資料）
    const allFailed = results.length > 0 && errors.length === results.length;
    return { byDate, errors: allFailed ? [...new Set(errors)].slice(0, 3) : [], calls: results.length, stayAlt };
  }

  // ----- 第二層：Google Flights 即時價 -----
  // Google 額度以「月」計算：自動檢查按月份進度累積可用次數（沒用完會留到後面），
  // 手動「立即檢查」只要本月還有剩就能用
  // SerpApi 金鑰：朋友只用自己的（額度和你完全分開）；你自己的主要金鑰用完會自動換備用金鑰
  async serpKeys() {
    if (this.user.id !== "owner") return this.user.serpKey ? [this.user.serpKey] : [];
    const backup = (await this.store.get("keys/owner", { type: "json", consistency: "strong" })) || {};
    return [this.env("SERPAPI_KEY"), this.env("SERPAPI_KEY_2"), ...(backup.list || [])].filter(Boolean).filter((k, i, a) => a.indexOf(k) === i);
  }
  async accountOf(key) {
    this._acct = this._acct || {};
    if (this._acct[key] && Date.now() - this._acct[key].at < 5 * 60000) return this._acct[key].a;
    try {
      const res = await timedFetch(this.fetch, `https://serpapi.com/account.json?api_key=${encodeURIComponent(key)}`);
      const a = await res.json();
      if (a && !a.error) { this._acct[key] = { at: Date.now(), a }; return a; }
      return { error: a && a.error ? a.error : "查不到帳號" };
    } catch (e) { return null; }
  }
  // 目前要用的金鑰：第一把還有額度的；查不到帳號資訊就用第一把
  async serpKey() {
    if (this._key !== undefined) return this._key;
    const keys = await this.serpKeys();
    this._keyIdx = 0;
    for (let i = 0; i < keys.length; i++) {
      const a = await this.accountOf(keys[i]);
      const left = a && !a.error ? (a.total_searches_left ?? a.plan_searches_left ?? null) : null;
      if (left === null || left > 0) { this._keyIdx = i; return (this._key = keys[i]); }
    }
    this._keyIdx = Math.max(0, keys.length - 1);
    return (this._key = keys[keys.length - 1] || "");
  }
  async serpBudget() {
    const key = await this.serpKey();
    const today = taipeiDay(this.now());
    const localMonthUsed = (await this.store.get(`${this.usagePrefix}${today.slice(0, 7)}`, { type: "json", consistency: "strong" })) || 0;
    let total = Number(this.env("SERP_MONTHLY") || 250);
    if (!key) return { enabled: false, total, used: 0, left: 0, autoAllowed: false };
    let left = null;
    const a = await this.accountOf(key);
    if (a && !a.error) {
      if (a.searches_per_month > 0) total = a.searches_per_month;
      left = a.total_searches_left ?? a.plan_searches_left ?? null;
    }
    if (left === null) left = Math.max(0, total - localMonthUsed);
    const used = Math.max(0, total - left);
    const [y, m, d] = today.split("-").map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    // 剩下的額度平均分到月底每一天（留 10% 給手動）；今天還沒用完今天的份，自動加查就可以做
    const daysLeft = daysInMonth - d + 1;
    const perDay = Math.max(1, Math.floor((left * 0.9) / daysLeft));
    const todayUsed = (await this.store.get(`${this.usagePrefix}${today}`, { type: "json", consistency: "strong" })) || 0;
    const autoCap = used - todayUsed + perDay;
    const keys = await this.serpKeys();
    return { enabled: true, total, used, left, autoCap, perDay, todayUsed, autoAllowed: left > 0 && todayUsed < perDay, keyNo: (this._keyIdx || 0) + 1, keyCount: keys.length };
  }
  async bumpUsage() {
    const today = taipeiDay(this.now());
    for (const k of [`${this.usagePrefix}${today}`, `${this.usagePrefix}${today.slice(0, 7)}`]) {
      const n = (await this.store.get(k, { type: "json", consistency: "strong" })) || 0;
      await this.store.setJSON(k, n + 1);
    }
  }

  async verify(route, date, returnDate, { timeout = 13000 } = {}) {
    const key = await this.serpKey();
    const u = new URL("https://serpapi.com/search.json");
    // hl=en：行李說明是英文，才能判讀；航空公司名稱再用代碼換成中文
    const p = {
      engine: "google_flights", departure_id: route.origin.gf, arrival_id: route.dest.gf, outbound_date: date,
      type: route.trip === "round" ? "1" : "2", currency: "TWD", hl: "en", gl: "tw", adults: String(route.adults || 1), api_key: key,
    };
    if (route.trip === "round") p.return_date = returnDate;
    if (route.direct) p.stops = "1";
    // 指定航空公司時才請 Google 過濾；精緻航空在這裡自己篩，這樣 Google 才會給「偏低／一般」的判斷
    if (route.airlines && route.airlines.length) p.include_airlines = route.airlines.join(",");
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    await this.bumpUsage();
    const res = await timedFetch(this.fetch, u.toString(), {}, timeout);
    const data = await res.json().catch(() => ({}));
    if (data.error) {
      if (/result/i.test(data.error)) return { price: null, date, returnDate, note: "Google 查無航班" };
      throw new Error("Google Flights：" + data.error);
    }
    const options = [...(data.best_flights || []), ...(data.other_flights || [])].filter((o) => o && o.price > 0)
      .map((o) => ({ ...o, _bag: parseBaggage(o) }));
    // 診斷紀錄：看 Google 有沒有給價格判斷和行李說明（只記摘要）
    try {
      console.log("[gf]", JSON.stringify({
        to: p.arrival_id, d: date, n: options.length, insights: !!data.price_insights, level: (data.price_insights || {}).price_level || null,
        typ: (data.price_insights || {}).typical_price_range || null,
        ext: [...new Set(options.slice(0, 6).flatMap((o) => [...(o.extensions || []), ...(o.flights || []).flatMap((f) => f.extensions || [])]))].slice(0, 12),
        token: options.slice(0, 3).map((o) => (o.booking_token ? "b" : o.departure_token ? "d" : "-")).join(""),
      }));
    } catch {}
    const pi = data.price_insights || {};
    const cheapestOf = (list) => list.reduce((m, o) => (!m || o.price < m.price ? o : m), null);
    let top = cheapestOf(options);
    let bagNote = "";
    const filtering = route.needBag || route.excludeLcc || route.premium;
    if (filtering && options.length) {
      // 依設定篩選：要託運（排除標明託運另計和廉航）、排除廉航、只看精緻航空
      const ok = options.filter((o) => {
        const codes = (o.flights || []).map((f) => String(f.flight_number || "").trim().split(/\s+/)[0]).filter(Boolean);
        if (codes.some((c) => !airlineOk(route, c))) return false;
        if (route.needBag && (o._bag.checked === "fee" || o._bag.checked === "fee_likely")) return false;
        return true;
      });
      if (ok.length) top = cheapestOf(ok);
      else { top = null; bagNote = "這天沒有符合篩選條件的票"; }
    }
    const price = top ? top.price : (filtering ? null : pi.lowest_price || null);
    // Google 的「偏低／一般」和一般價是針對這天「最便宜的那張票」；
    // 如果因為要託運而選了比較貴的票，那個判斷就不適用，改顯示和最便宜票的差價
    const anyCheapest = cheapestOf(options);
    const pickedPricier = !!(top && anyCheapest && top.price > anyCheapest.price);
    const hist = Array.isArray(pi.price_history) ? pi.price_history.filter((h) => Array.isArray(h) && h[1] > 0) : [];
    const typ = normalizeRange(pi.typical_price_range);
    return {
      price, date, returnDate,
      level: pickedPricier ? "" : (typ && price && price <= typ[0] * 0.85) ? "very_low" : (pi.price_level || ""),
      cheapestAny: pickedPricier ? { p: anyCheapest.price, airline: airlineNames(anyCheapest.flights) } : null,
      typical: pickedPricier ? null : typ,
      histLow: hist.length ? Math.min(...hist.map((h) => h[1])) : null,
      trend: priceTrend(hist),
      airline: top ? airlineNames(top.flights) : "",
      stops: top && top.flights ? top.flights.length - 1 : null,
      to: top && top.flights && top.flights.length ? (top.flights[top.flights.length - 1].arrival_airport || {}).id || "" : "",
      duration: top ? top.total_duration || null : null,
      bag: top ? top._bag : null,
      bagNote,
      bookingToken: top ? top.booking_token || null : null,
      searchParams: p,
      url: zhLink((data.search_metadata && data.search_metadata.google_flights_url) || googleFlightsLink(route, date, returnDate)),
    };
  }

  // 查這張票的行李費用（多用 1 次 Google 查詢，只在新低／手動檢查時用）
  async baggageDetail(g) {
    if (!g || !g.bookingToken || !g.searchParams) return null;
    const u = new URL("https://serpapi.com/search.json");
    for (const [k, v] of Object.entries({ ...g.searchParams, booking_token: g.bookingToken })) u.searchParams.set(k, v);
    await this.bumpUsage();
    const res = await timedFetch(this.fetch, u.toString(), {}, 13000);
    const data = await res.json().catch(() => ({}));
    const bp = data.baggage_prices;
    if (!bp) return null;
    const lines = Array.isArray(bp) ? bp : Object.values(bp).flat();
    return [...new Set(lines.filter((x) => typeof x === "string"))].slice(0, 6).map(bagLineZh);
  }

  // Google 彈性日期（Travel Explore）：一次找出未來 6 個月內最便宜的出發／回程日期
  // 機場／城市代碼 → 繁體中文名稱（Aviasales 公開資料，第一次下載後存起來）
  async zhNames() {
    if (this._zh) return this._zh;
    const cached = await this.store.get("names-zh-v1", { type: "json" });
    if (cached && cached.t && Date.now() - cached.t < 30 * 86400000) return (this._zh = cached.m);
    const get = async (f) => { const r = await timedFetch(this.fetch, `https://api.travelpayouts.com/data/zh-hant/${f}.json`, {}, 12000); if (!r.ok) throw new Error(`${f} ${r.status}`); return r.json(); };
    const [cities, airports, countries] = await Promise.all([get("cities"), get("airports"), get("countries").catch(() => [])]);
    const cn = Object.fromEntries((countries || []).map((c) => [c.code, c.name]));
    const m = {};
    for (const c of cities || []) if (c.code && c.name) m[c.code] = [c.name, cn[c.country_code] || ""];
    for (const a of airports || []) if (a.code && !m[a.code] && a.city_code && m[a.city_code]) m[a.code] = m[a.city_code];
    if (Object.keys(m).length > 100) await this.store.setJSON("names-zh-v1", { t: Date.now(), m });
    return (this._zh = m);
  }

  // Google Flights 日曆：一次拿到日期範圍內「每一天」的 Google 價格（來回時固定停留天數）
  // 停留天數範圍內每次查一種天數，輪流查完；條件（直飛、航空、廉航、精緻、人數）都交給 Google 篩選
  async calendar(route, s, today) {
    const key = await this.serpKey();
    const win = routeWindow(route, today);
    if (win.empty) return { items: [], note: "日期區間已過" };
    const list = route.dest.gf.split(",");
    const seed = Math.floor(new Date(today + "T00:00:00Z").getTime() / 86400000);
    const arr = list.length > 1 && s.lastGoogle && list.includes(s.lastGoogle.to) && /^[A-Z]{3}$/.test(s.lastGoogle.to) ? s.lastGoogle.to : list[0]; // 主要機場
    void seed;
    s.cal = s.cal || { items: [], idx: 0 };
    // Google 日曆一次最多給約 60 天：把日期範圍切成 60 天一段，每種停留天數都把每段查過一輪
    // 順序：先用中間的天數把整個範圍查完，再換最短、最長，最後其他天數
    const chunks = [];
    for (let d = win.first; d <= win.last; d = addDays(d, 60)) chunks.push(d);
    let lens = [null];
    if (route.trip === "round") {
      const lo = route.stayMin, hi = route.stayMax, mid = Math.round((lo + hi) / 2);
      lens = [...new Set([mid, lo, hi, ...Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)])];
    }
    const tasks = lens.flatMap((len) => chunks.map((c) => [len, c]));
    const [L, from] = tasks[(s.cal.idx || 0) % tasks.length];
    s.cal.idx = ((s.cal.idx || 0) + 1) % tasks.length;
    const end = addDays(from, 59) < win.last ? addDays(from, 59) : win.last;
    const p = {
      engine: "google_flights_calendar", departure_id: route.origin.gf.split(",")[0], arrival_id: arr,
      type: route.trip === "round" ? "1" : "2", date_range_start: from, date_range_end: end,
      currency: "TWD", hl: "zh-TW", gl: "tw", adults: String(route.adults || 1), api_key: key,
    };
    if (L) p.round_trip_days = String(L);
    if (route.direct) p.stops = "1";
    if (route.airlines && route.airlines.length) p.include_airlines = route.airlines.join(",");
    else if (route.premium) p.include_airlines = [...PREMIUM].join(",");
    else if (route.excludeLcc || route.needBag) p.exclude_airlines = [...LCC].join(",");
    const u = new URL("https://serpapi.com/search.json");
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    await this.bumpUsage();
    const res = await timedFetch(this.fetch, u.toString(), {}, 13000);
    const data = await res.json().catch(() => ({}));
    const raw = Array.isArray(data.prices) ? data.prices : [];
    const items = raw.filter((x) => x && x.price > 0 && x.outbound_date && x.outbound_date >= win.first && x.outbound_date <= win.last)
      .map((x) => ({ d: x.outbound_date, r: x.return_date || null, p: Math.round(x.price), to: arr }));
    const dates = raw.map((x) => x && x.outbound_date).filter(Boolean).sort();
    const lastD = dates[dates.length - 1] || null;
    try { console.log("[cal]", JSON.stringify({ to: arr, L, from, end, n: raw.length, ok: items.length, first: dates[0] || null, last: lastD, min: items.length ? Math.min(...items.map((x) => x.p)) : null, err: data.error || null })); } catch {}
    if (data.error && !items.length) return { items: [], L, to: arr, note: /result/i.test(data.error) ? "查無結果" : String(data.error).slice(0, 80) };
    const t = new Date(this.now()).toISOString();
    const keyOf = (x) => `${x.d}|${x.r || ""}|${x.to}`;
    const fresh = new Set(items.map(keyOf));
    s.cal.items = [...(s.cal.items || []).filter((x) => x.d > today && !fresh.has(keyOf(x)) && (this.now().getTime() - new Date(x.t).getTime()) < 14 * 86400000),
      ...items.map((x) => ({ ...x, t }))];
    if (s.cal.items.length > 2500) s.cal.items = s.cal.items.slice(-2500);
    s.cal.t = t;
    const best = items.length ? items.reduce((m, x) => (x.p < m.p ? x : m)) : null;
    return { items, best, L, to: arr, covered: [dates[0] || null, lastD], task: (s.cal.idx || tasks.length), tasks: tasks.length };
  }

  async explore(route, today) {
    const key = await this.serpKey();
    const list = route.dest.gf.split(",");
    const seed = Math.floor(new Date(today + "T00:00:00Z").getTime() / 86400000);
    const arr = list[seed % list.length]; // 多機場時每天輪流
    const win = routeWindow(route, today);
    if (win.empty) return { price: null, note: "日期區間已過" };
    if (win.first > addDays(today, 186)) return { price: null, note: "日期區間超過 6 個月，改用指定日期查詢" };
    const p = {
      engine: "google_travel_explore", departure_id: route.origin.gf.split(",")[0], arrival_id: arr, adults: String(route.adults || 1),
      type: route.trip === "round" ? "1" : "2", month: exploreMonth(win, today, seed), currency: "TWD", hl: "zh-TW", gl: "tw", api_key: key,
    };
    if (route.trip === "round") {
      const mid = (route.stayMin + route.stayMax) / 2;
      p.travel_duration = mid <= 3.5 ? "1" : mid <= 10 ? "2" : "3";
    }
    if (route.direct) p.stops = "1";
    if (route.airlines && route.airlines.length) p.include_airlines = route.airlines.join(",");
    else if (route.premium) p.include_airlines = [...PREMIUM].join(",");
    const u = new URL("https://serpapi.com/search.json");
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    await this.bumpUsage();
    const res = await timedFetch(this.fetch, u.toString(), {}, 13000);
    const data = await res.json().catch(() => ({}));
    if (data.error) return { price: null, note: /result|not available|unsupported/i.test(data.error) ? "這條航線查無結果" : String(data.error).slice(0, 60) };
    const flights = (data.flights || []).filter((f) => f && f.price > 0);
    if (!flights.length || !data.start_date) return { price: null, note: "查無結果" };
    const top = flights.reduce((m, f) => (!m || f.price < m.price ? f : m), null);
    const d = data.start_date, r = route.trip === "round" ? data.end_date || null : null;
    if (d < win.first || d > win.last) return { price: null, note: `Google 找到最便宜的是 ${d}，不在你設定的日期區間內` };
    if (r) {
      const stay = daysBetween(d, r);
      if (stay < route.stayMin - 2 || stay > route.stayMax + 2) return { price: null, note: `最便宜的是停留 ${stay} 天，不符合設定` };
    }
    return {
      price: top.price, date: d, returnDate: r, level: "", typical: null, histLow: null,
      airline: top.airline || "", stops: top.number_of_stops ?? null, duration: top.duration || null,
      to: (top.arrival_airport && top.arrival_airport.id) || arr,
      url: data.google_flights_link || googleFlightsLink({ ...route, dest: { ...route.dest, gf: arr } }, d, r),
    };
  }

  // ----- 英文地名搜尋（中文對照表找不到時使用） -----
  async searchPlaces(term) {
    const q = String(term || "").trim().slice(0, 40);
    if (q.length < 2) return [];
    const u = new URL("https://autocomplete.travelpayouts.com/places2");
    u.searchParams.set("term", q);
    u.searchParams.set("locale", "en");
    u.searchParams.append("types[]", "city");
    u.searchParams.append("types[]", "airport");
    const res = await timedFetch(this.fetch, u.toString());
    const list = await res.json().catch(() => []);
    return (Array.isArray(list) ? list : []).slice(0, 8).map((x) => ({
      name: x.type === "airport" ? `${x.name}（${x.city_name || ""}）` : x.name,
      country: x.country_name || "",
      tp: x.code,
      gf: x.code,
      type: x.type,
    })).filter((x) => /^[A-Z]{3}$/.test(x.tp));
  }

  // ----- 通知 -----
  async notify({ title, message, click, priority = 4, tags = ["airplane"] }) {
    const topic = this.user.id === "owner" ? this.env("NTFY_TOPIC") : this.user.topic;
    if (!topic) return false;
    const body = { topic, title, message, priority, tags };
    if (click) body.click = click;
    if (this.siteUrl) body.actions = [{ action: "view", label: "打開追蹤網站", url: this.siteUrl }];
    const res = await timedFetch(this.fetch, "https://ntfy.sh/", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return res.ok;
  }

  // ----- 檢查一條航線 -----
  async runRoute(id, { manual = false, deadline = null } = {}) {
    if (!deadline) deadline = Date.now() + 28000; // Netlify 一次最多約 30 秒，超過畫面會收不到結果
    this._acct = {}; this._key = undefined; // 每次檢查重新確認額度
    const routes = await this.getRoutes();
    const route = routes.find((r) => r.id === id);
    if (!route) throw new HttpError(404, "找不到這條航線");
    if (route.dest.tp !== "ANY") route.dest = { ...route.dest, gf: fixGf(route.dest.gf) };
    const activeCount = this.activeTotal || Math.max(1, routes.filter((r) => r.active !== false).length);
    // 排程有 30 秒上限：剩不到 16 秒就不再發新的 Google 查詢，留到下一輪
    const hasTime = () => !deadline || Date.now() < deadline - 14000;
    const s = await this.getState(id);
    const nowD = this.now();
    const t = nowD.toISOString();
    const today = taipeiDay(nowD);
    const log = [];
    s.lastRunAt = t;
    s.lastError = "";
    if (route.dest.tp === "ANY") return this.runAnywhere(route, s, { manual, deadline, hasTime, activeCount, today, t, nowD });

    // 1) 掃描所有日期
    // 排程時若 3 小時內剛掃過，就沿用上次的掃描結果，把時間留給 Google 確認
    const scanAge = s.lastScan && s.lastScan.t ? nowD.getTime() - new Date(s.lastScan.t).getTime() : Infinity;
    const reuse = !manual && scanAge < SCAN_INTERVAL_MS - 5 * 60 * 1000 && !(s.lastScan.errors && s.lastScan.errors.length);
    // Google 日曆和 Aviasales 掃描同時進行（兩個都要等網路，一起跑比較快，才有時間做最後的細查）
    let calP = null;
    {
      const b0 = await this.serpBudget();
      if (b0.enabled && b0.left > 0 && (!deadline || Date.now() < deadline - 12000)) {
        const v0 = s.verified && s.verified.day === today ? s.verified : { dates: [], explored: false };
        const every0 = routineEvery(b0, activeCount, today);
        const since0 = s.lastRoutineDay ? daysBetween(s.lastRoutineDay, today) : 99;
        const due0 = v0.dates.length === 0 && !v0.explored && since0 >= every0;
        const calFit0 = !route.fixed && !(route.holidays && route.holidays !== "off");
        const stale0 = !s.cal || !s.cal.t || (nowD.getTime() - new Date(s.cal.t).getTime()) > 6 * 3600000;
        if (calFit0 && !(s.calPause && s.calPause > today) && (due0 || (manual && stale0))) {
          calP = this.calendar(route, s, today).catch((e) => ({ items: [], note: String(e.message || e) }));
        }
      }
    }
    const scan = reuse ? { byDate: s.lastScan.byDate || [], errors: [], calls: 0 } : await this.scan(route, { stopAt: deadline ? deadline - 17000 : null });
    const cheapest = [...scan.byDate].sort((a, b) => a.price - b.price);
    if (!reuse) s.lastScan = { t, byDate: scan.byDate, errors: scan.errors, calls: scan.calls, stayAlt: scan.stayAlt || null };
    let scanNewLow = false;
    if (reuse) {
      log.push(`沿用 ${Math.round(scanAge / 60000)} 分鐘前的掃描結果`);
    } else if (cheapest.length) {
      const c = cheapest[0];
      s.history.push({ t, k: "s", p: c.price, d: c.date, r: c.returnDate });
      if (!s.lowScan || c.price < s.lowScan.p) {
        scanNewLow = !!s.lowScan;
        s.lowScan = { p: c.price, d: c.date, r: c.returnDate, t, link: c.link };
      }
      log.push(`掃描 ${scan.byDate.length} 天，最低 NT$${c.price}（${c.date}）`);
    } else {
      log.push(scan.errors.length ? "掃描失敗：" + scan.errors.join("；") : "Aviasales 沒有符合條件的快取價格，改用 Google 抽查");
    }

    // 2) 用 Google 確認
    const budget = await this.serpBudget();
    let googleOk = false;
    if (budget.enabled) {
      if (!s.verified || s.verified.day !== today) s.verified = { day: today, dates: [], explored: false };
      const sparse = cheapest.length < 10;
      // 額度夠所有航線每天各查一次就天天查；不夠就平均輪流（每 N 天查一次），避免月中就用完
      const every = routineEvery(budget, activeCount, today);
      const daysSince = s.lastRoutineDay ? daysBetween(s.lastRoutineDay, today) : 99;
      const routineDue = s.verified.dates.length === 0 && !s.verified.explored && daysSince >= every;
      const target = pickVerifyTarget(route, s, cheapest, today);
      // 只有 Aviasales 出現「比上次確認時明顯更低」的價格，才多花一次 Google 查詢
      const refScan = s.lastGoogle && s.lastGoogle.scanPrice;
      const gNow = (s.bestGoogle || s.lastGoogle || {}).p;
      // Aviasales 出現比現在 Google 確認價更便宜的日期，也值得馬上用 Google 確認
      const promising = target && target.price && !s.verified.dates.includes(target.date) && s.verified.dates.length < 3 &&
        (scanNewLow || (refScan && target.price < refScan * 0.97) ||
          (gNow && target.price < gNow * 0.99 && !(s.gDates || []).some((x) => x.d === target.date && nowD.getTime() - new Date(x.t).getTime() < 3 * 86400000)));
      // 每條航線每天的例行檢查：本月還有額度就一定會做；額外的加查才受月份進度限制
      const allowed = manual || routineDue ? budget.left > 0 : budget.autoAllowed;
      const notes = [];
      let found = null;
      const got = []; // 這一輪所有 Google 查到的結果，最後取最便宜的

      const pend = s.calPending && !s.verified.dates.includes(s.calPending.d) && s.calPending.d > today && budget.left > 0 ? s.calPending : null;
      const mainRun = allowed && (manual || routineDue || promising);
      if (mainRun || pend) {
        // 上一輪日曆找到最便宜的日期但來不及細查：這輪先補查（算在例行檢查裡）
        if (pend && hasTime() && !(manual && calP)) {
          const one = { ...route, dest: { ...route.dest, gf: pend.to || route.dest.gf.split(",")[0] } };
          const g = await this.verify(one, pend.d, pend.r, { timeout: 10000 }).catch((e) => ({ price: null, note: String(e.message || e) }));
          s.verified.dates.push(pend.d); s.calPending = null;
          if (g.price) { found = { g: { ...g, to: g.to || one.dest.gf }, a: { price: null, gf: one.dest.gf, date: pend.d, returnDate: pend.r }, how: "Google 日曆＋確認" }; got.push(found); }
          else notes.push(`${pend.d}：${g.note || "查不到"}`);
        }
        const canMore = async () => { if (!hasTime()) return false; const b2 = await this.serpBudget(); return b2.left > 0 && (manual || routineDue || b2.autoAllowed); };
        if (routineDue) s.lastRoutineDay = today;
        // 先用 Google 日曆拿到整個日期範圍每一天的價格，再把最便宜的那天用 Google Flights 查航班細節
        const calFit = !route.fixed && !(route.holidays && route.holidays !== "off");
        const calStale = !s.cal || !s.cal.t || (nowD.getTime() - new Date(s.cal.t).getTime()) > 6 * 3600000;
        const calPaused = s.calPause && s.calPause > today; // 日曆查不到的航線，3 天內先不浪費額度
        if (calP || (calFit && !calPaused && (routineDue || (manual && calStale)) && hasTime())) {
          try {
            const c = calP ? await calP : await this.calendar(route, s, today);
            if (c.items.length) {
              s.verified.explored = true; // 有日曆就不用彈性日期
              log.push(`Google 日曆：${c.items.length} 天${c.L ? `（停留 ${c.L} 天）` : ""}，最低 NT$${fmt(c.best.p)}（${c.best.d}）`);
              // 整個範圍最便宜的那天（所有停留天數一起比）
              const pool = (s.cal.items || []).filter((x) => calItemFits(route, x, today));
              const cb = pool.length ? pool.reduce((m, x) => (x.p < m.p ? x : m)) : c.best;
              // 細查通常 2～6 秒：離時限還有 10 秒以上就做
              if (!s.verified.dates.includes(cb.d) && (await this.serpBudget()).left > 0 && (!deadline || Date.now() < deadline - 10000)) {
                const one = { ...route, dest: { ...route.dest, gf: cb.to } };
                const g = await this.verify(one, cb.d, cb.r, { timeout: 9000 }).catch((e) => ({ price: null, note: String(e.message || e) }));
                s.verified.dates.push(cb.d);
                if (g.price) { found = { g: { ...g, to: g.to || cb.to }, a: { price: null, gf: cb.to, date: cb.d, returnDate: cb.r }, how: "Google 日曆＋確認" }; got.push(found); s.calPending = null; }
                else notes.push(`${cb.d}：${g.note || "查不到"}`);
              } else if (!s.verified.dates.includes(cb.d)) {
                s.calPending = { d: cb.d, r: cb.r, to: cb.to, t }; // 下一輪（約 20 分鐘後）自動補查
                notes.push("航班細節（航空公司、行李、價格高低）這次來不及查，20 分鐘內會自動補上");
              }
            } else { notes.push("Google 日曆：" + (c.note || "沒有結果")); s.calPause = addDays(today, 3); }
          } catch (e) { notes.push("Google 日曆：" + String(e.message || e)); }
        }
        // Aviasales 資料少：先用 Google 彈性日期一次找出未來幾個月最便宜的日期
        if (mainRun && sparse && !s.verified.explored && hasTime() && !(route.holidays && route.holidays !== "off") && !route.fixed) {
          try {
            s.verified.explored = true;
            const ex = await this.explore(route, today);
            if (ex && ex.price) {
              found = { g: ex, a: { price: null }, how: "Google 彈性日期" };
              got.push(found);
              // 彈性日期沒有「偏低／一般」和行李資訊：用 Google Flights 單一機場再查那天一次補齊
              if (hasTime() && (await this.serpBudget()).left > 0) {
                const one = ex.to && /^[A-Z]{3}$/.test(ex.to) ? { ...route, dest: { ...route.dest, gf: ex.to } } : route;
                const g2 = await this.verify(one, ex.date, ex.returnDate).catch(() => null);
                if (g2 && g2.price) { found = { g: { ...g2, to: g2.to || ex.to }, a: { price: null, gf: ex.to }, how: "Google 確認" }; got.splice(got.length - 1, 1, found); s.verified.dates.push(ex.date); }
              }
            }
            else notes.push("Google 彈性日期：" + ((ex && ex.note) || "沒有結果"));
          } catch (e) { notes.push("Google 彈性日期：" + String(e.message || e)); }
        }
        // Aviasales 有比彈性日期更便宜的日期，也拿去 Google 確認一次
        if (mainRun && found && target && target.price && target.price < found.g.price && !s.verified.dates.includes(target.date) && (await canMore())) {
          try {
            const gl = route.dest.gf.split(",");
            const one = gl.length > 1 && gl.includes(target.to) ? { ...route, dest: { ...route.dest, gf: target.to } } : route;
            const g3 = await this.verify(one, target.date, target.returnDate);
            s.verified.dates.push(target.date);
            if (g3.price) got.push({ g: g3, a: target, how: "Google 確認" });
          } catch (e) { notes.push(String(e.message || e)); }
        }
        // 再用 Google Flights 查指定日期（多機場查不到就改查單一機場，資料少就換日期抽查）
        if (mainRun && !found && target) {
          const gfList = route.dest.gf.split(",");
          // 多機場時一律先查單一機場（Google 只有單一機場才給偏低／一般）：Aviasales 找到的機場 → 上次最便宜的機場 → 每天輪流
          const seedDay = Math.floor(new Date(today + "T00:00:00Z").getTime() / 86400000);
          const single = gfList.length < 2 ? null
            : gfList.includes(target.to) ? target.to
            : s.lastGoogle && gfList.includes(s.lastGoogle.to) ? s.lastGoogle.to
            : gfList[seedDay % gfList.length];
          const attempts = [{ ...target, gf: single }];
          for (let i = 0; i < attempts.length && i < 3; i++) {
            const a = attempts[i];
            if (!hasTime()) { notes.push("航班細節（航空公司、行李、價格高低）這次來不及查，下次自動檢查會補上"); if (routineDue && i === 0) s.lastRoutineDay = null; break; }
            if ((i > 0 || notes.length) && !(await canMore())) break;
            try {
              const r2 = a.gf ? { ...route, dest: { ...route.dest, gf: a.gf } } : route;
              const g = await this.verify(r2, a.date, a.returnDate);
              if (!s.verified.dates.includes(a.date)) s.verified.dates.push(a.date);
              if (g.price) { found = { g, a, how: "Google 確認" }; got.push(found); break; }
              notes.push(`${a.date}${a.gf ? "（" + a.gf + "）" : ""}：${g.note}`);
              if (i === 0 && route.dest.gf.includes(",")) {
                const list = route.dest.gf.split(",");
                attempts.push({ ...a, gf: a.gf ? null : (list.includes(a.to) ? a.to : list[0]) });
              } else if (sparse) {
                const alt = probeDate(route, today, s.verified.dates);
                if (alt) attempts.push({ ...alt, gf: null });
              }
            } catch (e) {
              s.lastError = String(e.message || e);
              notes.push(s.lastError);
              break;
            }
          }
        }
        if (got.length) found = got.reduce((m, x) => (x.g.price < m.g.price ? x : m));
        if (found) {
          const { g, a, how } = found;
          // 記下 Google 查過的每個日期（長條圖的藍色），日子久了資料就越來越完整
          s.gDates = (s.gDates || []).filter((x) => x.d > today && !got.some((o) => o.g.date === x.d) && (nowD.getTime() - new Date(x.t).getTime()) < 21 * 86400000);
          for (const o of got) {
            s.gDates.push({ t, p: o.g.price, d: o.g.date, r: o.g.returnDate || null, level: o.g.level || "", typical: o.g.typical || null, airline: o.g.airline || "", stops: o.g.stops ?? null,
              url: o.g.url, to: o.g.to || o.a.gf || "", how: o.how, bag: o.g.bag || null, bagNote: o.g.bagNote || "", cheapestAny: o.g.cheapestAny || null,
              trend: o.g.trend || null, advice: adviceFor({ p: o.g.price, d: o.g.date, level: o.g.level, trend: o.g.trend }, today), hol: o.a.hol || null });
          }
          if (s.gDates.length > 200) s.gDates = s.gDates.slice(-200);
          googleOk = true;
          s.history.push({ t, k: "g", p: g.price, d: g.date, r: g.returnDate, l: g.level });
          // 新低或手動檢查時，多查一次這張票的行李費用
          const willAlert = !s.lowGoogle || g.price < s.lowGoogle.p || (route.target && g.price <= route.target && (!s.targetAlert || g.price < s.targetAlert));
          if ((manual || willAlert) && g.bookingToken && hasTime() && (await this.serpBudget()).left > 0) {
            try { g.bagPrices = await this.baggageDetail(g); } catch { /* 查不到就算了 */ }
          }
          s.lastGoogle = { t, p: g.price, d: g.date, r: g.returnDate, level: g.level, typical: g.typical, histLow: g.histLow, airline: g.airline, stops: g.stops, duration: g.duration, url: g.url, to: g.to || a.gf || "", scanPrice: a.price || null, how, bag: g.bag || null, bagPrices: g.bagPrices || null, bagNote: g.bagNote || "", cheapestAny: g.cheapestAny || null, trend: g.trend || null, advice: adviceFor({ p: g.price, d: g.date, level: g.level, trend: g.trend }, today), hol: a.hol || null };
          if (notes.length) log.push(...notes);
          if (got.length > 1) log.push(`這一輪 Google 查了 ${got.length} 個日期，取最便宜的`);
          log.push(`${how}：${g.date}${g.returnDate ? "～" + g.returnDate : ""} NT$${g.price}${g.level ? "（" + levelZh(g.level) + "）" : ""}`);
          await this.handleAlerts(route, s, g);
        } else if (notes.length) {
          log.push(...notes);
        }
      } else if (!allowed) {
        log.push(budget.left > 0 ? "今天的額外加查先暫停，每天的例行檢查照常" : "本月 Google 查詢額度已用完，改用 Aviasales 價格提醒，下個月自動恢復");
      }
    }
    // Google 沒有確認到時，Aviasales 掃到新低也照樣通知
    if (!googleOk && scanNewLow) {
      const c = cheapest[0];
      await this.notify({
        title: `📉 ${routeTitle(route)} 掃到新低 NT$${fmt(c.price)}`,
        message: `${dateLabel(c.date, c.returnDate)}${c.airline ? "｜" + (AIRLINE_ZH[c.airline] || c.airline) : ""}\nAviasales 快取價，行李是否含在內不確定，訂票前請再確認`,
        click: c.link, priority: 5,
      });
    }
    // 卡片大字：3 天內 Google 確認過、還沒出發、在日期區間內的最便宜價格（不只是最後查的那個）
    {
      const win = routeWindow(route, today);
      const fresh = (s.gDates || []).filter((x) => x.d >= win.first && x.d <= win.last && (nowD.getTime() - new Date(x.t).getTime()) < 3 * 86400000);
      s.bestGoogle = fresh.length ? fresh.reduce((m, x) => (x.p < m.p ? x : m)) : null;
      if (s.bestGoogle && s.lastGoogle && s.bestGoogle.d === s.lastGoogle.d && s.bestGoogle.t === s.lastGoogle.t) s.bestGoogle = { ...s.lastGoogle };
      // 舊資料沒有存「偏低／一般」：從價格紀錄補回來
      if (s.bestGoogle && s.bestGoogle.level === undefined) {
        const h = [...s.history].reverse().find((x) => x.k === "g" && x.d === s.bestGoogle.d && x.p === s.bestGoogle.p && x.l);
        if (h) s.bestGoogle = { ...s.bestGoogle, level: h.l };
      }
    }
    // 連續 3 次出錯就推播提醒，讓你知道系統有狀況（之後同一天不再重複）
    const failed = !!s.lastError || (scan.errors.length && !scan.byDate.length && !googleOk);
    s.failStreak = failed ? (s.failStreak || 0) + 1 : 0;
    if (s.failStreak === 3 && s.failAlertDay !== today) {
      s.failAlertDay = today;
      await this.notify({ title: `⚠️ ${routeTitle(route)} 連續 3 次檢查失敗`, message: (s.lastError || scan.errors[0] || "原因不明") + "\n打開網站看看，或跟 Claude 說", priority: 3, tags: ["warning"] });
    }
    s.lastLog = log;
    try { console.log("[run]", JSON.stringify({ id, dest: route.dest.tp, manual, scanDays: scan.byDate.length, log })); } catch {}
    await this.saveState(id, s);
    return { route, state: s, log };
  }

  async handleAlerts(route, s, g) {
    const prev = s.lowGoogle;
    const lines = [];
    let title = null;
    let priority = 4;
    if (!prev) {
      title = `開始追蹤 ${routeTitle(route)}：NT$${fmt(g.price)}`;
      lines.push(`目前最便宜：${dateLabel(g.date, g.returnDate)}`);
      priority = 3;
    } else if (g.price < prev.p) {
      title = `🎉 歷史新低！${routeTitle(route)} NT$${fmt(g.price)}`;
      lines.push(`${dateLabel(g.date, g.returnDate)}｜比之前最低 NT$${fmt(prev.p)} 便宜 ${fmt(prev.p - g.price)}`);
      priority = 5;
    }
    if (!prev || g.price < prev.p) s.lowGoogle = { p: g.price, d: g.date, r: g.returnDate, t: new Date(this.now()).toISOString(), url: g.url };

    if (route.target && g.price <= route.target && (!s.targetAlert || g.price < s.targetAlert)) {
      s.targetAlert = g.price;
      if (!title) { title = `✅ 達到目標價！${routeTitle(route)} NT$${fmt(g.price)}`; priority = 5; lines.push(dateLabel(g.date, g.returnDate)); }
      else lines.push(`已低於你設定的目標價 NT$${fmt(route.target)}`);
    }
    if (!title) return;
    const extra = [g.airline, g.stops === 0 ? "直飛" : g.stops ? `轉機 ${g.stops} 次` : "", g.level ? `Google：${levelZh(g.level)}` : ""].filter(Boolean).join("｜");
    if (extra) lines.push(extra);
    const bagText = bagSummary(g);
    if (bagText) lines.push("🧳 " + bagText);
    if ((route.adults || 1) > 1) lines.push(`👥 ${route.adults} 人總價`);
    const adv = adviceFor({ p: g.price, d: g.date, level: g.level, trend: g.trend }, taipeiDay(this.now()));
    if (adv) lines.push((adv.kind === "buy" ? "✅ " : adv.kind === "wait" ? "⏳ " : "💡 ") + adv.text);
    await this.notify({ title, message: lines.join("\n"), click: g.url, priority, tags: ["airplane", "moneybag"] });
  }

  // 查附近日期：出發日前後各 2 天（來回的話回程一起平移），每個日期用 1 次 Google 額度
  async checkNearby(id, date, returnDate) {
    const today = taipeiDay(this.now());
    const out = [];
    for (const k of [-2, -1, 1, 2]) {
      const d = addDays(date, k);
      if (d <= today) continue;
      const r = returnDate ? addDays(returnDate, k) : null;
      try { out.push(await this.checkDate(id, d, r)); }
      catch (e) { if (/額度/.test(e.message)) break; out.push({ d, r, p: null, note: String(e.message || e) }); }
    }
    return out;
  }

  // 手動查指定日期（例如某個連假），用 1 次 Google 額度
  async checkDate(id, date, returnDate) {
    const routes = await this.getRoutes();
    const route = routes.find((r) => r.id === id);
    if (!route) throw new HttpError(404, "找不到這條航線");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (returnDate && !/^\d{4}-\d{2}-\d{2}$/.test(returnDate))) throw new HttpError(400, "日期格式不正確");
    if (route.trip === "round" && !returnDate) throw new HttpError(400, "來回票要有回程日期");
    const budget = await this.serpBudget();
    if (!budget.enabled || budget.left <= 0) throw new HttpError(400, "本月 Google 查詢額度已用完");
    const s = await this.getState(id);
    const nowD = this.now(), t = nowD.toISOString(), today = taipeiDay(nowD);
    const gl = route.dest.gf.split(",");
    const one = gl.length > 1 ? { ...route, dest: { ...route.dest, gf: (s.lastGoogle && gl.includes(s.lastGoogle.to)) ? s.lastGoogle.to : gl[0] } } : route;
    const g = await this.verify(one, date, route.trip === "round" ? returnDate : null);
    if (!g.price) return { price: null, note: g.note || "這天查不到航班" };
    const hol = HOLIDAYS.find((h) => h.start === date || addDays(h.start, -1) === date);
    s.gDates = (s.gDates || []).filter((x) => x.d !== date && x.d > today);
    const entry = { t, p: g.price, d: g.date, r: g.returnDate || null, level: g.level || "", typical: g.typical || null, airline: g.airline || "", stops: g.stops ?? null,
      url: g.url, to: g.to || "", how: "手動查詢", bag: g.bag || null, bagNote: g.bagNote || "", cheapestAny: g.cheapestAny || null, trend: g.trend || null,
      advice: adviceFor({ p: g.price, d: g.date, level: g.level, trend: g.trend }, today), hol: hol ? hol.name : null };
    s.gDates.push(entry);
    s.history.push({ t, k: "g", p: g.price, d: g.date, r: g.returnDate, l: g.level });
    await this.handleAlerts(route, s, g);
    const win = routeWindow(route, today);
    const fresh = s.gDates.filter((x) => x.d >= win.first && x.d <= win.last && (nowD.getTime() - new Date(x.t).getTime()) < 3 * 86400000);
    s.bestGoogle = fresh.length ? fresh.reduce((m, x) => (x.p < m.p ? x : m)) : null;
    await this.saveState(id, s);
    return entry;
  }

  // ----- 全球：找出從出發地飛哪裡最便宜 -----
  async runAnywhere(route, s, { manual, hasTime, activeCount, today, t, nowD }) {
    const log = [];
    const win = routeWindow(route, today);
    const byCode = new Map();
    const add = (x) => {
      const cur = byCode.get(x.code);
      // 同一個目的地：Google 的價格比較準，優先；同來源取便宜的
      if (!cur || (x.src === "g" && cur.src !== "g") || (x.src === cur.src && x.price < cur.price)) byCode.set(x.code, x);
    };
    // 1) Aviasales：出發地飛「任何地方」的快取價格（免費）
    const token = this.env("TRAVELPAYOUTS_TOKEN");
    if (token && !win.empty) {
      const months = [];
      for (let ym = win.first.slice(0, 7); ym <= win.last.slice(0, 7) && months.length < 7; ) {
        months.push(ym);
        const [y, m] = ym.split("-").map(Number);
        ym = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
      }
      const jobs = (route.fixed ? [route.fixed.d] : months).map((ym) => () => this.tpGet("/v1/prices/cheap", {
        origin: route.origin.tp, destination: "-", depart_date: ym, currency: "twd",
        return_date: route.trip === "round" ? (route.fixed ? route.fixed.r : ym) : undefined,
      }));
      const res = await runPool(jobs, 7);
      let ok = 0;
      for (const r of res) {
        if (!r || r.status !== "fulfilled") continue;
        ok++;
        for (const [code, opts] of Object.entries(r.value.data || {})) {
          for (const x of Object.values(opts || {})) {
            if (!x || !(x.price > 0) || !x.departure_at) continue;
            const d = x.departure_at.slice(0, 10);
            if (d < win.first || d > win.last) continue;
            const air = String(x.airline || "").toUpperCase();
            if (route.airlines && route.airlines.length && !route.airlines.includes(air)) continue;
            if (!airlineOk(route, air)) continue;
            if (route.direct && x.transfers > 0) continue;
            let rd = null;
            if (route.trip === "round") {
              if (!x.return_at) continue;
              rd = x.return_at.slice(0, 10);
              if (route.holidays && route.holidays !== "off") { if (!matchHoliday(holidayWindows(route, today), d, rd)) continue; }
              else { const stay = daysBetween(d, rd); if (stay < route.stayMin || stay > route.stayMax) continue; }
            } else if (x.return_at) continue;
            else if (route.holidays && route.holidays !== "off" && !matchHoliday(holidayWindows(route, today), d, null)) continue;
            add({ code, price: Math.round(x.price) * (route.adults || 1), date: d, returnDate: rd, airline: AIRLINE_ZH[air] || air, stops: x.transfers ?? null, src: "a" });
          }
        }
      }
      log.push(ok ? `Aviasales 找到 ${byCode.size} 個目的地` : "Aviasales 查詢失敗");
    }
    // 2) Google 彈性日期（不指定目的地）：每天 1 次
    const budget = await this.serpBudget();
    if (!s.verified || s.verified.day !== today) s.verified = { day: today, dates: [], explored: false };
    const every = routineEvery(budget, activeCount, today);
    const daysSince = s.lastRoutineDay ? daysBetween(s.lastRoutineDay, today) : 99;
    if (budget.enabled && budget.left > 0 && hasTime() && !win.empty && (manual || (!s.verified.explored && daysSince >= every))) {
      s.verified.explored = true;
      s.lastRoutineDay = today;
      try {
        const list = await this.exploreAnywhere(route, today, win);
        for (const x of list) add(x);
        log.push(`Google 找到 ${list.length} 個目的地`);
      } catch (e) { log.push("Google：" + String(e.message || e)); }
    }
    const list = [...byCode.values()].sort((a, b) => a.price - b.price).slice(0, 30);
    // 中文地名：對照表沒有的機場（例如 ADL、JHB）用 Aviasales 的繁中資料補上
    try {
      const names = await this.zhNames();
      for (const x of list) { const n = names[x.code]; if (n) { if (!x.name || /^[A-Z]{3}$/.test(x.name)) x.name = n[0]; if (!x.country && n[1]) x.country = n[1]; } }
    } catch (e) { log.push("地名資料：" + String(e.message || e)); }
    s.anywhere = { t, list, googleOk: list.some((x) => x.src === "g") };
    // 3) 通知：第一次給前 3 名；之後前 15 名裡有目的地比自己的紀錄便宜 10% 以上就通知（每次最多 2 則）
    s.destLows = s.destLows || {};
    const first = !s.anyStarted;
    const drops = [];
    list.forEach((x, i) => {
      const low = s.destLows[x.code];
      if (i < 15 && low && x.price <= low.p * 0.9) drops.push({ x, low });
      if (!low || x.price < low.p) s.destLows[x.code] = { p: x.price, t };
    });
    const nm = (x) => x.name || x.code;
    if (first && list.length) {
      s.anyStarted = true;
      await this.notify({
        title: `🌏 開始追蹤：從${route.origin.name}飛哪裡最便宜`,
        message: list.slice(0, 3).map((x) => `${nm(x)} NT$${fmt(x.price)}（${dateLabel(x.date, x.returnDate)}）`).join("\n"),
        click: this.siteUrl || undefined, priority: 3, tags: ["earth_asia"],
      });
    }
    // 預算模式：任何目的地跌進預算就通知（同一個目的地要比上次通知的更便宜才再通知）
    if (route.target) {
      s.budgetSeen = s.budgetSeen || {};
      const inBudget = list.filter((x) => x.price <= route.target && (!s.budgetSeen[x.code] || x.price < s.budgetSeen[x.code]));
      for (const x of inBudget.slice(0, 3)) {
        s.budgetSeen[x.code] = x.price;
        await this.notify({
          title: `💰 ${nm(x)} 進入預算：NT$${fmt(x.price)}`,
          message: `${dateLabel(x.date, x.returnDate)}｜預算 NT$${fmt(route.target)}${x.airline ? "｜" + x.airline : ""}`,
          click: x.url || this.siteUrl || undefined, priority: 4, tags: ["earth_asia", "moneybag"],
        });
      }
    }
    for (const { x, low } of drops.slice(0, 2)) {
      await this.notify({
        title: `🌏 ${nm(x)} 跌到 NT$${fmt(x.price)}`,
        message: `${dateLabel(x.date, x.returnDate)}｜比之前最低 NT$${fmt(low.p)} 便宜 ${fmt(low.p - x.price)}${x.airline ? "｜" + x.airline : ""}`,
        click: x.url || this.siteUrl || undefined, priority: 4, tags: ["earth_asia", "moneybag"],
      });
    }
    if (list.length) s.history.push({ t, k: list[0].src === "g" ? "g" : "s", p: list[0].price, d: list[0].date, r: list[0].returnDate });
    s.lastLog = log;
    try { console.log("[any]", JSON.stringify({ id: route.id, n: list.length, top: list.slice(0, 5).map((x) => [x.code, x.price, x.src]), log })); } catch {}
    await this.saveState(route.id, s);
    return { route, state: s, log };
  }

  async exploreAnywhere(route, today, win) {
    const key = await this.serpKey();
    const seed = Math.floor(new Date(today + "T00:00:00Z").getTime() / 86400000);
    const p = {
      engine: "google_travel_explore", departure_id: route.origin.gf.split(",")[0], adults: String(route.adults || 1),
      type: route.trip === "round" ? "1" : "2", month: exploreMonth(win, today, seed), currency: "TWD", hl: "zh-TW", gl: "tw", api_key: key,
    };
    if (route.fixed) {
      // 指定日期：直接查那組去回日期，飛哪裡最便宜
      delete p.month;
      p.outbound_date = route.fixed.d;
      if (route.trip === "round" && route.fixed.r) p.return_date = route.fixed.r;
    } else if (route.trip === "round") { const mid = (route.stayMin + route.stayMax) / 2; p.travel_duration = mid <= 3.5 ? "1" : mid <= 10 ? "2" : "3"; }
    if (route.direct) p.stops = "1";
    if (route.airlines && route.airlines.length) p.include_airlines = route.airlines.join(",");
    else if (route.premium) p.include_airlines = [...PREMIUM].join(",");
    const u = new URL("https://serpapi.com/search.json");
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    await this.bumpUsage();
    const res = await timedFetch(this.fetch, u.toString(), {}, 22000);
    const data = await res.json().catch(() => ({}));
    if (data.error) throw new Error(/result|not available|unsupported/i.test(data.error) ? "查無結果" : String(data.error).slice(0, 60));
    const dests = data.destinations || [];
    try { console.log("[anyg]", JSON.stringify({ n: dests.length, keys: dests[0] ? Object.keys(dests[0]) : [] })); } catch {}
    const out = [];
    for (const x of dests) {
      const price = x.flight_price || x.price;
      const code = (x.destination_airport && x.destination_airport.code) || (x.airport && x.airport.code) || (x.arrival_airport && x.arrival_airport.code) || x.airport_code || "";
      const d = x.start_date || x.outbound_date;
      if (!(price > 0) || !/^[A-Z]{3}$/.test(code) || !d) continue;
      if (d < win.first || d > win.last) continue;
      const r = route.trip === "round" ? x.end_date || x.return_date || null : null;
      const airCode = x.airline_code || "";
      if (airCode && !airlineOk(route, airCode)) continue;
      out.push({
        code, name: x.name || "", country: x.country || "", price, date: d, returnDate: r,
        airline: AIRLINE_ZH[airCode] || x.airline || "", stops: x.number_of_stops ?? null, src: "g",
        url: zhLink(x.google_flights_link || x.link || googleFlightsLink({ ...route, dest: { gf: code } }, d, r)),
      });
    }
    return out;
  }

  // ----- 排程：每 20 分鐘一次，挑最久沒檢查的航線 -----
  async runScheduled(budgetMs = 27000, deadlineAt = null) {
    const start = Date.now();
    const routes = (await this.getRoutes()).filter((r) => r.active !== false);
    const states = await Promise.all(routes.map(async (r) => ({ r, s: await this.getState(r.id) })));
    const nowMs = this.now().getTime();
    const today = taipeiDay(this.now());
    const budget = await this.serpBudget().catch(() => null);
    const every = routineEvery(budget, this.activeTotal || Math.max(1, routes.length), today);
    const scanDue = (s) => !s.lastRunAt || nowMs - new Date(s.lastRunAt).getTime() >= SCAN_INTERVAL_MS - 5 * 60 * 1000;
    // 今天還沒做 Google 例行確認（上一輪可能因為 30 秒限制沒做完）
    const googlePending = (s) => budget && budget.enabled && budget.left > 0 &&
      !(s.verified && s.verified.day === today && (s.verified.dates.length || s.verified.explored)) &&
      (s.lastRoutineDay ? daysBetween(s.lastRoutineDay, today) >= every : true);
    const calPend = (s) => budget && budget.left > 0 && s.calPending && s.calPending.d > today;
    const due = states
      .filter(({ s }) => scanDue(s) || googlePending(s) || calPend(s))
      .sort((a, b) => (scanDue(b.s) - scanDue(a.s)) || (a.s.lastRunAt || "").localeCompare(b.s.lastRunAt || ""));
    const done = [];
    const deadline = deadlineAt || start + budgetMs;
    for (const { r } of due) {
      if (Date.now() > deadline - 20000) break; // 剩不到 20 秒就不開新的航線，下一輪（20 分鐘後）再跑
      try {
        await this.runRoute(r.id, { deadline });
        done.push(r.id);
      } catch (e) {
        console.error("route failed", r.id, e);
      }
    }
    return done;
  }

  // 設定頁顯示用：只給最後 4 碼
  async keyInfo() {
    const mask = (k) => (k ? "••••" + k.slice(-4) : "");
    if (this.user.id !== "owner") return { own: mask(this.user.serpKey || "") };
    const backup = (await this.store.get("keys/owner", { type: "json", consistency: "strong" })) || {};
    return { main: mask(this.env("SERPAPI_KEY")), backups: (backup.list || []).map(mask) };
  }
  // 設定金鑰：先確認金鑰有效（查帳號，不花額度）
  async setKey(key, { remove = false } = {}) {
    const k = String(key || "").trim();
    if (!remove) {
      if (!/^[a-f0-9]{40,80}$/i.test(k)) throw new HttpError(400, "金鑰格式不對，請整串複製貼上");
      const a = await this.accountOf(k);
      if (!a) throw new HttpError(502, "暫時連不上 SerpApi，稍後再試");
      if (a.error) throw new HttpError(400, "這組金鑰無效：" + String(a.error).slice(0, 60));
    }
    if (this.user.id === "owner") {
      const cur = (await this.store.get("keys/owner", { type: "json", consistency: "strong" })) || {};
      const tail = k.replace(/^•+/, "");
      let list = (cur.list || []).filter((x) => (remove ? !x.endsWith(tail) : x !== k));
      if (!remove) list = [...list, k].slice(-3);
      await this.store.setJSON("keys/owner", { list });
    } else {
      const users = await listUsers(this.store);
      const u = users.find((x) => x.id === this.user.id);
      if (!u) throw new HttpError(404, "找不到使用者");
      u.serpKey = remove ? "" : k;
      await this.store.setJSON("users", users);
      this.user.serpKey = u.serpKey;
    }
    this._key = undefined;
    return this.keyInfo();
  }

  async publicState() {
    const routes = await this.getRoutes();
    const states = {};
    for (const r of routes) {
      const s = await this.getState(r.id);
      states[r.id] = s;
    }
    const budget = await this.serpBudget().catch(() => null);
    if (budget) budget.every = routineEvery(budget, this.activeTotal || Math.max(1, routes.filter((r) => r.active !== false).length), taipeiDay(this.now()));
    return {
      routes, states, budget,
      config: {
        ntfyTopic: this.user.id === "owner" ? this.env("NTFY_TOPIC") : this.user.topic,
        isOwner: this.user.id === "owner", userName: this.user.name || "",
        hasTravelpayouts: !!this.env("TRAVELPAYOUTS_TOKEN"),
        hasSerpapi: (await this.serpKeys()).length > 0,
        keyInfo: await this.keyInfo(),
      },
      presets: PRESETS, origins: ORIGINS, today: taipeiDay(this.now()), holidays: HOLIDAYS,
    };
  }
}

// ---------- 小工具 ----------
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function normalizeRoute(input) {
  const pick = (list, v, fallbackName) => {
    if (v && typeof v === "object" && String(v.tp).toUpperCase() === "ANY") return { key: "ANY", name: "全球", tp: "ANY", gf: "ANY" };
    if (v && typeof v === "object" && v.tp) {
      const codes = (x) => up(x).split(",").map((c) => c.trim()).filter(Boolean);
      const tp = codes(v.tp), gf = codes(v.gf || v.tp);
      if (!tp.length || tp.length > 4 || gf.length > 6 || ![...tp, ...gf].every((c) => /^[A-Z]{3}$/.test(c))) {
        throw new HttpError(400, "目的地代碼不正確");
      }
      return { key: v.key || tp.join(","), name: String(v.name || tp.join("、")).slice(0, 30), tp: tp.join(","), gf: fixGf(gf.join(",")) };
    }
    const code = up(v);
    const found = list.find((x) => x.key === code);
    if (found) return { ...found };
    if (!/^[A-Z]{3}$/.test(code)) throw new HttpError(400, `機場代碼「${v || ""}」不正確，請用 3 個英文字母（例如 PUS）`);
    return { key: code, name: fallbackName || code, tp: code, gf: code };
  };
  const trip = input.trip === "round" ? "round" : "oneway";
  let stayMin = clampInt(input.stayMin, 1, 60, 3);
  let stayMax = clampInt(input.stayMax, 1, 60, 5);
  if (stayMax < stayMin) [stayMin, stayMax] = [stayMax, stayMin];
  const r = {
    id: input.id || Math.random().toString(36).slice(2, 10),
    origin: pick(ORIGINS, input.origin || "TPE", input.originName),
    dest: pick(PRESETS, input.dest, input.destName),
    trip, stayMin, stayMax,
    months: clampInt(input.months, 1, 12, 6),
    dateFrom: null, dateTo: null,
    direct: !!input.direct,
    needBag: !!input.needBag,
    fav: !!input.fav, savedPrice: input.savedPrice ? clampInt(input.savedPrice, 1, 10_000_000, null) : null, parentId: input.parentId ? String(input.parentId).slice(0, 12) : null,
    excludeLcc: !!input.excludeLcc,
    premium: !!input.premium,
    adults: clampInt(input.adults, 1, 9, 1),
    holidays: ["holiday", "leave"].includes(input.holidays) ? input.holidays : "off",
    airlines: (Array.isArray(input.airlines) ? input.airlines : String(input.airlines || "").split(","))
      .map((c) => up(c)).filter((c) => /^[A-Z0-9]{2}$/.test(c)).slice(0, 8),
    target: input.target ? clampInt(input.target, 1, 10_000_000, null) : null,
    active: input.active !== false,
    createdAt: input.createdAt || new Date().toISOString(),
  };
  const isDay = (x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) && !isNaN(new Date(x + "T00:00:00Z"));
  if (input.dateFrom || input.dateTo) {
    if (!isDay(input.dateFrom) || !isDay(input.dateTo)) throw new HttpError(400, "請填好開始和結束日期");
    if (input.dateTo < input.dateFrom) throw new HttpError(400, "結束日期要在開始日期之後");
    if (daysBetween(input.dateFrom, input.dateTo) > 366) throw new HttpError(400, "日期區間最多一年");
    r.dateFrom = input.dateFrom; r.dateTo = input.dateTo;
    r.months = Math.min(12, Math.max(1, Math.ceil(daysBetween(taipeiDay(), input.dateTo) / 30)));
  }
  // 收藏／指定日期：只盯這一天（來回就是這組去回日期）
  r.fixed = null;
  if (input.fixedDate) {
    if (!isDay(input.fixedDate) || (input.fixedReturn && !isDay(input.fixedReturn))) throw new HttpError(400, "請填好出發日期");
    if (input.fixedReturn && input.fixedReturn < input.fixedDate) throw new HttpError(400, "回程要在出發之後");
    r.fixed = { d: input.fixedDate, r: input.fixedReturn || null };
    r.trip = input.fixedReturn ? "round" : "oneway";
    r.dateFrom = r.dateTo = input.fixedDate;
    if (r.fixed.r) r.stayMin = r.stayMax = Math.max(1, daysBetween(r.fixed.d, r.fixed.r));
    r.holidays = "off";
    r.months = Math.min(12, Math.max(1, Math.ceil(daysBetween(taipeiDay(), input.fixedDate) / 30)));
  }
  if (r.dest.tp.split(",").includes(r.origin.tp)) throw new HttpError(400, "出發地和目的地不能一樣");
  return r;
}
function up(v) { return String(v || "").trim().toUpperCase(); }
function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}
function normalizeRange(r) {
  if (Array.isArray(r) && r.length === 2) return r;
  if (r && typeof r === "object" && r.low_price) return [r.low_price, r.high_price];
  return null;
}
// 日曆價格是否符合目前條件（日期區間、停留天數）
export function calItemFits(route, x, today) {
  const win = routeWindow(route, today);
  if (!x || x.d < win.first || x.d > win.last) return false;
  if (route.trip !== "round") return !x.r;
  if (!x.r) return false;
  const n = daysBetween(x.d, x.r);
  return n >= route.stayMin && n <= route.stayMax;
}
function pickVerifyTarget(route, s, cheapest, today) {
  if (cheapest.length) {
    // 最便宜、且今天還沒確認過的日期
    const fresh = cheapest.find((c) => !(s.verified && s.verified.dates.includes(c.date)));
    return fresh || cheapest[0];
  }
  // 連假模式：輪流查各個連假
  if (route.holidays && route.holidays !== "off") return probeDate(route, today, (s.verified && s.verified.dates) || []);
  // Aviasales 沒資料：沿用上次 Google 最便宜的日期，否則輪流抽查未來的週五出發
  const win = routeWindow(route, today);
  if (win.empty) return null;
  if (s.lastGoogle && s.lastGoogle.d >= win.first && s.lastGoogle.d <= win.last) return { date: s.lastGoogle.d, returnDate: s.lastGoogle.r, price: null, to: s.lastGoogle.to || "" };
  const span = Math.max(1, daysBetween(win.first, win.last));
  const k = Math.floor(new Date(today).getTime() / 86400000) % Math.max(1, Math.floor(span / 7));
  const start = span > 20 && daysBetween(today, win.first) < 13 ? addDays(today, 13) : win.first;
  let d = addDays(start, Math.min(span - 1, k * 7));
  for (let j = 0; j < 6 && new Date(d + "T00:00:00Z").getUTCDay() !== 5 && d < win.last; j++) d = addDays(d, 1);
  return { date: d, returnDate: route.trip === "round" ? addDays(d, Math.round((route.stayMin + route.stayMax) / 2)) : null, price: null };
}
// Aviasales 資料太少時，輪流抽查未來不同週的日期，慢慢累積 Google 價格
function probeDate(route, today, used) {
  if (route.holidays && route.holidays !== "off") {
    const hs = holidayWindows(route, today);
    if (!hs.length) return null;
    const seed = Math.floor(new Date(today + "T00:00:00Z").getTime() / 86400000);
    for (let k = 0; k < hs.length; k++) {
      const h = hs[(seed + k) % hs.length];
      if (used.includes(h.start)) continue;
      return { date: h.start, returnDate: route.trip === "round" ? h.end : null, price: null, hol: h.name };
    }
    return null;
  }
  const win = routeWindow(route, today);
  if (win.empty) return null;
  const span = Math.max(1, daysBetween(win.first, win.last) + 1);
  const step = span > 21 ? 7 : span > 7 ? 3 : 1;
  const slots = Math.max(1, Math.floor(span / step));
  const seed = Math.floor(new Date(today + "T00:00:00Z").getTime() / 86400000);
  for (let k = 0; k < slots; k++) {
    const d = addDays(win.first, ((seed * 3 + k) % slots) * step);
    if (d > win.last || used.includes(d)) continue;
    return { date: d, returnDate: route.trip === "round" ? addDays(d, Math.round((route.stayMin + route.stayMax) / 2)) : null, price: null };
  }
  return null;
}
// 從 Google 結果的說明文字判斷行李：included 含、fee 需付費、unknown 沒標示
export function parseBaggage(option) {
  const texts = [...(option.extensions || []), ...(option.flights || []).flatMap((f) => f.extensions || [])].join(" | ").toLowerCase();
  const bag = { checked: "unknown", carry: "unknown" };
  if (/checked bag(gage)?s? (for a fee|not included)|no (free )?checked bag|checked bags? (cost|extra)/.test(texts)) bag.checked = "fee";
  else if (/(1|one|2|two|\d+) (free )?checked bag|checked bag(gage)? included|free checked/.test(texts)) bag.checked = "included";
  if (/carry-?on bags?( are)? (for a fee|not included)|no (free )?carry-?on|overhead bin access for a fee/.test(texts)) bag.carry = "fee";
  else if (/(1|one) (free )?carry-?on|carry-?on bag(s)? included|free carry-?on/.test(texts)) bag.carry = "included";
  // Google 沒標示時，用航空公司類型推估：廉航的基本票價通常不含託運，傳統航空通常含
  if (bag.checked === "unknown" && option.flights && option.flights.length) {
    const codes = option.flights.map((f) => String(f.flight_number || "").trim().split(/\s+/)[0]).filter(Boolean);
    if (codes.length) bag.checked = codes.some((c) => LCC.has(c)) ? "fee_likely" : "included_likely";
  }
  return bag;
}
// 廉價航空（基本票價通常不含託運行李）
// 精緻航空：Skytrax 2026 五星航空（10 家）＋ 2026 全球最佳航空前十名
export const PREMIUM = new Set(["NH", "OZ", "CX", "BR", "HU", "JL", "KE", "QR", "SQ", "JX", "TK", "EK", "AF"]);
function airlineOk(route, code) {
  if (!code) return !route.premium;
  if (route.premium && !PREMIUM.has(code)) return false;
  if ((route.excludeLcc || route.needBag) && LCC.has(code)) return false;
  return true;
}
const LCC = new Set(["IT", "MM", "GK", "ZG", "UO", "TR", "FD", "SL", "VZ", "VJ", "5J", "DG", "Z2", "AK", "D7", "QZ", "JQ", "3K", "BX", "LJ", "7C", "TW", "ZE", "RS", "9C", "HO", "BC", "7G", "6J", "IJ", "FR", "U2", "W6", "VY", "PC", "VF", "HV", "TO", "DY", "EW", "LS", "NK", "F9", "G4", "WS", "F8", "XY", "G9", "FZ", "J9", "OD", "8L"]);
function bagLineZh(x) {
  return String(x)
    .replace(/^(\d+) free carry-?ons?$/i, "隨身行李 $1 件免費")
    .replace(/^(\d+) free checked bags?$/i, "託運行李 $1 件免費")
    .replace(/^1st checked bag:?\s*/i, "第 1 件託運：NT$")
    .replace(/^2nd checked bag:?\s*/i, "第 2 件託運：NT$")
    .replace(/^carry-?on bag:?\s*/i, "隨身行李：NT$")
    .replace(/^no free checked bags?$/i, "不含託運行李")
    .replace(/^no carry-?on$/i, "不含隨身行李");
}
export function bagSummary(g) {
  if (g.bagPrices && g.bagPrices.length) return g.bagPrices.join("、");
  if (!g.bag) return "";
  const z = { included: "含", fee: "需付費", fee_likely: "廉航通常要另外加購", included_likely: "傳統航空通常含", unknown: "" };
  const parts = [];
  if (g.bag.carry === "included" || g.bag.carry === "fee") parts.push(`隨身${z[g.bag.carry]}`);
  if (g.bag.checked !== "unknown") parts.push(`託運${z[g.bag.checked]}`);
  return parts.join("・");
}
function airlineNames(flights) {
  return [...new Set((flights || []).map((f) => {
    const code = String(f.flight_number || "").trim().split(/\s+/)[0];
    return AIRLINE_ZH[code] || f.airline;
  }).filter(Boolean))].join("、");
}
// 每條航線多久做一次 Google 例行確認（天）
export function routineEvery(budget, activeCount, today) {
  if (!budget || !budget.enabled || budget.left <= 0) return 99;
  const [y, m, d] = today.split("-").map(Number);
  const daysLeft = new Date(Date.UTC(y, m, 0)).getUTCDate() - d + 1;
  const perDay = Math.max(0.01, (budget.left * 0.8) / daysLeft); // 留 20% 給新低加查和手動
  // 每次例行檢查約用 2 次：Google 日曆 1 次＋確認最便宜那天 1 次
  return Math.max(1, Math.ceil(activeCount * 2 / perDay));
}
function zhLink(url) {
  try { const u = new URL(url); if (u.host.includes("google")) { u.searchParams.set("hl", "zh-TW"); u.searchParams.set("curr", "TWD"); } return u.toString(); }
  catch { return url; }
}
// Google 彈性日期每天換一個月份查：第 0 天查「整個區間最便宜」，其他天依序查各月份，一週下來每個月都有資料
function exploreMonth(win, today, seed) {
  if (win.first.slice(0, 7) === win.last.slice(0, 7)) return String(+win.first.slice(5, 7));
  const months = [];
  const limit = addDays(today, 186).slice(0, 7);
  for (let ym = win.first.slice(0, 7); ym <= win.last.slice(0, 7) && ym <= limit; ) {
    months.push(ym);
    const [y, m] = ym.split("-").map(Number);
    ym = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  }
  const k = seed % (months.length + 1);
  return k === 0 || !months.length ? "0" : String(+months[k - 1].slice(5, 7));
}
function aviasalesPath(o, d, dep, ret) {
  const dm = (x) => x.slice(8, 10) + x.slice(5, 7);
  return `https://www.aviasales.com/search/${o}${dm(dep)}${d}${ret ? dm(ret) : ""}1`;
}
// 這條航線範圍內、還沒過的連假（holiday 只看不用請假的；leave 也包含請假攻略）
export function holidayWindows(route, today) {
  const win = routeWindow(route, today);
  return HOLIDAYS.filter((h) => (route.holidays === "leave" || h.type === "holiday") && h.start > today && h.start >= addDays(win.first, 1) && h.start <= addDays(win.last, 1));
}
function matchHoliday(hols, d, rd) {
  return hols.find((h) => (d === h.start || d === addDays(h.start, -1)) && (!rd || rd === h.end || rd === addDays(h.end, -1))) || null;
}
// Google 價格歷史：最新價和兩週前比較
function priceTrend(hist) {
  if (!hist || hist.length < 3) return null;
  const h = hist.map(([ts, p]) => [ts < 1e12 ? ts * 1000 : ts, p]).sort((a, b) => a[0] - b[0]);
  const last = h[h.length - 1];
  const ref = [...h].reverse().find((x) => x[0] <= last[0] - 14 * 86400000) || h[0];
  return { last: last[1], prev: ref[1], min: Math.min(...h.map((x) => x[1])), max: Math.max(...h.map((x) => x[1])) };
}
// 「現在買還是再等」建議
export function adviceFor(g, today) {
  if (!g || !g.p || !g.d) return null;
  const days = daysBetween(today, g.d);
  const tr = g.trend;
  if (g.level === "very_low") return { kind: "buy", text: "價格超低，建議直接下手" };
  if (tr && g.p <= tr.min * 1.02 && tr.max > tr.min * 1.08) return { kind: "buy", text: "接近這天的歷史低點，建議下手" };
  if (days <= 21) return { kind: "buy", text: "離出發不到 3 週，通常只會越來越貴，建議盡快決定" };
  if (g.level === "low") return { kind: "buy", text: "價格偏低，可以考慮下手" };
  if (tr && tr.last < tr.prev * 0.97 && days > 45) return { kind: "wait", text: "最近兩週在往下降，可以再等等看" };
  if (g.level === "high" && days > 45) return { kind: "wait", text: "目前偏高，離出發還久，可以再等" };
  if (tr && tr.last > tr.prev * 1.05) return { kind: "soon", text: "最近兩週在漲，想去的話早點決定比較好" };
  return { kind: "hold", text: "價格平穩，可以設目標價慢慢等" };
}
export function routeTitle(r) {
  return `${r.origin.name}→${r.dest.name}${r.trip === "round" ? "（來回）" : ""}`;
}
function dateLabel(d, r) {
  const f = (x) => { const [, m, dd] = x.split("-"); const w = "日一二三四五六"[new Date(x + "T00:00:00Z").getUTCDay()]; return `${+m}/${+dd}（${w}）`; };
  return r ? `${f(d)} 去，${f(r)} 回` : `${f(d)} 出發`;
}
export function levelZh(l) {
  return { very_low: "價格超低", low: "價格偏低", typical: "價格一般", high: "價格偏高" }[l] || l;
}
function fmt(n) { return Number(n).toLocaleString("en-US"); }
function googleFlightsLink(route, d, r) {
  const q = `Flights from ${route.origin.gf.split(",")[0]} to ${route.dest.gf.split(",")[0]} on ${d}${r ? " returning " + r : " one way"}`;
  return "https://www.google.com/travel/flights?hl=zh-TW&curr=TWD&q=" + encodeURIComponent(q);
}
async function runPool(jobs, size, stopAt = null) {
  const out = new Array(jobs.length);
  let i = 0;
  const worker = async () => {
    while (i < jobs.length) {
      if (stopAt && Date.now() > stopAt) return;
      const k = i++;
      try { out[k] = { status: "fulfilled", value: await jobs[k]() }; }
      catch (e) { out[k] = { status: "rejected", reason: e }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, worker));
  return out;
}
async function timedFetch(f, url, opts = {}, ms = FETCH_TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await f(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 使用者（分享給朋友） ----------
export async function listUsers(store) {
  return (await store.get("users", { type: "json", consistency: "strong" })) || [];
}
function rand(n) {
  const c = "abcdefghjkmnpqrstuvwxyz23456789";
  const a = new Uint32Array(n); crypto.getRandomValues(a);
  return [...a].map((x) => c[x % c.length]).join("");
}
export async function createUser(store, name) {
  const users = await listUsers(store);
  if (users.length >= 10) throw new HttpError(400, "最多分享給 10 個人");
  const u = { id: "u" + rand(8), name: String(name || "朋友").trim().slice(0, 20) || "朋友", key: rand(16), topic: "fish-jipiao-" + rand(12), createdAt: new Date().toISOString() };
  users.push(u);
  await store.setJSON("users", users);
  return u;
}
export async function deleteUser(store, id) {
  const users = await listUsers(store);
  const u = users.find((x) => x.id === id);
  if (!u) throw new HttpError(404, "找不到這個人");
  const routes = (await store.get(`routes:${id}`, { type: "json", consistency: "strong" })) || [];
  for (const r of routes) await store.delete(`route/${r.id}`);
  await store.delete(`routes:${id}`);
  await store.setJSON("users", users.filter((x) => x.id !== id));
}
// 依密鑰找出是誰：你自己的 APP_KEY → owner；朋友的密鑰 → 朋友
export async function userForKey(store, env, key) {
  if (!key) return null;
  const k = String(key).trim();
  if (env("APP_KEY") && k === env("APP_KEY").trim()) return { id: "owner" };
  const u = (await listUsers(store)).find((x) => x.key === k);
  return u || null;
}
// 排程：所有人的航線一起跑（每輪換一個人先跑，比較公平）
export async function runScheduledAll({ store, env, siteUrl, budgetMs = 27000, fetchImpl, now }) {
  const start = Date.now();
  const deadline = start + budgetMs;
  const users = [{ id: "owner" }, ...(await listUsers(store))];
  const lists = await Promise.all(users.map(async (u) => ((await store.get(u.id === "owner" ? "routes" : `routes:${u.id}`, { type: "json", consistency: "strong" })) || []).filter((r) => r.active !== false).length));
  const activeTotal = Math.max(1, lists.reduce((a, b) => a + b, 0));
  const shift = Math.floor(Date.now() / (20 * 60000)) % users.length;
  const order = [...users.slice(shift), ...users.slice(0, shift)];
  // 一次性診斷：確認 Google 日曆在哪些參數下有結果（只跑一次，約 4 次額度）
  if (env("SERPAPI_KEY") && !(await store.get("diag/cal-v1"))) {
    await store.setJSON("diag/cal-v1", { t: new Date().toISOString() });
    const f = fetchImpl || fetch, key = env("SERPAPI_KEY").trim();
    const today = taipeiDay(now ? now() : new Date());
    const cases = [
      { n: "bkk60en", departure_id: "TPE", arrival_id: "BKK", type: "1", round_trip_days: "5", date_range_start: addDays(today, 1), date_range_end: addDays(today, 60) },
      { n: "bkk60tw", departure_id: "TPE", arrival_id: "BKK", type: "1", round_trip_days: "5", date_range_start: addDays(today, 1), date_range_end: addDays(today, 60), currency: "TWD", hl: "zh-TW", gl: "tw" },
      { n: "bkk180tw", departure_id: "TPE", arrival_id: "BKK", type: "1", round_trip_days: "5", date_range_start: addDays(today, 1), date_range_end: addDays(today, 180), currency: "TWD", hl: "zh-TW", gl: "tw" },
      { n: "nrtOW180", departure_id: "TPE", arrival_id: "NRT", type: "2", date_range_start: addDays(today, 1), date_range_end: addDays(today, 180), currency: "TWD", hl: "zh-TW", gl: "tw" },
    ];
    await Promise.all(cases.map(async ({ n, ...p }) => {
      try {
        const u = new URL("https://serpapi.com/search.json");
        for (const [k, v] of Object.entries({ engine: "google_flights_calendar", api_key: key, ...p })) u.searchParams.set(k, v);
        const r = await timedFetch(f, u.toString(), {}, 22000); const d = await r.json().catch(() => ({}));
        const pr = Array.isArray(d.prices) ? d.prices : [];
        const ds = pr.map((x) => x.outbound_date).filter(Boolean).sort();
        console.log("[caldiag]", JSON.stringify({ n, status: r.status, n_prices: pr.length, first: ds[0] || null, last: ds[ds.length - 1] || null, sample: pr.slice(0, 2), err: d.error || null, keys: Object.keys(d).slice(0, 12) }));
      } catch (e) { console.log("[caldiag]", JSON.stringify({ n, fail: String(e.message || e) })); }
    }));
  }
  const done = [];
  for (const u of order) {
    if (Date.now() > deadline - 20000) break;
    const t = new Tracker({ store, env, siteUrl, user: u, activeTotal: lists[users.indexOf(u)] || 1, fetchImpl, now }); // 每個人用自己的額度
    void activeTotal;
    done.push(...(await t.runScheduled(budgetMs, deadline)).map((id) => `${u.id}:${id}`));
  }
  return done;
}
