BEGIN;

CREATE TYPE "ComputeBackend" AS ENUM ('OLLAMA');

CREATE TABLE "ComputeNode" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "backend" "ComputeBackend" NOT NULL DEFAULT 'OLLAMA',
    "ollamaUrl" TEXT NOT NULL,
    "telemetryUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ComputeNode_pkey" PRIMARY KEY ("id")
);

COMMIT;
