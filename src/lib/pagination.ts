export const MIN_LIMIT = 1;
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 50;

export interface PaginationQuery {
  limit?: unknown;
  offset?: unknown;
}

export interface Pagination {
  limit: number;
  offset: number;
}

export class PaginationValidationError extends Error {
  readonly statusCode = 400;
  readonly code = "VALIDATION_ERROR";

  constructor(public readonly parameter: "limit" | "offset") {
    super(`invalid ${parameter}`);
    this.name = "PaginationValidationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function parseNonNegativeInt(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const val = Number(trimmed);
  if (!Number.isSafeInteger(val)) return null;
  return val;
}

export function parseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  const val = parseNonNegativeInt(raw);
  if (val === null) {
    throw new PaginationValidationError("limit");
  }
  if (val < MIN_LIMIT) {
    throw new PaginationValidationError("limit");
  }
  return Math.min(val, MAX_LIMIT);
}

export function parseOffset(raw: unknown): number {
  if (raw === undefined) return 0;
  const val = parseNonNegativeInt(raw);
  if (val === null) {
    throw new PaginationValidationError("offset");
  }
  return val;
}

/** Parse the shared limit/offset query parameters used by paginated routes. */
export function parsePagination(query?: PaginationQuery): Pagination {
  const safeQuery = query && typeof query === "object" ? query : {};
  return {
    limit: parseLimit(safeQuery.limit),
    offset: parseOffset(safeQuery.offset),
  };
}