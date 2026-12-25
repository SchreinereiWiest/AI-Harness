-- CreateEnum
CREATE TYPE "AgentStatus" AS ENUM ('QUEUED', 'RUNNING', 'WAITING_FOR_TOOL', 'WAITING_FOR_APPROVAL', 'CANCEL_REQUESTED', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED');

-- AlterTable
ALTER TABLE "InferenceJob" ADD COLUMN     "toolCalls" JSONB;

-- CreateTable
CREATE TABLE "AgentDefinition" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "state" TEXT NOT NULL DEFAULT 'unchecked',
    "checkedAt" TIMESTAMP(3),
    "healthSignature" TEXT,

    CONSTRAINT "AgentDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentSession" (
    "id" UUID NOT NULL,
    "agentId" TEXT NOT NULL,
    "ownerId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentRun" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "agentVersion" INTEGER NOT NULL,
    "status" "AgentStatus" NOT NULL DEFAULT 'QUEUED',
    "reason" TEXT,
    "input" TEXT,
    "payload" TEXT,
    "output" TEXT,
    "runtime" JSONB,
    "runtimeId" TEXT,
    "runtimeSession" TEXT,
    "admissionId" TEXT,
    "generation" INTEGER,
    "cursor" TEXT,
    "sequence" INTEGER,
    "streamGap" BOOLEAN NOT NULL DEFAULT false,
    "events" JSONB NOT NULL DEFAULT '[]',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "retryOfId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "dispatchAt" TIMESTAMP(3),
    "controlAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "deadline" TIMESTAMP(3) NOT NULL,
    "payloadUntil" TIMESTAMP(3),
    "worker" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentRequestKey" (
    "ownerId" UUID NOT NULL,
    "key" UUID NOT NULL,
    "runId" UUID NOT NULL,

    CONSTRAINT "AgentRequestKey_pkey" PRIMARY KEY ("ownerId","key")
);

-- CreateTable
CREATE TABLE "AgentStep" (
    "id" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "arguments" JSONB,
    "result" JSONB,
    "jobId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentStep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentApproval" (
    "stepId" UUID NOT NULL,
    "state" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" UUID,

    CONSTRAINT "AgentApproval_pkey" PRIMARY KEY ("stepId")
);

-- CreateIndex
CREATE INDEX "AgentSession_ownerId_createdAt_idx" ON "AgentSession"("ownerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRun_runtimeId_key" ON "AgentRun"("runtimeId");

-- CreateIndex
CREATE INDEX "AgentRun_sessionId_createdAt_idx" ON "AgentRun"("sessionId", "createdAt");

-- CreateIndex
CREATE INDEX "AgentRun_status_leaseUntil_createdAt_idx" ON "AgentRun"("status", "leaseUntil", "createdAt");

-- CreateIndex
CREATE INDEX "AgentRun_payloadUntil_idx" ON "AgentRun"("payloadUntil");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRequestKey_runId_key" ON "AgentRequestKey"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentStep_jobId_key" ON "AgentStep"("jobId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentStep_runId_key_key" ON "AgentStep"("runId", "key");

-- AddForeignKey
ALTER TABLE "AgentSession" ADD CONSTRAINT "AgentSession_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "AgentDefinition"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentSession" ADD CONSTRAINT "AgentSession_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRun" ADD CONSTRAINT "AgentRun_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AgentSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRequestKey" ADD CONSTRAINT "AgentRequestKey_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRequestKey" ADD CONSTRAINT "AgentRequestKey_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentStep" ADD CONSTRAINT "AgentStep_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentStep" ADD CONSTRAINT "AgentStep_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "InferenceJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentApproval" ADD CONSTRAINT "AgentApproval_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "AgentStep"("id") ON DELETE CASCADE ON UPDATE CASCADE;
