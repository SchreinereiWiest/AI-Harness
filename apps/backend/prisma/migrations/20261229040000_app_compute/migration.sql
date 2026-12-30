CREATE TABLE "AppComputeRequest" (
    "id" UUID NOT NULL,
    "clientId" TEXT NOT NULL,
    "sourceItem" UUID NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "jobId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AppComputeRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AppComputeRequest_jobId_key" ON "AppComputeRequest"("jobId");
CREATE UNIQUE INDEX "AppComputeRequest_clientId_sourceItem_fingerprint_key" ON "AppComputeRequest"("clientId", "sourceItem", "fingerprint");
ALTER TABLE "AppComputeRequest" ADD CONSTRAINT "AppComputeRequest_jobId_fkey"
    FOREIGN KEY ("jobId") REFERENCES "InferenceJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
