-- CreateEnum
CREATE TYPE "ServiceState" AS ENUM ('PENDING', 'ACTIVE', 'DRAINING', 'DISABLED', 'REVOKED');

-- CreateEnum
CREATE TYPE "CredentialKind" AS ENUM ('APP_BEARER', 'COMPUTE_BEARER', 'GATEWAY_BEARER', 'DELEGATION_KEY', 'TLS_CLIENT_KEY', 'CA_TRUST');

-- DropIndex
DROP INDEX "AgentRun_runtimeId_key";

-- AlterTable
ALTER TABLE "AgentRun" ADD COLUMN     "runtimeEpoch" INTEGER,
ADD COLUMN     "runtimeNodeId" UUID,
ADD COLUMN     "runtimeRevision" INTEGER,
ADD COLUMN     "runtimeServiceId" UUID;

-- CreateTable
CREATE TABLE "SecurityInstallation" (
    "id" TEXT NOT NULL,
    "fence" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'LEGACY',
    "computeSource" TEXT NOT NULL DEFAULT 'LEGACY',
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "SecurityInstallation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceIdentity" (
    "id" UUID NOT NULL,
    "ref" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tenant" TEXT NOT NULL,
    "zone" TEXT NOT NULL,
    "endpoint" TEXT,
    "nodeId" UUID,
    "config" JSONB NOT NULL DEFAULT '{}',
    "state" "ServiceState" NOT NULL DEFAULT 'PENDING',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "epoch" INTEGER NOT NULL DEFAULT 1,
    "managedAt" TIMESTAMP(3),
    "testedRevision" INTEGER,
    "testStatus" TEXT,
    "testedAt" TIMESTAMP(3),
    "inventory" JSONB,
    "observedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceCredential" (
    "id" UUID NOT NULL,
    "serviceId" UUID NOT NULL,
    "kind" "CredentialKind" NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "keyId" TEXT NOT NULL,
    "nonce" BYTEA NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "tag" BYTEA NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceCertificate" (
    "fingerprint" TEXT NOT NULL,
    "serviceId" UUID NOT NULL,
    "serial" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "epoch" INTEGER NOT NULL,
    "state" TEXT NOT NULL,
    "certificate" TEXT NOT NULL,
    "requestHash" TEXT,
    "validFrom" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "retireAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceCertificate_pkey" PRIMARY KEY ("fingerprint")
);

-- CreateTable
CREATE TABLE "ServiceExchange" (
    "id" UUID NOT NULL,
    "serviceId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "epoch" INTEGER NOT NULL,
    "codeHash" TEXT NOT NULL,
    "challengeHash" TEXT,
    "challengeUntil" TIMESTAMP(3),
    "fingerprint" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "claimedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceExchange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceGrant" (
    "integrationId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "config" JSONB NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "ServiceGrant_pkey" PRIMARY KEY ("integrationId","ownerId")
);

-- CreateTable
CREATE TABLE "SecurityAudit" (
    "id" BIGSERIAL NOT NULL,
    "actorId" UUID,
    "serviceId" UUID,
    "event" TEXT NOT NULL,
    "revision" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SecurityAudit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ServiceIdentity_ref_key" ON "ServiceIdentity"("ref");

-- CreateIndex
CREATE INDEX "ServiceIdentity_nodeId_state_idx" ON "ServiceIdentity"("nodeId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceIdentity_kind_endpoint_key" ON "ServiceIdentity"("kind", "endpoint");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCredential_serviceId_kind_key" ON "ServiceCredential"("serviceId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCredential_keyId_nonce_key" ON "ServiceCredential"("keyId", "nonce");

-- CreateIndex
CREATE INDEX "ServiceCertificate_serviceId_role_state_idx" ON "ServiceCertificate"("serviceId", "role", "state");

-- CreateIndex
CREATE INDEX "ServiceExchange_serviceId_expiresAt_idx" ON "ServiceExchange"("serviceId", "expiresAt");

-- CreateIndex
CREATE INDEX "ServiceGrant_ownerId_idx" ON "ServiceGrant"("ownerId");

-- CreateIndex
CREATE INDEX "AgentRun_runtimeServiceId_status_idx" ON "AgentRun"("runtimeServiceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRun_runtimeServiceId_runtimeId_key" ON "AgentRun"("runtimeServiceId", "runtimeId");

-- AddForeignKey
ALTER TABLE "ServiceCredential" ADD CONSTRAINT "ServiceCredential_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceCertificate" ADD CONSTRAINT "ServiceCertificate_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceExchange" ADD CONSTRAINT "ServiceExchange_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Preserve the uniqueness of run receipts issued by the legacy runtime.
CREATE UNIQUE INDEX "AgentRun_legacy_runtimeId_key" ON "AgentRun"("runtimeId") WHERE "runtimeServiceId" IS NULL;
CREATE UNIQUE INDEX "ServiceIdentity_node_identity_key" ON "ServiceIdentity"("nodeId") WHERE "kind" = 'NODE';
