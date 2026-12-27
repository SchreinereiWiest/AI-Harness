ALTER TABLE "ComputeNode" ADD COLUMN "inferenceResidency" JSONB NOT NULL DEFAULT '{"mode":"UNMANAGED"}';
ALTER TABLE "InferenceJob" ADD COLUMN "runUntil" TIMESTAMP(3);

CREATE INDEX "InferenceJob_nodeId_finishedAt_idx" ON "InferenceJob"("nodeId", "finishedAt");

CREATE TABLE "InferenceModelSwitch" (
    "nodeId" UUID NOT NULL PRIMARY KEY REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "jobId" UUID NOT NULL UNIQUE REFERENCES "InferenceJob"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "nodeVersion" TIMESTAMP(3) NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "residentModels" TEXT[] NOT NULL,
    "releaseObservedAt" TIMESTAMP(3)
);
