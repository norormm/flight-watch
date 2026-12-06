// 測試用：模擬 Netlify Blobs 與外部 API
export function memStore() {
  const m = new Map();
  return {
    m,
    async get(k, o = {}) { if (!m.has(k)) return null; const v = m.get(k); return o.type === "json" ? JSON.parse(v) : v; },
    async setJSON(k, v) { m.set(k, JSON.stringify(v)); return { modified: true }; },
    async delete(k) { m.delete(k); },
  };
}

export function mockFetch(opts = {}) {
  const calls = [];
  const state = { googlePrice: opts.googlePrice ?? 4200, tpBase: opts.tpBase ?? 4000, serpLeft: opts.serpLeft ?? 240, tpEmpty: !!opts.tpEmpty };
  const f = async (url, init = {}) => {
    calls.push({ url, init });
    const u = new URL(url);
    const json = (o, status = 200) => ({ ok: status < 400, status, json: async () => o });
    if (u.host === "api.travelpayouts.com" && u.pathname === "/v1/prices/cheap") {
      const m = u.searchParams.get("depart_date");
      return json({ success: true, data: {
        BKK: { 0: { price: 3900, airline: "BR", departure_at: m + "-10T08:00:00+08:00", return_at: m + "-14T20:00:00+07:00", transfers: 0 } },
        NRT: { 0: { price: 5200, airline: "JX", departure_at: m + "-12T08:00:00+08:00", return_at: m + "-16T08:00:00+08:00", transfers: 0 } },
        DAD: { 0: { price: 4700, airline: "VJ", departure_at: m + "-05T08:00:00+08:00", return_at: m + "-09T08:00:00+08:00", transfers: 0 } },
      } });
    }
    if (u.host === "api.travelpayouts.com") {
      if (state.tpEmpty) return json({ success: true, data: u.pathname.includes("grouped") ? {} : [] });
      const ym = u.searchParams.get("departure_at");
      const [y, mo] = ym.split("-").map(Number);
      const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      const out = [];
      for (let d = 1; d <= days; d += 2) {
        const date = `${ym}-${String(d).padStart(2, "0")}`;
        const price = state.tpBase + ((d * 37 + mo * 11) % 23) * 120;
        const rec = { origin: "TPE", destination: "PUS", price, airline: "BR", transfers: 0, departure_at: date + "T08:00:00+08:00", link: `/search/TPE${d}PUS1` };
        if (u.searchParams.get("return_at")) {
          const ret = new Date(date + "T00:00:00Z"); ret.setUTCDate(ret.getUTCDate() + 4);
          rec.return_at = ret.toISOString().slice(0, 10) + "T20:00:00+09:00";
        }
        out.push(rec);
      }
      if (u.pathname.includes("grouped")) return json({ success: true, data: Object.fromEntries(out.map((x) => [x.departure_at.slice(0, 10), x])) });
      return json({ success: true, data: out });
    }
    if (u.host === "serpapi.com" && u.pathname === "/account.json") return json({ total_searches_left: state.serpLeft });
    if (u.host === "serpapi.com" && u.searchParams.get("engine") === "google_flights_calendar") {
      state.serpLeft--;
      if (!opts.cal) return json({ error: "Google Flights Calendar hasn't returned any results for this query." });
      // 從 date_range_start 起最多給 60 天（模擬 Google 一次給不完）；第 20 天最便宜
      const start = u.searchParams.get("date_range_start"), end = u.searchParams.get("date_range_end");
      const L = +(u.searchParams.get("round_trip_days") || 0);
      const prices = [];
      for (let i = 0; i < 60; i++) {
        const d = new Date(start + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + i);
        const ds = d.toISOString().slice(0, 10); if (ds > end) break;
        const r = new Date(d); r.setUTCDate(r.getUTCDate() + L);
        prices.push({ outbound_date: ds, return_date: L ? r.toISOString().slice(0, 10) : undefined, price: i === 20 ? 2900 + L * 10 : 5000 + (i % 7) * 300 });
      }
      return json({ prices });
    }
    if (u.host === "serpapi.com" && u.searchParams.get("engine") === "google_travel_explore" && !u.searchParams.get("arrival_id")) {
      state.serpLeft--;
      return json({ destinations: [
        { name: "大阪", country: "日本", flight_price: 4100, start_date: "2027-01-08", end_date: "2027-01-12", airline: "樂桃航空", airline_code: "MM", number_of_stops: 0, destination_airport: { code: "KIX" } },
        { name: "曼谷", country: "泰國", flight_price: 3500, start_date: "2027-01-10", end_date: "2027-01-14", airline_code: "BR", destination_airport: { code: "BKK" } },
      ] });
    }
    if (u.host === "serpapi.com" && u.searchParams.get("engine") === "google_travel_explore") {
      state.serpLeft--;
      if (state.exploreEmpty) return json({ error: "Google Travel Explore hasn't returned any results for this query." });
      return json({
        start_date: "2027-02-10", end_date: u.searchParams.get("type") === "1" ? "2027-02-24" : undefined,
        google_flights_link: "https://www.google.com/travel/flights?explore=1",
        flights: [{ price: state.explorePrice ?? 25000, airline: "國泰航空", number_of_stops: 1, arrival_airport: { id: u.searchParams.get("arrival_id") } }],
      });
    }
    if (u.host === "serpapi.com" && u.searchParams.get("booking_token")) {
      state.serpLeft--;
      return json({ baggage_prices: { together: ["1 free carry-on", "1st checked bag: 1,200"] }, booking_options: [] });
    }
    if (u.host === "serpapi.com") {
      state.serpLeft--;
      if (state.bagMode) return json({
        search_metadata: { google_flights_url: "https://www.google.com/travel/flights?test=1" },
        best_flights: [
          { price: 3000, booking_token: "tokLCC", flights: [{ airline: "Tigerair Taiwan", flight_number: "IT 600", extensions: ["Checked baggage for a fee", "Average legroom"] }] },
          { price: 5200, booking_token: "tokFSC", flights: [{ airline: "EVA Air", flight_number: "BR 170", extensions: ["1 free carry-on", "In-seat power"] }] },
        ],
        price_insights: { lowest_price: 3000, price_level: "low" },
      });
      return json({
        search_metadata: { google_flights_url: "https://www.google.com/travel/flights?test=1" },
        best_flights: [{ price: state.googlePrice, total_duration: 140, booking_token: "tok1", flights: [{ airline: "EVA Air", flight_number: "BR 198" }] }],
        other_flights: [{ price: state.googlePrice + 900, flights: [{ airline: "台灣虎航" }, { airline: "釜山航空" }] }],
        price_insights: { lowest_price: state.googlePrice, price_level: "typical", typical_price_range: [3800, 5200], price_history: [[1764000000, 4600], [1764600000, 4400]] },
      });
    }
    if (u.host === "ntfy.sh") return json({ id: "x" });
    throw new Error("unexpected fetch " + url);
  };
  return { f, calls, state };
}
