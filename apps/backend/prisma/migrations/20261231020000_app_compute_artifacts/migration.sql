CREATE TABLE "AppComputeArtifactGrant" (
    "id" UUID NOT NULL PRIMARY KEY,
    "clientId" TEXT NOT NULL,
    "ownerId" UUID NOT NULL,
    "binding" JSONB NOT NULL,
    "bindingHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),
    "payload" BYTEA,
    "jobId" UUID UNIQUE REFERENCES "InferenceJob"("id") ON DELETE SET NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "AppComputeArtifactGrant_clientId_expiresAt_idx" ON "AppComputeArtifactGrant"("clientId", "expiresAt");
CREATE INDEX "AppComputeArtifactGrant_expiresAt_idx" ON "AppComputeArtifactGrant"("expiresAt");
