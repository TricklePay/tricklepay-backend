// RFC 4180 CSV serialization for stream list exports.

export const STREAM_CSV_COLUMNS = [
  "id",
  "sender",
  "recipient",
  "token",
  "totalAmount",
  "withdrawn",
  "vested",
  "withdrawable",
  "locked",
  "startTime",
  "endTime",
  "cliffTime",
  "cancelled",
  "cancelledAt",
  "progress",
  "status",
  "updatedLedger",
  "chainCreatedAt",
  "reference",
] as const;

export type StreamCsvColumn = (typeof STREAM_CSV_COLUMNS)[number];

/**
 * Escapes a single CSV field per RFC 4180.
 *
 * Nullish values serialize as empty strings. Values containing commas, double
 * quotes, CR, or LF are wrapped in double quotes with internal quotes doubled.
 */
export function escapeCsvField(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  const str = String(value);
  if (str.includes(",") || str.includes("\"") || str.includes("\r") || str.includes("\n")) {
    return `"${str.replace(/"/g, "\"\"")}"`;
  }
  return str;
}

/**
 * Serializes stream view objects into an RFC 4180 CSV string with CRLF line
 * endings and no BOM.
 */
export function serializeStreamsCsv(
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: readonly string[] = STREAM_CSV_COLUMNS,
): string {
  const header = columns.map(escapeCsvField).join(",");
  const lines = rows.map((row) =>
    columns.map((col) => escapeCsvField(row[col])).join(","),
  );
  return [header, ...lines].join("\r\n");
}

/**
 * Resolves whether GET /streams should respond with CSV instead of JSON.
 *
 * An explicit `format` query parameter takes precedence over the `Accept`
 * header. Without `format`, `text/csv` is selected when present in `Accept`
 * and not strictly outranked by `application/json`.
 */
export function wantsCsvResponse(format?: string, acceptHeader?: string): boolean {
  if (format === "csv") return true;
  if (format === "json") return false;
  if (!acceptHeader) return false;

  let csvQ = -1;
  let jsonQ = -1;
  for (const part of acceptHeader.split(",")) {
    const [rawType, ...params] = part.trim().toLowerCase().split(";");
    const mediaType = rawType?.trim();
    if (mediaType !== "text/csv" && mediaType !== "application/json") continue;

    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k === "q" && v !== undefined) {
        const parsed = Number.parseFloat(v);
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (mediaType === "text/csv") csvQ = Math.max(csvQ, q);
    if (mediaType === "application/json") jsonQ = Math.max(jsonQ, q);
  }

  return csvQ > 0 && csvQ >= jsonQ;
}
