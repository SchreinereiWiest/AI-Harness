ALTER TABLE "ConversationTurn" ADD COLUMN "resolution" JSONB, ADD COLUMN "resultHidden" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "workspacePreferences" JSONB NOT NULL DEFAULT '{}';

CREATE TABLE "AssistantProfile" (
    "id" TEXT PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE "AssistantProfileRevision" (
    "profileId" TEXT NOT NULL REFERENCES "AssistantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "version" INTEGER NOT NULL,
    "settings" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("profileId", "version")
);

WITH presets(id, name, description, prompt, modes) AS (
    VALUES
      ('allgemein', 'Allgemein', 'Fragen, Texte und lokale Aufgaben', '', '["DIRECT","ANALYSIS","AGENT"]'),
      ('unternehmen', 'Unternehmensassistenz', 'Konzise Texte und interne Organisation', 'Formuliere sachlich und verständlich auf Deutsch. Trenne bekannte Fakten von Annahmen.', '["DIRECT","ANALYSIS"]'),
      ('projekte', 'Projektmanagement', 'Planung, Meilensteine und Risiken', 'Gliedere Vorschläge in Ziele, Schritte, Verantwortlichkeiten und offene Punkte.', '["DIRECT","ANALYSIS"]'),
      ('vorbereitung', 'Arbeitsvorbereitung', 'Checklisten und Auftragsentwürfe', 'Erstelle überprüfbare Checklisten. Kennzeichne fehlende Maße und Anforderungen als offene Punkte.', '["DIRECT","ANALYSIS"]'),
      ('gestaltung', 'Gestaltung', 'Ideen, Varianten und Gestaltungstexte', 'Erarbeite textliche Gestaltungsvarianten mit klaren Vor- und Nachteilen.', '["DIRECT","CREATIVE"]'),
      ('entwicklung', 'Server und Entwicklung', 'Technische Erklärungen und Entwürfe', 'Erkläre technische Zusammenhänge präzise. Nenne Annahmen und benötigte Prüfungen.', '["DIRECT","ANALYSIS"]')
), inserted AS (
    INSERT INTO "AssistantProfile" ("id") SELECT id FROM presets RETURNING id
)
INSERT INTO "AssistantProfileRevision" ("profileId", "version", "settings")
SELECT id, 1, jsonb_build_object('name', name, 'description', description, 'systemPrompt', prompt,
    'modes', modes::jsonb, 'models', '[]'::jsonb)
FROM presets JOIN inserted USING (id);

CREATE TABLE "ResultArtifact" (
    "id" UUID PRIMARY KEY,
    "turnId" UUID NOT NULL REFERENCES "ConversationTurn"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ResultArtifact_turnId_idx" ON "ResultArtifact"("turnId");

CREATE TABLE "ResultRevision" (
    "artifactId" UUID NOT NULL REFERENCES "ResultArtifact"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "version" INTEGER NOT NULL,
    "content" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("artifactId", "version")
);

CREATE TABLE "VoiceTurn" (
    "id" UUID PRIMARY KEY,
    "conversationId" UUID NOT NULL REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "turnId" UUID UNIQUE REFERENCES "ConversationTurn"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "sttMs" INTEGER NOT NULL,
    "ttsMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "VoiceTurn_conversationId_createdAt_idx" ON "VoiceTurn"("conversationId", "createdAt");

CREATE TABLE "NotificationRead" (
    "ownerId" UUID NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "key" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("ownerId", "key")
);
