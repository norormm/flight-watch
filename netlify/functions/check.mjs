import { getStore } from "@netlify/blobs";
import { Tracker } from "../../lib/core.mjs";

// 每小時第 17 分執行（UTC，等於台灣時間每小時 17 分），每次挑最久沒檢查的航線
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

export const config = { schedule: "17 * * * *" };
