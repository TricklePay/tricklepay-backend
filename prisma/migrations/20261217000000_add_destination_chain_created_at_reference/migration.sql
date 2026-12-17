-- AlterTable
ALTER TABLE "Stream" ADD COLUMN "chainCreatedAt" BIGINT,
ADD COLUMN "reference" BYTEA;

-- AlterTable
ALTER TABLE "IndexedEvent" ADD COLUMN "destination" TEXT;
