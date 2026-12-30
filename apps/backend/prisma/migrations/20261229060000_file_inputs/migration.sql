ALTER TABLE "InferenceJob" ADD COLUMN "inputFileId" UUID;
CREATE INDEX "InferenceJob_inputFileId_status_idx" ON "InferenceJob"("inputFileId", "status");
ALTER TABLE "InferenceJob" ADD CONSTRAINT "InferenceJob_inputFileId_fkey"
    FOREIGN KEY ("inputFileId") REFERENCES "ResultFile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
