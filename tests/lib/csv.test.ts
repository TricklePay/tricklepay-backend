import { describe, expect, it } from "vitest";

import {
  escapeCsvField,
  serializeStreamsCsv,
  STREAM_CSV_COLUMNS,
  wantsCsvResponse,
} from "../../src/lib/csv.js";

describe("escapeCsvField", () => {
  it("serializes null and undefined as empty string", () => {
    expect(escapeCsvField(null)).toBe("");
    expect(escapeCsvField(undefined)).toBe("");
  });

  it("escapes commas, quotes, CR, and LF per RFC 4180", () => {
    expect(escapeCsvField("plain")).toBe("plain");
    expect(escapeCsvField("a,b")).toBe("\"a,b\"");
    expect(escapeCsvField("say \"hi\"")).toBe("\"say \"\"hi\"\"\"");
    expect(escapeCsvField("line1\nline2")).toBe("\"line1\nline2\"");
    expect(escapeCsvField("line1\r\nline2")).toBe("\"line1\r\nline2\"");
  });

  it("keeps large integer strings exact without precision loss", () => {
    const big = "170141183460469231731687303715884105727";
    expect(escapeCsvField(big)).toBe(big);
  });
});

describe("serializeStreamsCsv", () => {
  it("uses CRLF line endings, no BOM, and the documented columns", () => {
    const csv = serializeStreamsCsv([
      {
        id: "42",
        sender: "GA1",
        recipient: "GB2",
        token: "CA3",
        totalAmount: "170141183460469231731687303715884105727",
        withdrawn: "0",
        vested: "100",
        withdrawable: "100",
        locked: "170141183460469231731687303715884105627",
        startTime: "1700000000",
        endTime: "1700003600",
        cliffTime: "1700000000",
        cancelled: false,
        cancelledAt: null,
        progress: 50,
        status: "streaming",
      },
    ]);

    expect(csv.startsWith("\uFEFF")).toBe(false);
    const lines = csv.split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(STREAM_CSV_COLUMNS.join(","));
    expect(lines[1]).toBe(
      "42,GA1,GB2,CA3,170141183460469231731687303715884105727,0,100,100,170141183460469231731687303715884105627,1700000000,1700003600,1700000000,false,,50,streaming",
    );
  });
});

describe("wantsCsvResponse", () => {
  it("prefers explicit format query parameter over Accept header", () => {
    expect(wantsCsvResponse("csv", "application/json")).toBe(true);
    expect(wantsCsvResponse("json", "text/csv")).toBe(false);
  });

  it("negotiates based on Accept header quality values", () => {
    expect(wantsCsvResponse(undefined, "text/csv")).toBe(true);
    expect(wantsCsvResponse(undefined, "text/csv, application/json;q=0.9")).toBe(true);
    expect(wantsCsvResponse(undefined, "application/json, text/csv;q=0.5")).toBe(false);
    expect(wantsCsvResponse(undefined, "application/json")).toBe(false);
    expect(wantsCsvResponse(undefined, undefined)).toBe(false);
  });
});
