-- AlterTable
ALTER TABLE "Stream" ADD COLUMN "reference" BYTEA;

-- CreateIndex
CREATE INDEX "Stream_reference_idx" ON "Stream"("reference");
