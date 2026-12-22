// Distributed locks for coordinating background jobs across multiple instances.
// Uses a simple lock table with an advisory lock pattern: acquire by inserting/updating,
// release by deleting. Lock is "owned" by the instance that created it and expires
// after a TTL if the owner crashes.

import { prisma } from "../db.js";

// Lock name for the prune job. Each job type gets its own lock entry.
const PRUNE_LOCK_NAME = "prune";

// Lock time-to-live in milliseconds. If the holder crashes without releasing,
// another instance can steal the lock after this duration.
const LOCK_TTL_MS = 60_000; // 60 seconds

/**
 * Attempts to acquire an exclusive lock for a background job.
 * Returns true if the lock was acquired, false if another instance holds it.
 *
 * Uses a database-backed lock pattern:
 * 1. Try to insert a new lock record. If it succeeds, we own the lock.
 * 2. If the record already exists:
 *    a. If its expiry time has passed, update it to steal the lock.
 *    b. Otherwise, another instance holds it; return false.
 *
 * The lock name identifies the job type. Only one instance can hold a lock
 * for a given name at any time.
 */
export async function acquirePruneLock(): Promise<boolean> {
  const lockName = PRUNE_LOCK_NAME;
  const expiresAt = new Date(Date.now() + LOCK_TTL_MS);

  try {
    // Try to insert a new lock record. If the lock name already exists (unique constraint),
    // the insert fails and we fall through to the update attempt.
    await prisma.jobLock.create({
      data: {
        name: lockName,
        expiresAt,
      },
    });
    return true;
  } catch (err) {
    // Expected: unique constraint violation if lock already exists.
    // Unexpected errors should propagate so the caller knows something is wrong.
    if (err instanceof Error && err.message.includes("unique")) {
      // Lock exists. Check if it's expired.
      const existing = await prisma.jobLock.findUnique({
        where: { name: lockName },
      });

      if (!existing) {
        // Race condition: lock was deleted between our insert attempt and now.
        // Try once more to insert.
        await prisma.jobLock.create({
          data: {
            name: lockName,
            expiresAt,
          },
        });
        return true;
      }

      if (existing.expiresAt < new Date()) {
        // Lock is expired. Steal it.
        await prisma.jobLock.update({
          where: { name: lockName },
          data: { expiresAt },
        });
        return true;
      }

      // Lock is held by another instance and hasn't expired.
      return false;
    }

    // Unexpected error.
    throw err;
  }
}

/**
 * Releases a lock previously acquired by this instance.
 * Safe to call even if the lock is not held (idempotent).
 */
export async function releasePruneLock(): Promise<void> {
  await prisma.jobLock.deleteMany({
    where: {
      name: PRUNE_LOCK_NAME,
    },
  });
}
