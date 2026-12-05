import { getStore } from "@netlify/blobs";
import { Tracker } from "../../lib/core.mjs";

// 每 20 分鐘執行一次（每小時 7、27、47 分），每次挑最久沒檢查的航線
export default async (req, context) => {
  const env = (k) => Netlify.env.get(k);
  const tracker = new Tracker({
    store: getStore({ name: "flights", consistency: "strong" }),
    env,
    siteUrl: env("URL") || "",
  });
  const done = await tracker.runScheduled(28000);
  console.log("checked routes:", done);
};

export const config = { schedule: "7,27,47 * * * *" };
