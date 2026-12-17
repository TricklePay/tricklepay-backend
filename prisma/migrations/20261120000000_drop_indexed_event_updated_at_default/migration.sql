-- AlterTable
-- destructive: dropping the column default does not delete data; updatedAt is supplied by the application
ALTER TABLE "IndexedEvent" ALTER COLUMN "updatedAt" DROP DEFAULT;
