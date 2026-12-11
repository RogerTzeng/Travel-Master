// Actions for 旅遊達人: tracks flight deals departing from Taiwan.
//
// Read path: listDeals serves the stored deal set plus the refresh status.
// Refresh path: refreshDeals starts a background research agent
// (startBackgroundRefresh + ctx.agent.spawnTask) that searches the web for
// current Taiwan-origin deals and, for each deal's travel month, what is fun
// or worth seeing at the destination; the agent reports back through
// saveDeals, which validates, owns any destination photo bytes as blobs, and
// swaps the stored set via finishBackgroundRefresh — so a failed or empty
// research run keeps the previous deals and records why.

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
const BIG_DISCOUNT_PCT = 30;
const NEWSLETTER_SEND_TIME = "07:00";
// 設定範本：部署時換成你自己的寄件信箱（repo 內不放真實信箱）。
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
    .values({ id: 1, enabled: 1, minDiscountPct: 30 })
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

/** Newsletter rule: source-stated typical price AND discount strictly above the threshold. */
function isNewsletterEligible(
  row: { typicalPriceTwd: number | null; discountPct: number | null },
  minDiscountPct: number,
): boolean {
  return row.typicalPriceTwd != null && row.discountPct != null && row.discountPct > minDiscountPct;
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

async function toDealOut(
  ctx: Ctx,
  row: DealRow,
  opts?: { minDiscountPct?: number; sentKeys?: Set<string> },
): Promise<z.infer<typeof dealOut>> {
  const verified = hasVerifiedImage(row);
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
    isBig: row.isBig === 1,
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
    favorite: row.favorite === 1,
    foundAt: row.foundAt.toISOString(),
    newsletterEligible: isNewsletterEligible(row, opts?.minDiscountPct ?? 30),
    newsletterSent: opts?.sentKeys ? opts.sentKeys.has(row.routeKey) : false,
  };
}

export const Actions = {
  listDeals: defineAction({
    description:
      "Lists the stored Taiwan-departure flight deals (biggest discounts first) with each destination's highlights for its travel month, a verified photo only when it depicts one of that deal's own highlights/sights (imageSubject/imageCaption/imageMatches; otherwise imageUrl is null), 3-4 itinerary-paired local foods per deal, each a concrete verified shop (foods: name, area, nearSight, mealTime, pairing, shopName (original + Chinese), openingHours incl. closed days, mapsUrl Google Maps link, verified-only priceBand, spice/ingredient note, isSeasonal), the user's watchlist and starred deals, the deal-refresh status, and the email newsletter state: settings, which deals qualify for the next email and whether they were already sent, counts, and the recent newsletter issue archive.",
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
        .orderBy(desc(schema.deals.favorite), desc(schema.deals.isBig), desc(schema.deals.discountPct), desc(schema.deals.foundAt))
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
      "Starts a background research pass for current flight deals departing from Taiwan; results arrive through saveDeals and the stored deals update when the research finishes.",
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
      "Saves the researched Taiwan-departure flight deals, replacing the previous non-starred deal set; starred deals and their stars carry over. Called by the background research task.",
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
          return {
            deal: d,
            routeKey: routeKeyOf(d),
            imageBlobKey: imageVerified && d.imageUrl ? await storeImage(ctx, d.imageUrl, i) : null,
            imageSubject: imageVerified ? (d.imageSubject?.trim() ?? null) : null,
            imageCaption: imageVerified ? (d.imageCaption?.trim() ?? null) : null,
            imageMatches: imageVerified ? (d.imageMatches ?? null) : null,
            foods,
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
                isBig: pct != null && pct >= BIG_DISCOUNT_PCT ? 1 : 0,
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
                favorite: starredKeys.has(row.routeKey) ? 1 : 0,
              });
            }),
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
      "Updates the email newsletter subscription: whether the daily email is on, and the minimum discount percent (a deal also needs a source-stated typical price) for a deal to be emailed.",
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
      "Manually sends the current email newsletter edition now: if there are new big-discount deals (source-stated typical price, discount above the configured threshold, not emailed before), it creates a pending issue and starts a background agent to email it to the user's verified mailbox and report back through confirmNewsletterSent. If there is nothing new to send, it records a skipped issue instead.",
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
        .orderBy(desc(schema.deals.discountPct), desc(schema.deals.foundAt));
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
        ? `${top.origin} → ${top.destination} 省 ${top.discountPct ?? ""}%，本期共 ${eligible.length} 筆新的大折扣。`
        : `本期共 ${eligible.length} 筆新的大折扣。`;
      const snapshots = eligible.map((r) => ({
        routeKey: r.routeKey,
        origin: r.origin,
        destination: r.destination,
        country: r.country,
        priceTwd: r.priceTwd,
        discountPct: r.discountPct,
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
            `價格：${r.priceTwd != null ? `NT$${r.priceTwd.toLocaleString("zh-TW")}` : "見來源"}${r.priceNote ? `（${r.priceNote}）` : ""}`,
            `平常價：${r.typicalPriceTwd != null ? `NT$${r.typicalPriceTwd.toLocaleString("zh-TW")}` : "—"}；折扣：省 ${r.discountPct ?? "—"}%`,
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
          "內文用繁體中文，格式像電子報：開頭一句本期亮點；每筆優惠一節，含航線、航空公司、價格與含稅/未稅標示、平常價與折扣幅度、可出發期間、訂票截止、來源連結，以及目的地在旅遊當月的好玩好看與必看景點。版面硬規則（使用者用 iPhone 內建 Mail 閱讀，上一期旅遊期間被擠成直式一字一行，這是明確投訴）：全信單欄、全寬、由上往下堆疊；價格區塊與旅遊期間各佔一整行、絕對不要用左右雙欄表格或把旅遊期間塞進窄的側欄儲存格；旅遊期間用一整行完整呈現（例如獨立一行『旅遊期間：2027/02/20 出發 → 02/27 回程』），文字不准被壓縮成直式排列；內容寬度 100%（桌機才限制 640px）、左右間距約 20px，不要外層大留白。每節再加「跟著行程吃」小節，逐樣列出下面提供的美食，而且必須具體到店家（使用者明確要求，不能只寫品項）：店名、營業時間（含公休日）、Google Maps 連結（做成可點的連結，連結文字用店名或『Google Maps 看位置』）、招牌料理名、適合哪一餐、靠近哪個景點/祭典、怎麼順路搭進行程、當月季節限定標記、辣度/特殊食材提醒；下面資料標為『店家：無』的美食整樣不要寫進信裡；價位帶只有下面資料有寫（已查證）才可以寫，不要自己補店名、營業時間或價格。圖片規則（使用者特別要求）：只有下面標為『已驗證照片』的優惠才能放圖，且照片必須就是該筆介紹的那個祭典/景點本身，放圖時必須附上提供的圖說並標明對應哪一項介紹；標為不要放圖的優惠整節不要放任何照片，不要用 image search 找泛用風景圖充數——若要用新圖，必須用『目的地＋介紹的祭典/景點名稱』搜尋、逐張核對畫面就是介紹的東西、並加圖說，核對不了就不放。最後提醒價格與座位即時變動、訂票前到來源確認，並說明想調整頻率或停止可在 Muse 對話告訴 Muse。所有數字與連結只能用下面提供的資料，不要編造。",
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
              discountPct: deal?.discountPct ?? null,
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
      "Records a newsletter edition that the daily scheduled email agent already sent (via its state.json flow), so the in-space archive and dedupe ledger stay in sync. Idempotent: routes already recorded are skipped.",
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
