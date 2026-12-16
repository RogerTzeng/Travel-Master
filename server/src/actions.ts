// Actions for 旅遊達人: tracks flight deals departing from Taiwan.
//
// Read path: listDeals serves the stored deal set plus the refresh status.
// Refresh path: refreshDeals starts a background research agent
// (startBackgroundRefresh + ctx.agent.spawnTask) that searches the web for
// current Taiwan-origin deals, verifies each candidate route's live
// roundtrip price on Google Flights, and, for each deal's travel month,
// researches what is fun or worth seeing at the destination; the agent
// reports back through saveDeals, which validates (including that a claimed
// Google Flights price carries a real Google Flights URL), records the
// checked price into price_history for the recent-median baseline, owns any
// destination photo bytes as blobs, and swaps the stored set via
// finishBackgroundRefresh — so a failed or empty research run keeps the
// previous deals and records why.

import {
defineAction,
finishBackgroundRefresh,
refreshStatus,
refreshStatusSchema,
startBackgroundRefresh,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const DEALS_REFRESH = "deals";
// Newsletter trigger (user decision 2026-12-16: 「用中位數然後改成8折」):
// a deal qualifies when its verified Google Flights price is at or below
// 8 fold (80%) of the route's recent-median baseline, i.e. at least 20%
// below the median. The threshold lives in newsletter_settings so the user
// can adjust it; this constant is the default / stored is_big basis.
const MEDIAN_TRIGGER_PCT = 20;
// Minimum prior daily Google Flights samples before a route's median is
// trusted as the trigger baseline.
const MEDIAN_MIN_SAMPLES = 3;
const NEWSLETTER_SEND_TIME = "07:00";
const NEWSLETTER_SENDER = "旅遊達人電子報 <newsletter@example.com>";

const newsletterSettingsOut = z.object({
  enabled: z.boolean(),
  minDiscountPct: z.number(),
  sendTime: z.string(),
  sender: z.string(),
});

const newsletterIssueOut = z.object({
  id: z.number(),
  subject: z.string(),
  preheader: z.string().nullable(),
  destinations: z.array(z.string()),
  bigCount: z.number(),
  totalCount: z.number(),
  status: z.string(),
  createdAt: z.string(),
  sentAt: z.string().nullable(),
});

type NewsletterSettingsRow = typeof schema.newsletterSettings.$inferSelect;

async function getNewsletterSettings(
  db: ReturnType<Ctx["db"]>,
): Promise<NewsletterSettingsRow> {
  const [row] = await db
    .select()
    .from(schema.newsletterSettings)
    .where(eq(schema.newsletterSettings.id, 1));
  if (row) return row;
  const [inserted] = await db
    .insert(schema.newsletterSettings)
    .values({ id: 1, enabled: 1, minDiscountPct: MEDIAN_TRIGGER_PCT })
    .returning();
  if (!inserted) throw new Error("電子報設定建立失敗，請再試一次。");
  return inserted;
}

function toSettingsOut(row: NewsletterSettingsRow): z.infer<typeof newsletterSettingsOut> {
  return {
    enabled: row.enabled === 1,
    minDiscountPct: row.minDiscountPct,
    sendTime: NEWSLETTER_SEND_TIME,
    sender: NEWSLETTER_SENDER,
  };
}

/**
 * Newsletter rule (median trigger): the route has a recent-median baseline
 * from at least MEDIAN_MIN_SAMPLES prior daily Google Flights checks, this
 * deal has a verified Google Flights price (real Google Flights URL — the
 * same price basis as the median samples, so the comparison is honest),
 * and that price is at or below (100 - minDiscountPct)% of the median.
 * Default minDiscountPct = 20, i.e. at or below 8 fold of the median.
 * The source-stated typical price no longer gates the email; it is shown
 * as information only when a source happens to state one.
 */
function isNewsletterEligible(
  row: {
    medianPriceTwd: number | null;
    medianSampleCount: number;
    gfPriceTwd: number | null;
    gfUrl: string | null;
  },
  minDiscountPct: number,
): boolean {
  if (row.medianPriceTwd == null || row.medianSampleCount < MEDIAN_MIN_SAMPLES) return false;
  if (row.gfPriceTwd == null || !row.gfUrl || !isGoogleFlightsUrl(row.gfUrl)) return false;
  return row.gfPriceTwd * 100 <= row.medianPriceTwd * (100 - minDiscountPct);
}

function taipeiDateLabel(date: Date): string {
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).format(date);
}

function buildNewsletterSubject(deals: { destination: string }[], date: Date): string {
  const top = deals[0]?.destination ?? "精選航線";
  return `✈️ 旅遊達人電子報｜${taipeiDateLabel(date)} 台灣出發大折扣：${top}`;
}

type IssueRow = typeof schema.newsletterIssues.$inferSelect;

function toIssueOut(row: IssueRow): z.infer<typeof newsletterIssueOut> {
  const snapshots = parseSnapshots(row.dealSnapshots);
  return {
    id: row.id,
    subject: row.subject,
    preheader: row.preheader,
    destinations: snapshots.map((s) => s.destination),
    bigCount: row.bigCount,
    totalCount: row.totalCount,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
  };
}

function parseSnapshots(json: string): { destination: string; routeKey: string }[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter(
      (v): v is { destination: string; routeKey: string } =>
        typeof v === "object" && v != null && "destination" in v && "routeKey" in v,
    ) as { destination: string; routeKey: string }[];
  } catch {
    return [];
  }
}

const foodOut = z.object({
  name: z.string(),
  area: z.string(),
  nearSight: z.string().nullable(),
  mealTime: z.string(),
  pairing: z.string(),
  priceBand: z.string().nullable(),
  shopName: z.string().nullable(),
  // Verified shop facts (user rule: a food entry must name a concrete shop
  // — original + Chinese name — its opening hours incl. closed days, and a
  // tappable Google Maps link; never just a dish name). shopName and
  // openingHours are required for an item to survive saveDeals; mapsUrl is
  // the shop's Google Maps search link (server-built from shop name + city
  // when the research did not supply one, format prescribed by the user:
  // https://www.google.com/maps/search/?api=1&query=<店名+城市, encoded>).
  openingHours: z.string().nullable(),
  mapsUrl: z.string().nullable(),
  note: z.string().nullable(),
  isSeasonal: z.boolean(),
});

const foodIn = z.object({
  name: z.string().min(1).max(80),
  area: z.string().min(1).max(120),
  nearSight: z.string().max(200).nullable().optional(),
  mealTime: z.string().min(1).max(30),
  pairing: z.string().min(1).max(240),
  priceBand: z.string().max(80).nullable().optional(),
  shopName: z.string().max(80).nullable().optional(),
  openingHours: z.string().max(120).nullable().optional(),
  mapsUrl: z.string().url().max(2000).nullable().optional(),
  note: z.string().max(160).nullable().optional(),
  isSeasonal: z.boolean().default(false),
});

type Food = z.infer<typeof foodOut>;

/** Google Maps shop link in the exact format the user prescribed. */
function buildMapsUrl(shopName: string, city: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${shopName} ${city}`)}`;
}

function parseFoods(json: string, city?: string): Food[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    const out: Food[] = [];
    for (const v of value) {
      if (typeof v !== "object" || v == null) continue;
      const f = v as Record<string, unknown>;
      if (typeof f.name !== "string" || typeof f.area !== "string" || typeof f.pairing !== "string") continue;
      // Read-side enforcement of the concrete-shop rule: entries saved
      // before it existed (dish name + area only) are not exposed at all —
      // the user rejected dish-only food lists, so they stay hidden until
      // a refresh replaces them with verified shops. Legacy field names
      // (hours/mapUrl) are accepted; a missing mapsUrl is rebuilt from
      // the verified shop name + destination city.
      const shopName = typeof f.shopName === "string" && f.shopName.trim() ? f.shopName : null;
      const openingHours =
        (typeof f.openingHours === "string" && f.openingHours.trim() ? f.openingHours : null) ??
        (typeof f.hours === "string" && f.hours.trim() ? f.hours : null);
      const storedMaps =
        (typeof f.mapsUrl === "string" && f.mapsUrl.trim() ? f.mapsUrl : null) ??
        (typeof f.mapUrl === "string" && f.mapUrl.trim() ? f.mapUrl : null);
      if (!shopName || !openingHours) continue;
      const mapsUrl = storedMaps ?? (city ? buildMapsUrl(shopName, city) : null);
      if (!mapsUrl) continue;
      out.push({
        name: f.name,
        area: f.area,
        nearSight: typeof f.nearSight === "string" ? f.nearSight : null,
        mealTime: typeof f.mealTime === "string" ? f.mealTime : "午餐",
        pairing: f.pairing,
        priceBand: typeof f.priceBand === "string" ? f.priceBand : null,
        shopName,
        openingHours,
        mapsUrl,
        note: typeof f.note === "string" ? f.note : null,
        isSeasonal: f.isSeasonal === true,
      });
    }
    return out.slice(0, 4);
  } catch {
    return [];
  }
}

const dealOut = z.object({
  id: z.number(),
  origin: z.string(),
  destination: z.string(),
  country: z.string(),
  airline: z.string().nullable(),
  priceTwd: z.number().nullable(),
  priceNote: z.string().nullable(),
  typicalPriceTwd: z.number().nullable(),
  discountPct: z.number().nullable(),
  isBig: z.boolean(),
  travelMonth: z.string(),
  travelWindow: z.string().nullable(),
  bookBy: z.string().nullable(),
  highlights: z.array(z.string()),
  sights: z.array(z.string()),
  sourceUrl: z.string(),
  sourceName: z.string().nullable(),
  imageUrl: z.string().nullable(),
  imageSubject: z.string().nullable(),
  imageCaption: z.string().nullable(),
  imageMatches: z.string().nullable(),
  foods: z.array(foodOut),
  // Google Flights live check + recent-median baseline (see schema.ts).
  gfPriceTwd: z.number().nullable(),
  gfAirline: z.string().nullable(),
  gfDepartDate: z.string().nullable(),
  gfReturnDate: z.string().nullable(),
  gfUrl: z.string().nullable(),
  gfNote: z.string().nullable(),
  gfCheckedAt: z.string().nullable(),
  medianPriceTwd: z.number().nullable(),
  medianSampleCount: z.number(),
  discountVsMedianPct: z.number().nullable(),
  favorite: z.boolean(),
  foundAt: z.string(),
  newsletterEligible: z.boolean(),
  newsletterSent: z.boolean(),
});

const dealIn = z.object({
  origin: z.string().min(1).max(40),
  destination: z.string().min(1).max(60),
  country: z.string().min(1).max(60),
  airline: z.string().max(60).nullable().optional(),
  priceTwd: z.number().int().positive().max(10_000_000).nullable().optional(),
  priceNote: z.string().max(80).nullable().optional(),
  typicalPriceTwd: z.number().int().positive().max(10_000_000).nullable().optional(),
  discountPct: z.number().int().min(1).max(95).nullable().optional(),
  travelMonth: z.string().min(4).max(20),
  travelWindow: z.string().max(120).nullable().optional(),
  bookBy: z.string().max(120).nullable().optional(),
  highlights: z.array(z.string().max(200)).max(6).default([]),
  sights: z.array(z.string().max(120)).max(6).default([]),
  sourceUrl: z.string().url().max(2000),
  sourceName: z.string().max(80).nullable().optional(),
  imageUrl: z.string().url().max(2000).nullable().optional(),
  // Required together with imageUrl: what the photo actually depicts, the
  // caption to show under it, and the exact highlights/sights entry it
  // illustrates. saveDeals drops the image when any of these is missing or
  // when imageMatches is not one of this deal's own highlights/sights.
  imageSubject: z.string().max(120).nullable().optional(),
  imageCaption: z.string().max(160).nullable().optional(),
  imageMatches: z.string().max(200).nullable().optional(),
  foods: z.array(foodIn).max(4).default([]),
  // Google Flights live price check: gfPriceTwd (cheapest roundtrip
  // tax-included TWD price actually seen on Google Flights for this route)
  // and gfUrl (the Google Flights search-results URL, copied verbatim) are
  // required together — saveDeals drops the whole gf_* group when either is
  // missing or gfUrl is not a Google Flights page. Leave all gf_* empty when
  // the route could not be checked; never copy the source price into them.
  gfPriceTwd: z.number().int().positive().max(10_000_000).nullable().optional(),
  gfAirline: z.string().max(60).nullable().optional(),
  gfDepartDate: z.string().max(20).nullable().optional(),
  gfReturnDate: z.string().max(20).nullable().optional(),
  gfUrl: z.string().url().max(3000).nullable().optional(),
  gfNote: z.string().max(240).nullable().optional(),
});

type DealRow = typeof schema.deals.$inferSelect;

function parseList(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * A stored photo counts as verified only when it is bound to the content:
 * it has a subject, a caption, and an `imageMatches` that is exactly one of
 * the deal's own highlights or sights. Anything else (including every row
 * saved before this binding existed) is treated as imageless, so a generic
 * or unverified destination photo is never shown as if it depicted the
 * festival/sight being introduced.
 */
function hasVerifiedImage(row: DealRow): boolean {
  if (!row.imageBlobKey || !row.imageSubject || !row.imageCaption || !row.imageMatches) {
    return false;
  }
  const pool = [...parseList(row.highlights), ...parseList(row.sights)];
  return pool.includes(row.imageMatches);
}

/**
 * A claimed Google Flights price counts only with a real Google Flights
 * search URL (google.* host, /travel/flights path) copied from the page the
 * research agent actually read. Anything else drops the whole gf_* group,
 * so a price can never be labeled Google Flights without the check.
 */
function isGoogleFlightsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      /^([a-z0-9-]+\.)*google\.(com|com\.tw|co\.[a-z]{2}|[a-z]{2})$/.test(parsed.hostname) &&
      parsed.pathname.startsWith("/travel/flights")
    );
  } catch {
    return false;
  }
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return upper;
  return Math.round(((sorted[mid - 1] ?? upper) + upper) / 2);
}

/** Asia/Taipei calendar-day key (YYYY-MM-DD) for one-history-row-per-day. */
function taipeiDateKey(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

async function toDealOut(
  ctx: Ctx,
  row: DealRow,
  opts?: { minDiscountPct?: number; sentKeys?: Set<string> },
): Promise<z.infer<typeof dealOut>> {
  const verified = hasVerifiedImage(row);
  const gfVerified = row.gfPriceTwd != null && !!row.gfUrl && isGoogleFlightsUrl(row.gfUrl);
  return {
    id: row.id,
    origin: row.origin,
    destination: row.destination,
    country: row.country,
    airline: row.airline,
    priceTwd: row.priceTwd,
    priceNote: row.priceNote,
    typicalPriceTwd: row.typicalPriceTwd,
    discountPct: row.discountPct,
    // 大折扣 badge follows the live median trigger, not the stored flag, so
    // it always matches the configured threshold.
    isBig: isNewsletterEligible(row, opts?.minDiscountPct ?? MEDIAN_TRIGGER_PCT),
    travelMonth: row.travelMonth,
    travelWindow: row.travelWindow,
    bookBy: row.bookBy,
    highlights: parseList(row.highlights),
    sights: parseList(row.sights),
    sourceUrl: row.sourceUrl,
    sourceName: row.sourceName,
    imageUrl: verified && row.imageBlobKey ? await ctx.blobs.getUrl(row.imageBlobKey) : null,
    imageSubject: verified ? row.imageSubject : null,
    imageCaption: verified ? row.imageCaption : null,
    imageMatches: verified ? row.imageMatches : null,
    foods: parseFoods(row.foods ?? "[]", row.destination),
    // Re-check the Google Flights binding on read, same as the photo rule.
    gfPriceTwd: gfVerified ? row.gfPriceTwd : null,
    gfAirline: gfVerified ? row.gfAirline : null,
    gfDepartDate: gfVerified ? row.gfDepartDate : null,
    gfReturnDate: gfVerified ? row.gfReturnDate : null,
    gfUrl: gfVerified ? row.gfUrl : null,
    gfNote: gfVerified ? row.gfNote : null,
    gfCheckedAt: gfVerified && row.gfCheckedAt ? row.gfCheckedAt.toISOString() : null,
    medianPriceTwd: row.medianPriceTwd,
    medianSampleCount: row.medianSampleCount,
    // Only meaningful against a verified Google Flights price (same basis
    // as the median samples); hide legacy source-price-based values.
    discountVsMedianPct: gfVerified ? row.discountVsMedianPct : null,
    favorite: row.favorite === 1,
    foundAt: row.foundAt.toISOString(),
    newsletterEligible: isNewsletterEligible(row, opts?.minDiscountPct ?? MEDIAN_TRIGGER_PCT),
    newsletterSent: opts?.sentKeys ? opts.sentKeys.has(row.routeKey) : false,
  };
}

export const Actions = {
  listDeals: defineAction({
    description:
      "Lists the stored Taiwan-departure flight deals (furthest below the recent median first), each with its Google Flights live price check when the daily research verified one (gfPriceTwd cheapest roundtrip tax-included TWD price actually seen on Google Flights, gfAirline, gfDepartDate/gfReturnDate, gfUrl the Google Flights search link, gfNote, gfCheckedAt; all null when the route could not be checked — never backfilled from the source price), the route's recent-median baseline from prior days' Google Flights checks (medianPriceTwd + medianSampleCount, set only with at least 3 prior samples, and signed discountVsMedianPct computed from the verified Google Flights price; this is our own accumulated baseline, not a source-stated regular price, and it is the newsletter trigger: newsletterEligible/isBig mean the Google Flights price is at or below the configured fold of the median — settings.minDiscountPct percent below it, default 20 = 8 fold), each destination's highlights for its travel month, a verified photo only when it depicts one of that deal's own highlights/sights (imageSubject/imageCaption/imageMatches; otherwise imageUrl is null), 3-4 itinerary-paired local foods per deal, each a concrete verified shop (foods: name, area, nearSight, mealTime, pairing, shopName (original + Chinese), openingHours incl. closed days, mapsUrl Google Maps link, verified-only priceBand, spice/ingredient note, isSeasonal), the user's watchlist and starred deals, the deal-refresh status, and the email newsletter state: settings, which deals qualify for the next email and whether they were already sent, counts, and the recent newsletter issue archive.",
    request: z.object({
      limit: z.number().int().positive().max(100).default(50),
    }),
    response: z.object({
      deals: z.array(dealOut),
      watchlist: z.array(z.object({ id: z.number(), name: z.string() })),
      status: refreshStatusSchema,
      newsletter: z.object({
        settings: newsletterSettingsOut,
        unsentBigCount: z.number(),
        totalSentCount: z.number(),
        lastSentAt: z.string().nullable(),
        issues: z.array(newsletterIssueOut),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const settings = await getNewsletterSettings(db);
      const sentRows = await db.select().from(schema.newsletterSentRoutes);
      const sentKeys = new Set(sentRows.map((r) => r.routeKey));
      const rows = await db
        .select()
        .from(schema.deals)
        .orderBy(desc(schema.deals.favorite), desc(schema.deals.discountVsMedianPct), desc(schema.deals.foundAt))
        .limit(args.limit);
      const watch = await db.select().from(schema.watchlist).orderBy(asc(schema.watchlist.id));
      const issueRows = await db
        .select()
        .from(schema.newsletterIssues)
        .orderBy(desc(schema.newsletterIssues.id))
        .limit(10);
      const unsentBigCount = rows.filter(
        (r) => isNewsletterEligible(r, settings.minDiscountPct) && !sentKeys.has(r.routeKey),
      ).length;
      const lastSent = issueRows.find((i) => i.status === "sent" && i.sentAt);
      return {
        deals: await Promise.all(
          rows.map((row) => toDealOut(ctx, row, { minDiscountPct: settings.minDiscountPct, sentKeys })),
        ),
        watchlist: watch.map((w) => ({ id: w.id, name: w.name })),
        status: await refreshStatus(ctx, DEALS_REFRESH),
        newsletter: {
          settings: toSettingsOut(settings),
          unsentBigCount,
          totalSentCount: sentRows.length,
          lastSentAt: lastSent?.sentAt ? lastSent.sentAt.toISOString() : null,
          issues: issueRows.map(toIssueOut),
        },
      };
    },
  }),

  refreshDeals: defineAction({
    description:
      "Starts a background research pass for current flight deals departing from Taiwan, including a Google Flights live price check for each candidate route; results arrive through saveDeals and the stored deals update when the research finishes. This is the action the daily 06:30 schedule runs.",
    request: z.object({}),
    response: z.object({ status: refreshStatusSchema }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const watch = await db.select().from(schema.watchlist).orderBy(asc(schema.watchlist.id));
      const watchNote = watch.length
        ? `使用者特別想追蹤這些目的地，請優先查它們的票價，沒有特價也要在結果中說明查過但無大折扣時直接省略（不要編造）：${watch.map((w) => w.name).join("、")}。`
        : "使用者尚未指定追蹤目的地，請以台灣出發最熱門的旅遊航點為主（日本、韓國、東南亞、港澳，以及有大折扣的長程線）。";
      const status = await startBackgroundRefresh(ctx, DEALS_REFRESH, {
        label: "機票優惠",
        expectsAction: "saveDeals",
        message: [
          "你是一位台灣機票獵人。請上網研究「現在」從台灣出發（台北桃園/松山、高雄、台中、台南等台灣機場）的機票大折扣，並把成果透過 saveDeals 動作回傳。",
          watchNote,
          "研究方式：用 web search 與開頁閱讀台灣機票優惠整理站（例如 heywakeup.com.tw 的機票優惠整理、the-frequent-traveler.com.tw 的每日便宜機票排行榜）與各航空公司官網促銷頁（虎航、樂桃、酷航、捷星、星宇、長榮、華航、國泰等），只收錄同時滿足以下條件的優惠：(1) 台灣出發；(2) 有具體價格（新台幣）或明寫的折扣幅度；(3) 有可出發的旅遊期間或月份；(4) 促銷仍在販售期內或即將開賣。過期促銷、只有模糊形容（例如只寫「下殺」卻沒有數字）的不要收。",
          "Google Flights 即時查價（使用者要求加入每日更新，這是硬步驟，不是選配）：候選優惠找齊後，逐筆到 Google Flights 查即時價格再回傳。做法：打開 Google Flights（google.com/travel/flights），以該筆的出發城市/機場 → destination 搜尋來回、1 位成人、經濟艙、幣別台幣（TWD）；travelWindow 有明確出發/回程日期就用那組日期，只有月份就用 Google Flights 的日期格/價格日曆挑該旅遊月份裡最便宜的來回日期組合（停留天數與來源相近即可）。記錄查到的最便宜合理來回含稅總價：gfPriceTwd（台幣整數，照頁面顯示；頁面顯示外幣就先把幣別切換為 TWD 再讀，不要自己換算）、gfAirline（這個價格的航空公司）、gfDepartDate 與 gfReturnDate（YYYY-MM-DD）、gfUrl（你實際看到這個價格的那個 Google Flights 搜尋結果頁 URL，逐字照抄瀏覽器網址列）、gfNote（直飛或轉機次數；Google Flights 若顯示價格提示（例如「目前價格偏低」或通常價格範圍）照頁面寫進來；都沒有就留空）。硬規則：gfPriceTwd 與 gfUrl 必須同時填，saveDeals 會檢查 gfUrl 確實是 Google Flights 頁面，缺一或不是就整組丟棄；查不到（頁面被擋、該航線查無航班、價格沒有顯示）就五個 gf 欄位全部留空，絕對不要拿來源價格、其他網站價格或印象編造 Google Flights 價格。來源價格與 Google Flights 價格不同是正常的，兩者都照實填、不要互相覆蓋；若 Google Flights 查到的最便宜價格明顯高於來源價（高出三成以上），在 gfNote 加註「Google Flights 查到的最低價明顯高於來源價，來源價可能已售完或有限定條件」。回傳的每一筆都要查（最多 12 筆）；時間有限時優先查追蹤目的地與折扣最大的，查不完的留空、不要猜。查到的 Google Flights 價格會被累積成同航線的近期中位價基準，而且電子報觸發就是拿這個即時價跟中位價比（低於或等於中位價 8 折就寄信），所以價格與日期務必照實，不要挑異常低、實際訂不到的價格，也不要為了湊折扣壓低價格。",
          "每一筆優惠請填：origin（出發地，如「台北桃園」）、destination（目的地城市）、country（國家）、airline（航空公司，不確定留空）、priceTwd（台幣價格，只有來源明寫才填）、priceNote（價格基礎，照來源寫法，例如「來回含稅」「單程未稅」「來回未稅」）、typicalPriceTwd（來源有提到平常/原價才填）、discountPct（來源明寫折扣百分比才填）、travelMonth（旅遊月份，格式 YYYY-MM）、travelWindow（可出發期間文字，照來源）、bookBy（訂票截止，照來源）、sourceUrl（你實際讀到這筆優惠的那一頁 URL，逐字照抄）、sourceName（來源站名）。travelWindow 請寫成一整段可讀的完整日期範圍（例如「2027/02/20 出發 → 02/27 回程」或來源寫的完整可出發區間），不要縮寫成看不懂的短碼；來源只給月份就照寫月份範圍，不要自己編日期。",
          "每筆優惠還要附 destination 在 travelMonth 當月的亮點：highlights 填 2–4 條該月份才有的好玩好看（祭典、季節景色、花季/楓紅/雪祭、展覽、市集等，要查證該月份確實有，不要把其他月份的活動搬過來），sights 填 2–4 個該目的地最值得看的景點。全部用繁體中文。",
          "每筆優惠還要附 foods「跟著行程吃」美食 3–4 樣（使用者要求美食要能搭上行程，而且必須具體到店家——不能只寫品項名稱）：每樣都必須是一間查證過的具體店家，以下欄位缺一不可，saveDeals 會丟棄缺 shopName 或 openingHours 的美食：(1) shopName（店名，原文＋中文並列，例如「スープカレーGARAKU（湯咖哩 GARAKU）」；只有中文通稱的店就寫中文名）；(2) openingHours（營業時間與休息日，必須照 Google Maps 或官網實際查證後照寫，例如「11:30–21:00（週三公休）」「09:00–18:00（無公休）」——沒查證到確切時間不要猜，換一間查得到的店）；(3) mapsUrl（這間店的 Google Maps 連結，固定用這個格式：https://www.google.com/maps/search/?api=1&query= 後面接「店名原文＋目的地城市」做 URL encode 的查詢字串，例如 query=%E3%82%B9%E3%83%BC%E3%83%97%E3%82%AB%E3%83%AC%E3%83%BCGARAKU%20%E6%9C%AD%E5%B9%8C；留空的話伺服器會用 shopName＋城市自動補上同格式連結）；(4) name（在這間店要吃的招牌料理名，繁體中文）。查證方式：用 web search 或 places 搜尋「景點附近＋料理」找到店家後，核對店名與營業時間確實存在且正確；查證不了的店就換一間，不要硬湊，也絕對不要編造店名或營業時間。其餘欄位：area（店在哪一區/哪個市場/老街/夜市）、nearSight（它靠近這筆的哪一個景點或祭典——逐字照抄 sights 或 highlights 其中一條，店必須真的在那附近或同動線上）、mealTime（適合哪一餐，只填：早餐/午餐/下午茶/晚餐/宵夜/點心 其中一個）、pairing（一句話寫明怎麼搭行程：例如「逛完大通公園雪祭會場回札幌站路上順路吃，熱湯正好暖身，步行動線不繞路」——要具體到順路程度與時機，不要只寫『很有名』）、isSeasonal（是否為 travelMonth 當月季節限定，是就 true，並在 pairing 或 note 裡點明限定原因）、note（辣度與特殊食材提醒，例如『湯咖哩可選辣度，含海鮮高湯』『含花生/蝦醬，過敏要注意』，沒有就留空）、priceBand（價位帶，只有查證過才填，寫明幣別與約略範圍）。優先順序：(1) 當月季節限定食材/限定料理的店；(2) 傳統市場、老街、夜市裡的老店；(3) 就在景點/祭典會場附近、不用專程繞路的代表店家。不要列跟行程景點完全無關、要專程跨區去吃的店。",
          "圖片必須跟介紹的內容一致（使用者特別要求，這是硬規則）：每筆優惠最多附一張照片，而且這張照片必須實際拍到這筆優惠 highlights 或 sights 裡的某一個東西本身——例如 highlights 寫札幌雪祭，照片就要是雪祭的雪雕；sights 寫廣安大橋，照片就要是廣安大橋夜景。不能用同城市的泛用風景照、其他景點的照片、機場/飛機/飯店示意圖充數。選圖步驟：(1) 先決定這筆要介紹哪一個亮點或景點；(2) 用 image search 以「目的地＋那個祭典/景點名稱＋月份或季節」搜尋，打開候選照片的來源頁，逐張核對畫面內容確實是那個東西才採用；(3) 填 imageUrl（照片直連 URL，不要猜、不要用會過期的簽名 CDN 連結）、imageSubject（照片實際拍到的東西，繁體中文，例如「札幌雪祭大通公園雪雕」）、imageCaption（顯示在照片下方的圖說，一句話標明拍的是什麼、在哪裡，例如「照片：札幌雪祭大通公園會場的雪雕」）、imageMatches（逐字照抄這張照片對應的那一條 highlights 或 sights 文字，必須與你填的 highlights/sights 其中一條完全相同）。四個欄位缺一不可：只要 imageUrl 有值，imageSubject、imageCaption、imageMatches 都必須填，否則 saveDeals 會直接丟棄這張照片。若找不到能確認吻合的照片，四個欄位全部留空——寧可不放圖，也不要放對不上的圖。",
          "最多回傳 12 筆，折扣最大、最值得飛的排前面。查不到任何符合條件的優惠時，不要呼叫 saveDeals 編造資料，直接結束並說明原因。",
        ].join("\n\n"),
      });
      return { status };
    },
  }),

  saveDeals: defineAction({
    description:
      "Saves the researched Taiwan-departure flight deals, replacing the previous non-starred deal set; starred deals and their stars carry over. A claimed Google Flights price is kept only with a real Google Flights URL, is recorded into the per-route price history (one sample per route per day), and each deal gets the route's recent-median baseline from prior samples (the newsletter trigger baseline: Google Flights price at or below 8 fold of the median by default). Called by the background research task.",
    request: z.object({
      deals: z.array(dealIn).min(1).max(12),
    }),
    response: z.object({ saved: z.number(), status: refreshStatusSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Dedupe by route identity, keeping the first (best) entry per route.
      const seen = new Set<string>();
      const unique = args.deals.filter((d) => {
        const key = routeKeyOf(d);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      // Prior Google Flights samples per route pair, for the recent-median
      // baseline and the one-sample-per-route-per-day history rule. Today's
      // own check never counts toward its own median.
      const historyRows = await db.select().from(schema.priceHistory);
      const samplesByPair = new Map<string, number[]>();
      const pairsRecordedToday = new Set<string>();
      const todayKey = taipeiDateKey(new Date());
      for (const h of historyRows) {
        if (taipeiDateKey(h.checkedAt) === todayKey) {
          pairsRecordedToday.add(h.routePair);
          continue;
        }
        const list = samplesByPair.get(h.routePair) ?? [];
        list.push(h.priceTwd);
        samplesByPair.set(h.routePair, list);
      }
      // Own the destination photos: fetch bytes now, keep only the blob key.
      // Image-content binding is enforced here, not just in the prompt: a
      // photo is kept only when subject + caption are present AND
      // imageMatches is exactly one of this deal's own highlights/sights.
      // Otherwise the image is dropped entirely (imageless card) rather
      // than shown mismatched. Foods are likewise kept only when they are
      // tied to the itinerary AND name a concrete verified shop: shopName
      // (original + Chinese) and openingHours (incl. closed days) are
      // required — dish-only entries are dropped. mapsUrl is stored as
      // given, or built server-side from shop name + destination city in
      // the user's prescribed Google Maps search format.
      const prepared = await Promise.all(
        unique.map(async (d, i) => {
          const pool = [...d.highlights, ...d.sights];
          const imageVerified =
            !!d.imageUrl &&
            !!d.imageSubject?.trim() &&
            !!d.imageCaption?.trim() &&
            !!d.imageMatches &&
            pool.includes(d.imageMatches);
          const foods = (d.foods ?? [])
            .filter(
              (f) =>
                f.name.trim() &&
                f.area.trim() &&
                f.pairing.trim() &&
                // Concrete-shop rule: an entry without a verified shop name
                // or opening hours is just a dish name — the user explicitly
                // rejected those, so drop the entry.
                !!f.shopName?.trim() &&
                !!f.openingHours?.trim(),
            )
            .slice(0, 4)
            .map((f) => {
              const shopName = f.shopName?.trim() ?? "";
              return {
                name: f.name.trim(),
                area: f.area.trim(),
                nearSight: f.nearSight && pool.includes(f.nearSight) ? f.nearSight : (f.nearSight?.trim() ?? null),
                mealTime: f.mealTime.trim(),
                pairing: f.pairing.trim(),
                priceBand: f.priceBand?.trim() ? f.priceBand.trim() : null,
                shopName,
                openingHours: f.openingHours?.trim() ?? null,
                mapsUrl: f.mapsUrl?.trim() ? f.mapsUrl.trim() : buildMapsUrl(shopName, d.destination),
                note: f.note?.trim() ? f.note.trim() : null,
                isSeasonal: f.isSeasonal === true,
              };
            });
          // Google Flights binding, enforced like the photo rule: price and
          // a real Google Flights URL together, or the whole group is null.
          const gfVerified = d.gfPriceTwd != null && !!d.gfUrl && isGoogleFlightsUrl(d.gfUrl);
          const routePair = `${d.origin}|${d.destination}`;
          const priorSamples = samplesByPair.get(routePair) ?? [];
          const medianPriceTwd =
            priorSamples.length >= MEDIAN_MIN_SAMPLES ? medianOf(priorSamples) : null;
          // The median comparison uses the verified Google Flights price
          // only — the samples are Google Flights roundtrip tax-included
          // prices, so comparing a source price (maybe one-way / tax
          // excluded) against them could fake an 8-fold trigger.
          const gfPrice = gfVerified ? (d.gfPriceTwd ?? null) : null;
          return {
            deal: d,
            routeKey: routeKeyOf(d),
            routePair,
            imageBlobKey: imageVerified && d.imageUrl ? await storeImage(ctx, d.imageUrl, i) : null,
            imageSubject: imageVerified ? (d.imageSubject?.trim() ?? null) : null,
            imageCaption: imageVerified ? (d.imageCaption?.trim() ?? null) : null,
            imageMatches: imageVerified ? (d.imageMatches ?? null) : null,
            foods,
            gfPriceTwd: gfVerified ? (d.gfPriceTwd ?? null) : null,
            gfAirline: gfVerified ? (d.gfAirline?.trim() ? d.gfAirline.trim() : null) : null,
            gfDepartDate: gfVerified ? (d.gfDepartDate?.trim() ? d.gfDepartDate.trim() : null) : null,
            gfReturnDate: gfVerified ? (d.gfReturnDate?.trim() ? d.gfReturnDate.trim() : null) : null,
            gfUrl: gfVerified ? (d.gfUrl ?? null) : null,
            gfNote: gfVerified ? (d.gfNote?.trim() ? d.gfNote.trim() : null) : null,
            medianPriceTwd,
            medianSampleCount: priorSamples.length,
            discountVsMedianPct:
              medianPriceTwd != null && gfPrice != null
                ? Math.round((1 - gfPrice / medianPriceTwd) * 100)
                : null,
            recordHistory: gfVerified && !pairsRecordedToday.has(routePair),
          };
        }),
      );
      const status = await finishBackgroundRefresh(ctx, DEALS_REFRESH, {
        label: "機票優惠",
        data: prepared,
        save: async (rows) => {
          const existing = await db.select().from(schema.deals);
          const starredKeys = new Set(existing.filter((r) => r.favorite === 1).map((r) => r.routeKey));
          const statements: BatchItem<"sqlite">[] = [
            db.delete(schema.deals).where(eq(schema.deals.favorite, 0)),
            ...rows.map((row) => {
              const pct = discountOf(row.deal);
              return db.insert(schema.deals).values({
                routeKey: row.routeKey,
                origin: row.deal.origin,
                destination: row.deal.destination,
                country: row.deal.country,
                airline: row.deal.airline ?? null,
                priceTwd: row.deal.priceTwd ?? null,
                priceNote: row.deal.priceNote ?? null,
                typicalPriceTwd: row.deal.typicalPriceTwd ?? null,
                discountPct: pct,
                // Stored flag mirrors the default median trigger (8 fold);
                // reads recompute it against the configured threshold.
                isBig:
                  row.medianPriceTwd != null &&
                  row.gfPriceTwd != null &&
                  row.gfPriceTwd * 100 <= row.medianPriceTwd * (100 - MEDIAN_TRIGGER_PCT)
                    ? 1
                    : 0,
                travelMonth: row.deal.travelMonth,
                travelWindow: row.deal.travelWindow ?? null,
                bookBy: row.deal.bookBy ?? null,
                highlights: JSON.stringify(row.deal.highlights),
                sights: JSON.stringify(row.deal.sights),
                sourceUrl: row.deal.sourceUrl,
                sourceName: row.deal.sourceName ?? null,
                imageBlobKey: row.imageBlobKey,
                imageSubject: row.imageSubject,
                imageCaption: row.imageCaption,
                imageMatches: row.imageMatches,
                foods: JSON.stringify(row.foods),
                gfPriceTwd: row.gfPriceTwd,
                gfAirline: row.gfAirline,
                gfDepartDate: row.gfDepartDate,
                gfReturnDate: row.gfReturnDate,
                gfUrl: row.gfUrl,
                gfNote: row.gfNote,
                gfCheckedAt: row.gfPriceTwd != null ? new Date() : null,
                medianPriceTwd: row.medianPriceTwd,
                medianSampleCount: row.medianSampleCount,
                discountVsMedianPct: row.discountVsMedianPct,
                favorite: starredKeys.has(row.routeKey) ? 1 : 0,
              });
            }),
            // One Google Flights sample per route pair per day feeds the
            // recent-median baseline; same-day repeats don't stack.
            ...rows
              .filter(
                (row, index) =>
                  row.recordHistory &&
                  row.gfPriceTwd != null &&
                  rows.findIndex((r) => r.routePair === row.routePair) === index,
              )
              .map((row) =>
                db.insert(schema.priceHistory).values({
                  routePair: row.routePair,
                  origin: row.deal.origin,
                  destination: row.deal.destination,
                  priceTwd: row.gfPriceTwd ?? 0,
                  source: "google_flights",
                }),
              ),
          ];
          const [first, ...rest] = statements;
          if (first) await db.batch([first, ...rest]);
        },
      });
      ctx.invalidateQueries();
      return { saved: prepared.length, status };
    },
  }),

  toggleFavorite: defineAction({
    description: "Stars or unstars one stored flight deal; starred deals survive later refreshes.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ id: z.number(), favorite: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.deals).where(eq(schema.deals.id, args.id));
      if (!row) throw new Error("找不到這筆優惠，可能已被新的搜尋結果取代。");
      const next = row.favorite === 1 ? 0 : 1;
      await db.update(schema.deals).set({ favorite: next }).where(eq(schema.deals.id, args.id));
      ctx.invalidateQueries();
      return { id: args.id, favorite: next === 1 };
    },
  }),

  addWatch: defineAction({
    description: "Adds a destination to the tracking watchlist so future deal research prioritizes it.",
    request: z.object({ name: z.string().trim().min(1).max(30) }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [inserted] = await db.insert(schema.watchlist).values({ name: args.name }).returning();
      if (!inserted) throw new Error("加入追蹤清單失敗，請再試一次。");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  removeWatch: defineAction({
    description: "Removes a destination from the tracking watchlist.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.watchlist).where(eq(schema.watchlist.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateNewsletterSettings: defineAction({
    description:
      "Updates the email newsletter subscription: whether the daily email is on, and the median-trigger threshold — how many percent below the route's recent-median baseline (from at least 3 prior daily Google Flights checks) the verified Google Flights price must be for a deal to be emailed. Default 20, i.e. at or below 8 fold of the median.",
    request: z.object({
      enabled: z.boolean(),
      minDiscountPct: z.number().int().min(10).max(80),
    }),
    response: z.object({ settings: newsletterSettingsOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await getNewsletterSettings(db);
      const [updated] = await db
        .update(schema.newsletterSettings)
        .set({
          enabled: args.enabled ? 1 : 0,
          minDiscountPct: args.minDiscountPct,
          updatedAt: new Date(),
        })
        .where(eq(schema.newsletterSettings.id, 1))
        .returning();
      if (!updated) throw new Error("電子報設定更新失敗，請再試一次。");
      ctx.invalidateQueries();
      return { settings: toSettingsOut(updated) };
    },
  }),

  sendNewsletterNow: defineAction({
    description:
      "Manually sends the current email newsletter edition now: if there are new big-discount deals under the median trigger (verified Google Flights price at or below the configured fold of the route's recent-median baseline — default 8 fold, i.e. at least 20% below a median built from at least 3 prior daily checks — and not emailed before), it creates a pending issue and starts a background agent to email it to the user's verified mailbox and report back through confirmNewsletterSent. If there is nothing new to send, it records a skipped issue instead.",
    request: z.object({}),
    response: z.object({
      outcome: z.enum(["pending_send", "skipped"]),
      message: z.string(),
      issue: newsletterIssueOut.nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const settings = await getNewsletterSettings(db);
      if (settings.enabled !== 1) {
        throw new Error("電子報目前是暫停狀態，先打開訂閱再寄送。");
      }
      const sentRows = await db.select().from(schema.newsletterSentRoutes);
      const sentKeys = new Set(sentRows.map((r) => r.routeKey));
      const rows = await db
        .select()
        .from(schema.deals)
        .orderBy(desc(schema.deals.discountVsMedianPct), desc(schema.deals.foundAt));
      const eligible = rows.filter(
        (r) => isNewsletterEligible(r, settings.minDiscountPct) && !sentKeys.has(r.routeKey),
      );
      const now = new Date();
      if (eligible.length === 0) {
        const [issue] = await db
          .insert(schema.newsletterIssues)
          .values({
            subject: `旅遊達人電子報｜${taipeiDateLabel(now)} 今日沒有新的大折扣，未寄送`,
            preheader: "沒有新的大折扣達到門檻，今天不寄信打擾你。",
            dealRouteKeys: "[]",
            dealSnapshots: "[]",
            bigCount: 0,
            totalCount: rows.length,
            status: "skipped",
          })
          .returning();
        ctx.invalidateQueries();
        return {
          outcome: "skipped" as const,
          message: "目前沒有新的大折扣達到電子報門檻，所以沒有寄信。這次檢查已記進寄送紀錄。",
          issue: issue ? toIssueOut(issue) : null,
        };
      }
      const subject = buildNewsletterSubject(eligible, now);
      const top = eligible[0];
      const preheader = top
        ? `${top.origin} → ${top.destination} Google Flights 即時價比近期中位價低 ${top.discountVsMedianPct ?? ""}%，本期共 ${eligible.length} 筆新的大折扣。`
        : `本期共 ${eligible.length} 筆新的大折扣。`;
      const snapshots = eligible.map((r) => ({
        routeKey: r.routeKey,
        origin: r.origin,
        destination: r.destination,
        country: r.country,
        priceTwd: r.priceTwd,
        discountPct: r.discountPct,
        gfPriceTwd: r.gfPriceTwd,
        medianPriceTwd: r.medianPriceTwd,
        discountVsMedianPct: r.discountVsMedianPct,
        travelMonth: r.travelMonth,
      }));
      const [issue] = await db
        .insert(schema.newsletterIssues)
        .values({
          subject,
          preheader,
          dealRouteKeys: JSON.stringify(eligible.map((r) => r.routeKey)),
          dealSnapshots: JSON.stringify(snapshots),
          bigCount: eligible.length,
          totalCount: rows.length,
          status: "pending_send",
        })
        .returning();
      if (!issue) throw new Error("電子報建立失敗，請再試一次。");
      const dealText = eligible
        .map((r, i) => {
          const highlights = parseList(r.highlights);
          const sights = parseList(r.sights);
          const foods = parseFoods(r.foods ?? "[]", r.destination);
          const verifiedImg =
            r.imageBlobKey && r.imageSubject && r.imageCaption && r.imageMatches &&
            [...highlights, ...sights].includes(r.imageMatches);
          const foodLines = foods.map(
            (f, j) =>
              `  美食${j + 1}：${f.name}${f.isSeasonal ? "（當月季節限定）" : ""}｜${f.mealTime}｜區域：${f.area}${f.nearSight ? `｜靠近：${f.nearSight}` : ""}｜搭配行程：${f.pairing}${f.shopName ? `｜店家：${f.shopName}` : "｜店家：無（本樣不要寫進信裡）"}${f.openingHours ? `｜營業時間：${f.openingHours}` : ""}${f.mapsUrl ? `｜Google Maps：${f.mapsUrl}` : ""}${f.priceBand ? `｜價位（已查證）：${f.priceBand}` : ""}${f.note ? `｜提醒：${f.note}` : ""}`,
          );
          return [
            `第 ${i + 1} 筆：${r.origin} → ${r.destination}（${r.country}）`,
            `航空公司：${r.airline ?? "來源未註明"}`,
            `來源價格：${r.priceTwd != null ? `NT$${r.priceTwd.toLocaleString("zh-TW")}` : "見來源"}${r.priceNote ? `（${r.priceNote}）` : ""}${r.typicalPriceTwd != null ? `；來源明寫平常價 NT$${r.typicalPriceTwd.toLocaleString("zh-TW")}（省 ${r.discountPct ?? "—"}%）` : "；來源未明寫平常價，信裡不要寫原價"}`,
            r.gfPriceTwd != null && r.gfUrl && isGoogleFlightsUrl(r.gfUrl)
              ? `Google Flights 即時查價：NT$${r.gfPriceTwd.toLocaleString("zh-TW")}（來回含稅${r.gfAirline ? `，${r.gfAirline}` : ""}${r.gfDepartDate && r.gfReturnDate ? `，${r.gfDepartDate} 出發 → ${r.gfReturnDate} 回程` : ""}${r.gfCheckedAt ? `，${taipeiDateLabel(r.gfCheckedAt)} 查` : ""}）${r.gfNote ? `；備註：${r.gfNote}` : ""}；連結：${r.gfUrl}`
              : `Google Flights 查價：本筆這次更新未查到即時價，信裡不要寫 Google Flights 價格`,
            r.medianPriceTwd != null && r.discountVsMedianPct != null && r.gfPriceTwd != null
              ? `觸發原因（中位價觸發）：近期中位價 NT$${r.medianPriceTwd.toLocaleString("zh-TW")}（我們每天 Google Flights 查價累積的近 ${r.medianSampleCount} 次中位數，不是來源原價，信裡必須這樣明標）；Google Flights 即時價約為中位價的 ${((r.gfPriceTwd / r.medianPriceTwd) * 10).toFixed(1)} 折，比中位價低 ${r.discountVsMedianPct}%`
              : `近期中位價：樣本還不夠（已累積 ${r.medianSampleCount} 次查價），信裡不要寫中位價`,
            `旅遊月份：${r.travelMonth}；可出發期間：${r.travelWindow ?? "見來源"}；訂票截止：${r.bookBy ?? "見來源"}`,
            `當月亮點：${highlights.join("；") || "見來源"}`,
            `必看景點：${sights.join("、") || "見來源"}`,
            verifiedImg
              ? `已驗證照片：拍的是「${r.imageSubject}」，對應介紹「${r.imageMatches}」，圖說必須逐字或近似使用：${r.imageCaption}`
              : `照片：無已驗證且與介紹吻合的照片，本筆不要放圖（不要用泛用風景圖充數）`,
            foods.length ? `跟著行程吃：\n${foodLines.join("\n")}` : `跟著行程吃：本筆暫無資料，不要編造美食`,
            `來源：${r.sourceName ?? "優惠頁面"} ${r.sourceUrl}`,
            `dedupe routeKey：${r.routeKey}`,
          ].join("\n");
        })
        .join("\n\n");
      const result = await ctx.agent.spawnTask(
        [
          "你是 使用者 的旅遊達人 email 電子報編輯。使用者在旅遊達人 space 按了「立即寄送本期」，請把下面這一期電子報寄到他的已驗證 owner 信箱。",
          `寄件身分：Muse Mail（newsletter@example.com）。只寄給 使用者 本人，不要寄給其他任何人，不要附附件。`,
          `主旨必須逐字使用：${subject}`,
          "內文用繁體中文，格式像電子報：開頭一句本期亮點，並點明本期是中位價觸發（Google Flights 即時價低於或等於同航線近期中位價的設定折數，預設 8 折）；每筆優惠一節，含航線、航空公司、來源價格與含稅/未稅標示、Google Flights 即時查價、近期中位價與折數（明標中位價是我們每天查價累積的中位數、不是來源原價；來源有明寫平常價才另外寫）、可出發期間、訂票截止、來源連結，以及目的地在旅遊當月的好玩好看與必看景點。版面硬規則（使用者用 iPhone 內建 Mail 閱讀，上一期旅遊期間被擠成直式一字一行，這是明確投訴）：全信單欄、全寬、由上往下堆疊；價格區塊與旅遊期間各佔一整行、絕對不要用左右雙欄表格或把旅遊期間塞進窄的側欄儲存格；旅遊期間用一整行完整呈現（例如獨立一行『旅遊期間：2027/02/20 出發 → 02/27 回程』），文字不准被壓縮成直式排列；內容寬度 100%（桌機才限制 640px）、左右間距約 20px，不要外層大留白。每節在價格後加一行「Google Flights 即時查價」（下面資料有查到才寫：價格、來回含稅、航空公司、出發/回程日期、查價日期，並把 Google Flights 連結做成可點連結；標為未查到的整行不要寫、不要編造價格）；緊接著加一行觸發說明，照下面資料寫「近期中位價 NT$…（近 N 次查價累積）→ 即時價約 X.X 折、比中位價低 Y%」，並明標中位價是我們累積的查價中位數、不要冒充來源原價。每節再加「跟著行程吃」小節，逐樣列出下面提供的美食，而且必須具體到店家（使用者明確要求，不能只寫品項）：店名、營業時間（含公休日）、Google Maps 連結（做成可點的連結，連結文字用店名或『Google Maps 看位置』）、招牌料理名、適合哪一餐、靠近哪個景點/祭典、怎麼順路搭進行程、當月季節限定標記、辣度/特殊食材提醒；下面資料標為『店家：無』的美食整樣不要寫進信裡；價位帶只有下面資料有寫（已查證）才可以寫，不要自己補店名、營業時間或價格。圖片規則（使用者特別要求）：只有下面標為『已驗證照片』的優惠才能放圖，且照片必須就是該筆介紹的那個祭典/景點本身，放圖時必須附上提供的圖說並標明對應哪一項介紹；標為不要放圖的優惠整節不要放任何照片，不要用 image search 找泛用風景圖充數——若要用新圖，必須用『目的地＋介紹的祭典/景點名稱』搜尋、逐張核對畫面就是介紹的東西、並加圖說，核對不了就不放。最後提醒價格與座位即時變動、訂票前到來源確認，並說明想調整頻率或停止可在 Muse 對話告訴 Muse。所有數字與連結只能用下面提供的資料，不要編造。",
          `本期優惠資料：\n${dealText}`,
          `寄出並確認成功後：(1) 更新 ~/workspace/travel-newsletter/state.json，把這些優惠用「來源 URL＋航線＋價格＋旅遊期間」組成的穩定 key 從 pending 移到 sent（檔案或欄位不存在就建立）；(2) 呼叫本 space 的 confirmNewsletterSent 動作，參數 issueId = ${issue.id}。若寄送結果不確定，不要呼叫 confirmNewsletterSent，保留待確認狀態並說明原因。`,
        ].join("\n\n"),
        { expectsAction: "confirmNewsletterSent", dedupeKey: `newsletter-issue-${issue.id}` },
      );
      if (!result.ok) {
        await db
          .update(schema.newsletterIssues)
          .set({ status: "failed" })
          .where(eq(schema.newsletterIssues.id, issue.id));
        ctx.invalidateQueries();
        throw new Error("電子報寄送任務啟動失敗，請稍後再試一次。");
      }
      ctx.invalidateQueries();
      return {
        outcome: "pending_send" as const,
        message: `本期電子報已開始寄送（${eligible.length} 筆新的大折扣），寄出後會記進寄送紀錄。`,
        issue: toIssueOut(issue),
      };
    },
  }),

  confirmNewsletterSent: defineAction({
    description:
      "Confirms a newsletter issue was actually emailed; marks the issue sent and records its routes in the dedupe ledger so they are never emailed again. Called by the background agent after a successful send.",
    request: z.object({ issueId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), issueId: z.number(), status: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; issueId: number; status: string }> {
      const db = ctx.db<typeof schema>();
      const [issue] = await db
        .select()
        .from(schema.newsletterIssues)
        .where(eq(schema.newsletterIssues.id, args.issueId));
      if (!issue) throw new Error("找不到這期電子報。");
      if (issue.status === "sent") return { ok: true, issueId: issue.id, status: "sent" };
      const routeKeys = parseList(issue.dealRouteKeys);
      const snapshots = parseSnapshots(issue.dealSnapshots);
      const snapByKey = new Map(snapshots.map((s) => [s.routeKey, s]));
      const dealRows = await db.select().from(schema.deals);
      const dealByKey = new Map(dealRows.map((r) => [r.routeKey, r]));
      const now = new Date();
      const statements: BatchItem<"sqlite">[] = [
        db
          .update(schema.newsletterIssues)
          .set({ status: "sent", sentAt: now })
          .where(eq(schema.newsletterIssues.id, issue.id)),
        ...routeKeys.map((key) => {
          const deal = dealByKey.get(key);
          const snap = snapByKey.get(key);
          return db
            .insert(schema.newsletterSentRoutes)
            .values({
              routeKey: key,
              destination: deal?.destination ?? snap?.destination ?? key,
              // Ledger records the median-trigger discount (% below median).
              discountPct: deal?.discountVsMedianPct ?? deal?.discountPct ?? null,
              issueId: issue.id,
              sentAt: now,
            })
            .onConflictDoNothing();
        }),
      ];
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, issueId: issue.id, status: "sent" };
    },
  }),

  recordNewsletterSent: defineAction({
    description:
      "Records a newsletter edition that the daily scheduled email agent already sent (via its state.json flow), so the in-space archive and dedupe ledger stay in sync. Each deal's discountPct is its median-trigger discount (percent below the route's recent-median baseline). Idempotent: routes already recorded are skipped.",
    request: z.object({
      subject: z.string().min(1).max(300),
      deals: z
        .array(
          z.object({
            origin: z.string().min(1).max(40),
            destination: z.string().min(1).max(60),
            travelMonth: z.string().min(4).max(20),
            discountPct: z.number().int().min(1).max(95).nullable().optional(),
          }),
        )
        .min(1)
        .max(12),
    }),
    response: z.object({
      recorded: z.boolean(),
      issueId: z.number().nullable(),
      newRoutes: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const sentRows = await db.select().from(schema.newsletterSentRoutes);
      const sentKeys = new Set(sentRows.map((r) => r.routeKey));
      const fresh = args.deals
        .map((d) => ({
          ...d,
          routeKey: `${d.origin}|${d.destination}|${d.travelMonth}`,
        }))
        .filter((d) => !sentKeys.has(d.routeKey));
      if (fresh.length === 0) return { recorded: false, issueId: null, newRoutes: 0 };
      const now = new Date();
      const [issue] = await db
        .insert(schema.newsletterIssues)
        .values({
          subject: args.subject,
          preheader: `${fresh.map((d) => d.destination).join("、")} 等 ${fresh.length} 筆新的大折扣。`,
          dealRouteKeys: JSON.stringify(fresh.map((d) => d.routeKey)),
          dealSnapshots: JSON.stringify(
            fresh.map((d) => ({ routeKey: d.routeKey, destination: d.destination })),
          ),
          bigCount: fresh.length,
          totalCount: fresh.length,
          status: "sent",
          sentAt: now,
        })
        .returning();
      if (!issue) throw new Error("電子報紀錄寫入失敗。");
      const statements: BatchItem<"sqlite">[] = fresh.map((d) =>
        db
          .insert(schema.newsletterSentRoutes)
          .values({
            routeKey: d.routeKey,
            destination: d.destination,
            discountPct: d.discountPct ?? null,
            issueId: issue.id,
            sentAt: now,
          })
          .onConflictDoNothing(),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { recorded: true, issueId: issue.id, newRoutes: fresh.length };
    },
  }),
} satisfies ActionsModule;

function routeKeyOf(d: z.infer<typeof dealIn>): string {
  return `${d.origin}|${d.destination}|${d.travelMonth}`;
}

function discountOf(d: z.infer<typeof dealIn>): number | null {
  if (d.priceTwd != null && d.typicalPriceTwd != null && d.typicalPriceTwd > d.priceTwd) {
    return Math.round((1 - d.priceTwd / d.typicalPriceTwd) * 100);
  }
  return d.discountPct ?? null;
}

const IMAGE_TYPES: Record<string, string> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};

async function storeImage(ctx: Ctx, url: string, index: number): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const contentType = IMAGE_TYPES[(res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? ""];
    if (!contentType) return null;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) return null;
    const key = `deal-images/${Date.now()}-${index}`;
    await ctx.blobs.put(key, bytes, { contentType });
    return key;
  } catch {
    return null;
  }
}
