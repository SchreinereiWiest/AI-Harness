CREATE TABLE "ResultFile" (
    "id" UUID NOT NULL,
    "artifactId" UUID NOT NULL,
    "sourceHash" CHAR(64) NOT NULL,
    "sha256" CHAR(64),
    "byteLength" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "state" TEXT NOT NULL DEFAULT 'STAGING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ResultFile_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ResultFile_state_check" CHECK ("state" IN ('STAGING', 'READY', 'REMOVING'))
);

CREATE UNIQUE INDEX "ResultFile_artifactId_key" ON "ResultFile"("artifactId");
CREATE INDEX "ResultFile_state_expiresAt_idx" ON "ResultFile"("state", "expiresAt");
ALTER TABLE "ResultFile" ADD CONSTRAINT "ResultFile_artifactId_fkey"
    FOREIGN KEY ("artifactId") REFERENCES "ResultArtifact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
