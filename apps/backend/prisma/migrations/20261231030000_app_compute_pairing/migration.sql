ALTER TYPE "CredentialKind" ADD VALUE 'APP_COMPUTE_DELIVERY';
CREATE TABLE "AppComputePairing" (
    "serviceId" UUID NOT NULL PRIMARY KEY REFERENCES "ServiceIdentity"("id") ON DELETE RESTRICT,
    "tenant" UUID NOT NULL,
    "subject" UUID NOT NULL,
    "project" UUID NOT NULL,
    "peer" TEXT NOT NULL,
    "audience" TEXT NOT NULL,
    "bootstrap" CHAR(64) NOT NULL,
    "scopes" TEXT[] NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE ("tenant", "subject", "project", "peer", "audience")
);
CREATE TABLE "AppComputeExchange" (
    "id" UUID NOT NULL PRIMARY KEY,
    "serviceId" UUID NOT NULL REFERENCES "AppComputePairing"("serviceId") ON DELETE CASCADE,
    "codeHash" CHAR(64) NOT NULL,
    "peerCert" CHAR(64) NOT NULL,
    "rotation" BOOLEAN NOT NULL,
    "csr" TEXT NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "nonce" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "generation" INTEGER,
    UNIQUE ("serviceId", "codeHash")
);
CREATE INDEX "AppComputeExchange_expiresAt_idx" ON "AppComputeExchange"("expiresAt");
CREATE TABLE "AppComputeGeneration" (
    "serviceId" UUID NOT NULL REFERENCES "AppComputePairing"("serviceId") ON DELETE CASCADE,
    "generation" INTEGER NOT NULL,
    "tokenHash" CHAR(64) NOT NULL UNIQUE,
    "fingerprint" CHAR(64) NOT NULL UNIQUE,
    "state" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "confirmBy" TIMESTAMP(3),
    PRIMARY KEY ("serviceId", "generation")
);
CREATE INDEX "AppComputeGeneration_serviceId_state_idx" ON "AppComputeGeneration"("serviceId", "state");
