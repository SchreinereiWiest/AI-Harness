CREATE TABLE "AppIntegration" (
    "id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "targetRef" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "drain" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "scopes" TEXT[] NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'UNCHECKED',
    "checkedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AppIntegration_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AppIntegration_type_check" CHECK ("type" IN ('CP', 'DESIGN', 'HOME')),
    CONSTRAINT "AppIntegration_mode_check" CHECK ("mode" IN ('MOCK', 'TEST', 'LIVE'))
);

CREATE INDEX "AppIntegration_type_enabled_drain_idx" ON "AppIntegration"("type", "enabled", "drain");

ALTER TABLE "AgentRun" ADD COLUMN "appBindings" JSONB NOT NULL DEFAULT '{}';

INSERT INTO "AssistantProfile" ("id", "enabled", "version")
VALUES ('firma', true, 1), ('design', true, 1),
       ('home', true, 1), ('trading', false, 1)
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "AssistantProfileRevision" ("profileId", "version", "settings")
SELECT p."id", 1, jsonb_build_object('name', template.name, 'description', template.description,
   'modes', jsonb_build_array('AGENT'), 'models', jsonb_build_array(), 'systemPrompt', '')
FROM (VALUES ('firma', 'Firma', 'Firmenassistenz für freigegebene Carpenters-Quellen'),
             ('design', 'Design', 'Referenzen und Entwürfe im freigegebenen Designkontext'),
             ('home', 'Home', 'Freigegebene Sensoren und Gerätezustände'),
             ('trading', 'Trading', 'Markt- und Portfolioübersicht')) AS template(id, name, description)
JOIN "AssistantProfile" p ON p."id" = template.id AND p."version" = 1
ON CONFLICT ("profileId", "version") DO NOTHING;
