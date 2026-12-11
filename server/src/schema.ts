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
  favorite: integer("favorite").notNull().default(0),
  foundAt: integer("found_at", { mode: "timestamp_ms" })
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
  // Minimum discount (percent, strictly greater than) for a deal to qualify
  // for the email. A deal also needs a source-stated typical price.
  minDiscountPct: integer("min_discount_pct").notNull().default(30),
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
