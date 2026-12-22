-- CreateTable for JobLock
-- Used for distributed locking of background jobs like pruning across multiple instances.
CREATE TABLE "JobLock" (
    "name" TEXT NOT NULL PRIMARY KEY,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
