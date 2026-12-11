DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_key TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  country TEXT NOT NULL,
  airline TEXT,
  price_twd INTEGER,
  price_note TEXT,
  typical_price_twd INTEGER,
  discount_pct INTEGER,
  is_big INTEGER NOT NULL DEFAULT 0,
  travel_month TEXT NOT NULL,
  travel_window TEXT,
  book_by TEXT,
  highlights TEXT NOT NULL DEFAULT '[]',
  sights TEXT NOT NULL DEFAULT '[]',
  source_url TEXT NOT NULL,
  source_name TEXT,
  image_blob_key TEXT,
  favorite INTEGER NOT NULL DEFAULT 0,
  found_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE watchlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
