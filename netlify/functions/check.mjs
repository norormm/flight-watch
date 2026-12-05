import { getStore } from "@netlify/blobs";
import { runScheduledAll } from "../../lib/core.mjs";

// 每 20 分鐘執行一次（每小時 7、27、47 分），所有人的航線一起，挑最久沒檢查的跑
export default async () => {
  const env = (k) => Netlify.env.get(k);
  const done = await runScheduledAll({
    store: getStore({ name: "flights", consistency: "strong" }),
    env,
    siteUrl: env("URL") || "",
    budgetMs: 27000,
  });
  console.log("checked routes:", done);
};

export const config = { schedule: "7,27,47 * * * *" };
