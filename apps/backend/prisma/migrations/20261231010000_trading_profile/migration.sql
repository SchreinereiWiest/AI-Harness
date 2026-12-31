WITH candidate AS (
  SELECT p."id", r."settings"
  FROM "AssistantProfile" p
  JOIN "AssistantProfileRevision" r ON r."profileId" = p."id" AND r."version" = 1
  WHERE p."id" = 'trading' AND p."version" = 1 AND p."enabled" = false
    AND r."settings"->>'name' = 'Trading'
    AND r."settings"->>'description' = 'Markt- und Portfolioübersicht'
), revised AS (
  INSERT INTO "AssistantProfileRevision" ("profileId", "version", "settings")
  SELECT "id", 2, "settings" || jsonb_build_object(
    'name', 'Trading-Agent',
    'description', 'Freigegebene Watchlists, Referenzkurse, Portfolios und Research aus TradingCockpit.',
    'systemPrompt', 'Verwende nur lesende Werkzeuge. Kennzeichne manuell erfasste Referenzkurse mit ihrem Erfassungszeitpunkt und weise veraltete oder fehlende Beobachtungen aus. Gib sie nicht als Live-Kurse aus.'
  ) FROM candidate
  ON CONFLICT ("profileId", "version") DO NOTHING
  RETURNING "profileId"
)
UPDATE "AssistantProfile" SET "version" = 2 WHERE "id" IN (SELECT "profileId" FROM revised);
