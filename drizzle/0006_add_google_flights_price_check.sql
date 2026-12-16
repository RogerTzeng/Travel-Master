ALTER TABLE deals ADD COLUMN gf_price_twd INTEGER;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN gf_airline TEXT;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN gf_depart_date TEXT;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN gf_return_date TEXT;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN gf_url TEXT;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN gf_note TEXT;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN gf_checked_at INTEGER;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN median_price_twd INTEGER;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN median_sample_count INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN discount_vs_median_pct INTEGER;
--> statement-breakpoint
CREATE TABLE price_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_pair TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  price_twd INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'google_flights',
  checked_at INTEGER NOT NULL
);
