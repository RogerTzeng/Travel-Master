// Drizzle schema for 旅遊達人.
//
// deals: the current set of flight deals departing from Taiwan, written only
// by the research refresh (saveDeals). A refresh supersedes the previous
// non-favorite deals; deals the user starred survive with `favorite = 1`.
// watchlist: destinations the user asked to track; the research task reads
// this list and prioritizes those destinations.
// newsletter_*: the email newsletter layer. settings is a singleton (id=1)
// holding whether the daily email is on and the big-discount threshold;
// issues is the archive of newsletter editions (draft / pending_send / sent /
// skipped); sent_routes is the in-DB dedupe ledger of route keys already
// emailed, mirroring the cron agent's state.json dedupe.
// price_history: one row per route pair per day with the Google Flights
// roundtrip price the daily research actually saw; saveDeals uses the prior
// samples' median as the deal's 近期中位價 baseline (never presented as a
// source-stated regular price).

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const deals = sqliteTable("deals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Route identity used for dedupe and for carrying a star across refreshes.
  routeKey: text("route_key").notNull(),
  origin: text("origin").notNull(),
  destination: text("destination").notNull(),
  country: text("country").notNull(),
  airline: text("airline"),
  // Price in TWD as the source stated it; priceNote carries the source's own
  // basis (來回含稅 / 單程未稅 …) so nothing is silently converted.
  priceTwd: integer("price_twd"),
  priceNote: text("price_note"),
  typicalPriceTwd: integer("typical_price_twd"),
  discountPct: integer("discount_pct"),
  isBig: integer("is_big").notNull().default(0),
  travelMonth: text("travel_month").notNull(),
  travelWindow: text("travel_window"),
  bookBy: text("book_by"),
  // JSON arrays of short Traditional Chinese strings.
  highlights: text("highlights").notNull().default("[]"),
  sights: text("sights").notNull().default("[]"),
  sourceUrl: text("source_url").notNull(),
  sourceName: text("source_name"),
  imageBlobKey: text("image_blob_key"),
  // Image-content binding: a photo is only shown when it verifiably depicts
  // one specific thing this deal introduces. imageSubject = what the photo
  // actually shows (e.g. 札幌雪祭大通公園雪雕); imageMatches = the exact
  // highlights/sights entry it depicts; imageCaption = the caption shown
  // under the photo. All three are required for the image to be exposed;
  // rows without them render imageless rather than with a generic photo.
  imageSubject: text("image_subject"),
  imageCaption: text("image_caption"),
  imageMatches: text("image_matches"),
  // JSON array of food objects paired to this deal's itinerary:
  // { name, area, nearSight, mealTime, pairing, priceBand, shopName,
  //   openingHours, mapsUrl, note, isSeasonal }. Each food must tie to a
  // sight/highlight in this deal (nearSight + pairing say where in the
  // itinerary it fits and which meal) AND name a concrete verified shop:
  // shopName (original + Chinese) and openingHours (incl. closed days) are
  // required — saveDeals drops dish-only entries; mapsUrl is the shop's
  // Google Maps search link, built server-side from shopName + city when
  // the research did not supply one. priceBand is filled only when the
  // research verified it.
  foods: text("foods").notNull().default("[]"),
  // Google Flights live price check (user asked to add it to the daily
  // update): the research agent opens Google Flights for this route and
  // records the cheapest roundtrip tax-included TWD price it actually saw,
  // with the search-results URL copied verbatim. saveDeals keeps the whole
  // gf_* group only when gfPriceTwd is present AND gfUrl really is a Google
  // Flights page; otherwise all gf_* stay null (never backfilled from the
  // source price). gfNote carries 直飛/轉機 and any price insight Google
  // Flights itself displayed.
  gfPriceTwd: integer("gf_price_twd"),
  gfAirline: text("gf_airline"),
  gfDepartDate: text("gf_depart_date"),
  gfReturnDate: text("gf_return_date"),
  gfUrl: text("gf_url"),
  gfNote: text("gf_note"),
  gfCheckedAt: integer("gf_checked_at", { mode: "timestamp_ms" }),
  // Recent-median baseline from price_history (prior days' Google Flights
  // samples for the same origin|destination pair). Set only with >= 3 prior
  // samples; discountVsMedianPct is signed (negative = above the median)
  // and computed from the verified Google Flights price only (same basis
  // as the samples). This median is the newsletter trigger baseline: a
  // deal is emailed when its Google Flights price is at or below the
  // configured fold of the median (default 8 fold = 20% below).
  medianPriceTwd: integer("median_price_twd"),
  medianSampleCount: integer("median_sample_count").notNull().default(0),
  discountVsMedianPct: integer("discount_vs_median_pct"),
  favorite: integer("favorite").notNull().default(0),
  foundAt: integer("found_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const priceHistory = sqliteTable("price_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // origin|destination (no travel month): the median baseline is per route.
  routePair: text("route_pair").notNull(),
  origin: text("origin").notNull(),
  destination: text("destination").notNull(),
  priceTwd: integer("price_twd").notNull(),
  source: text("source").notNull().default("google_flights"),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const watchlist = sqliteTable("watchlist", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const newsletterSettings = sqliteTable("newsletter_settings", {
  id: integer("id").primaryKey(),
  enabled: integer("enabled").notNull().default(1),
  // Newsletter trigger: the deal's verified Google Flights price must be at
  // least this percent below the route's recent-median baseline (which
  // needs >= 3 prior daily samples). Default 20 = at or below 8 fold of
  // the median, per the user's 2026-12-16 decision.
  minDiscountPct: integer("min_discount_pct").notNull().default(20),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const newsletterIssues = sqliteTable("newsletter_issues", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  subject: text("subject").notNull(),
  preheader: text("preheader"),
  // JSON array of route keys included in this issue.
  dealRouteKeys: text("deal_route_keys").notNull().default("[]"),
  // JSON array of lightweight deal snapshots so the archive stays readable
  // after the deals table is refreshed.
  dealSnapshots: text("deal_snapshots").notNull().default("[]"),
  bigCount: integer("big_count").notNull().default(0),
  totalCount: integer("total_count").notNull().default(0),
  status: text("status", {
    enum: ["draft", "pending_send", "sent", "skipped", "failed"],
  })
    .notNull()
    .default("draft"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  sentAt: integer("sent_at", { mode: "timestamp_ms" }),
});

export const newsletterSentRoutes = sqliteTable("newsletter_sent_routes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  routeKey: text("route_key").notNull().unique(),
  destination: text("destination").notNull(),
  discountPct: integer("discount_pct"),
  issueId: integer("issue_id"),
  sentAt: integer("sent_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
