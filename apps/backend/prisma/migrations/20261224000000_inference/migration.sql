BEGIN;

-- CreateEnum
CREATE TYPE "InferenceStatus" AS ENUM ('QUEUED', 'WAITING_RESOURCES', 'RUNNING', 'CANCEL_REQUESTED', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED');

-- CreateEnum
CREATE TYPE "InferenceKind" AS ENUM ('CHAT', 'EMBED');

-- CreateEnum
CREATE TYPE "InferenceRouting" AS ENUM ('MANUAL', 'AUTO');

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "inferenceDrain" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "inferenceEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "inferenceModels" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "inferenceReserveMiB" INTEGER NOT NULL DEFAULT 1024,
ADD COLUMN     "inferenceSlots" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "inferenceUrl" TEXT;

-- CreateTable
CREATE TABLE "InferenceJob" (
    "id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "kind" "InferenceKind" NOT NULL,
    "routing" "InferenceRouting" NOT NULL,
    "interactive" BOOLEAN NOT NULL,
    "status" "InferenceStatus" NOT NULL DEFAULT 'QUEUED',
    "reason" TEXT,
    "decision" TEXT,
    "requestedNodeId" UUID NOT NULL,
    "modelName" TEXT NOT NULL,
    "modelDigest" TEXT,
    "nodeId" UUID,
    "nodeName" TEXT,
    "assignedDigest" TEXT,
    "request" JSONB,
    "text" TEXT,
    "embeddings" JSONB,
    "usage" JSONB,
    "events" JSONB NOT NULL DEFAULT '[]',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "waitingUntil" TIMESTAMP(3) NOT NULL,
    "nextCheckAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "firstOutputAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "payloadUntil" TIMESTAMP(3),
    "retryOfId" UUID,
    "worker" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "reservedMiB" INTEGER,
    "held" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "InferenceJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InferenceJob_ownerId_createdAt_idx" ON "InferenceJob"("ownerId", "createdAt");

-- CreateIndex
CREATE INDEX "InferenceJob_status_nextCheckAt_idx" ON "InferenceJob"("status", "nextCheckAt");

-- CreateIndex
CREATE INDEX "InferenceJob_status_leaseUntil_idx" ON "InferenceJob"("status", "leaseUntil");

-- CreateIndex
CREATE INDEX "InferenceJob_nodeId_status_idx" ON "InferenceJob"("nodeId", "status");

-- CreateIndex
CREATE INDEX "InferenceJob_payloadUntil_idx" ON "InferenceJob"("payloadUntil");

-- CreateIndex
CREATE UNIQUE INDEX "InferenceJob_ownerId_idempotencyKey_key" ON "InferenceJob"("ownerId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "InferenceJob" ADD CONSTRAINT "InferenceJob_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InferenceJob" ADD CONSTRAINT "InferenceJob_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ComputeNode" ADD CONSTRAINT "ComputeNode_inference_bounds"
    CHECK ("inferenceSlots" BETWEEN 1 AND 8
        AND "inferenceReserveMiB" BETWEEN 256 AND 32768
        AND (NOT "inferenceEnabled" OR "inferenceUrl" IS NOT NULL));

ALTER TABLE "InferenceJob" ADD CONSTRAINT "InferenceJob_valid_lease"
    CHECK ((status IN ('RUNNING', 'CANCEL_REQUESTED')) =
        ("worker" IS NOT NULL AND "leaseUntil" IS NOT NULL));

ALTER TABLE "InferenceJob" ADD CONSTRAINT "InferenceJob_valid_reservation"
    CHECK (("reservedMiB" IS NOT NULL) = ("held" OR status IN ('RUNNING', 'CANCEL_REQUESTED'))
        AND (NOT "held" OR status IN ('INTERRUPTED', 'FAILED', 'CANCELLED'))
        AND ("reservedMiB" IS NULL OR ("reservedMiB" > 0 AND "nodeId" IS NOT NULL)));

COMMIT;
