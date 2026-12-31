ALTER TABLE "ServiceCredential" ADD COLUMN "createdAt" TIMESTAMP(3), ADD COLUMN "lastUsedAt" TIMESTAMP(3);
UPDATE "ServiceCredential" SET "createdAt" = "updatedAt";
ALTER TABLE "ServiceCredential" ALTER COLUMN "createdAt" SET NOT NULL, ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
