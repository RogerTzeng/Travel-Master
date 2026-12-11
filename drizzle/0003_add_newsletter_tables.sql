CREATE TABLE newsletter_settings (
  id INTEGER PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  min_discount_pct INTEGER NOT NULL DEFAULT 30,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE newsletter_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  preheader TEXT,
  deal_route_keys TEXT NOT NULL DEFAULT '[]',
  deal_snapshots TEXT NOT NULL DEFAULT '[]',
  big_count INTEGER NOT NULL DEFAULT 0,
  total_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
--> statement-breakpoint
CREATE TABLE newsletter_sent_routes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_key TEXT NOT NULL UNIQUE,
  destination TEXT NOT NULL,
  discount_pct INTEGER,
  issue_id INTEGER,
  sent_at INTEGER NOT NULL
);
