CREATE TYPE "ConversationMode" AS ENUM ('DIRECT', 'AGENT');

CREATE TABLE "Conversation" (
  "id" UUID PRIMARY KEY,
  "ownerId" UUID NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "title" TEXT NOT NULL,
  "mode" "ConversationMode" NOT NULL,
  "agentSessionId" UUID UNIQUE REFERENCES "AgentSession"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "forkedFromId" UUID,
  "archivedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE INDEX "Conversation_ownerId_archivedAt_updatedAt_id_idx"
  ON "Conversation" ("ownerId", "archivedAt", "updatedAt", "id");

CREATE TABLE "ConversationTurn" (
  "id" UUID PRIMARY KEY,
  "conversationId" UUID NOT NULL REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "requestKey" UUID NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "originId" UUID,
  "jobId" UUID UNIQUE REFERENCES "InferenceJob"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "runId" UUID UNIQUE REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ConversationTurn_one_task" CHECK (num_nonnulls("jobId", "runId") = 1),
  UNIQUE ("conversationId", "requestKey"),
  UNIQUE ("conversationId", "sequence")
);

-- Keep references to retained material. Never copy prompts or infer a grouping from legacy jobs.
INSERT INTO "Conversation" ("id", "ownerId", "title", "mode", "createdAt", "updatedAt")
SELECT job."id", job."ownerId", 'Importierter Chat', 'DIRECT', job."createdAt", COALESCE(job."finishedAt", job."createdAt")
FROM "InferenceJob" job
WHERE job.kind = 'CHAT' AND job.request IS NOT NULL
  AND (job."finishedAt" IS NULL OR job."payloadUntil" > CURRENT_TIMESTAMP)
  AND NOT EXISTS (SELECT 1 FROM "AgentStep" step WHERE step."jobId" = job.id);

INSERT INTO "ConversationTurn" ("id", "conversationId", "requestKey", "fingerprint", "sequence", "jobId", "createdAt")
SELECT gen_random_uuid(), "id", gen_random_uuid(), 'legacy', 1, "id", "createdAt"
FROM "Conversation" WHERE "mode" = 'DIRECT';

INSERT INTO "Conversation" ("id", "ownerId", "title", "mode", "agentSessionId", "createdAt", "updatedAt")
SELECT gen_random_uuid(), session."ownerId", 'Importierter Agent-Chat', 'AGENT', session.id,
       session."createdAt", MAX(COALESCE(run."finishedAt", run."createdAt"))
FROM "AgentSession" session JOIN "AgentRun" run ON run."sessionId" = session.id
WHERE run.input IS NOT NULL AND (run."finishedAt" IS NULL OR run."payloadUntil" > CURRENT_TIMESTAMP)
GROUP BY session.id, session."ownerId", session."createdAt";

INSERT INTO "ConversationTurn" ("id", "conversationId", "requestKey", "fingerprint", "sequence", "runId", "createdAt")
SELECT gen_random_uuid(), chat.id, gen_random_uuid(), 'legacy',
       ROW_NUMBER() OVER (PARTITION BY chat.id ORDER BY run."createdAt", run.id), run.id, run."createdAt"
FROM "Conversation" chat JOIN "AgentRun" run ON run."sessionId" = chat."agentSessionId"
WHERE run.input IS NOT NULL AND (run."finishedAt" IS NULL OR run."payloadUntil" > CURRENT_TIMESTAMP);
