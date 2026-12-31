WITH new_profile AS (
  INSERT INTO "AssistantProfile" ("id", "enabled", "version")
  VALUES ('entwicklung', false, 1)
  ON CONFLICT ("id") DO NOTHING
  RETURNING "id"
)
INSERT INTO "AssistantProfileRevision" ("profileId", "version", "settings")
SELECT "id", 1, jsonb_build_object(
  'name', 'Entwicklungsagent',
  'description', 'Lokale Analyse von Entwicklungsfragen und Entwürfen.',
  'modes', jsonb_build_array('AGENT'),
  'models', jsonb_build_array(),
  'systemPrompt', 'Analysiere die Entwicklungsfrage anhand der verfügbaren, freigegebenen Informationen.',
  'policy', jsonb_build_object('allowDrafts', false, 'allowWrites', false, 'toolCalls', 0)
) FROM new_profile;
