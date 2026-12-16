-- User switched the newsletter trigger to the recent-median baseline at
-- 8 fold (price at or below 80% of the route's recent median = at least
-- 20% below it). Move the stored threshold from the old 30 to 20.
UPDATE newsletter_settings SET min_discount_pct = 20 WHERE id = 1;
