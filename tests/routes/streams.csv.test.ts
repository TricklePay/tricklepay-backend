import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const streamsRepo = vi.hoisted(() => ({
  getStream: vi.fn(),
  listStreams: vi.fn(),
  countStreams: vi.fn(),
  aggregateStreams: vi.fn(),
}));

vi.mock("../../src/repositories/streams.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/streams.js")>();
  return {
    ...actual,
    ...streamsRepo,
  };
});

const { encodeCursor } = await import("../../src/repositories/streams.js");
const { streamRoutes } = await import("../../src/routes/streams.js");

const SENDER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const RECIPIENT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const TOKEN = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";

function makeStream(overrides: Record<string, unknown> = {}) {
  return {
    streamId: 42n,
    sender: SENDER,
    recipient: RECIPIENT,
    token: TOKEN,
    totalAmount: { toString: () => "170141183460469231731687303715884105727" },
    withdrawn: { toString: () => "0" },
    startTime: 1700000000n,
    endTime: 1700003600n,
    cliffTime: 1700000000n,
    cancelled: false,
    createdLedger: 100,
    updatedLedger: 200,
    lastEventId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

async function requestStreams(url: string, headers: Record<string, string> = {}) {
  const app = Fastify();
  await app.register(streamRoutes);
  const response = await app.inject({ method: "GET", url, headers });
  await app.close();
  return response;
}

describe("GET /streams CSV output (#829)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()], nextCursor: undefined });
    streamsRepo.countStreams.mockResolvedValue(1);
  });

  it("returns RFC 4180 CSV with documented columns when Accept: text/csv is sent", async () => {
    const res = await requestStreams("/streams", { accept: "text/csv" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toMatch(
      /^attachment; filename="streams-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers["etag"]).toBeDefined();

    const lines = res.body.split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      "id,sender,recipient,token,totalAmount,withdrawn,vested,withdrawable,locked,startTime,endTime,cliffTime,cancelled,cancelledAt,progress,status,updatedLedger,chainCreatedAt,reference",
    );
    expect(lines[1]).toContain("170141183460469231731687303715884105727");
  });

  it("returns CSV when format=csv is specified and ignores includeTotal", async () => {
    streamsRepo.listStreams.mockResolvedValue({
      streams: [makeStream({ cancelled: true, endTime: 1700001800n })],
      nextCursor: undefined,
    });

    const res = await requestStreams("/streams?format=csv&includeTotal=true");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(streamsRepo.countStreams).not.toHaveBeenCalled();

    const cells = res.body.split("\r\n")[1]!.split(",");
    expect(cells[12]).toBe("true");
    expect(cells[13]).toBe("1700001800");
  });

  it("passes pagination, filters, and sorting through to listStreams identically to JSON", async () => {
    const cursor = encodeCursor(10n);
    const res = await requestStreams(
      `/streams?format=csv&sender=${SENDER.toLowerCase()}&status=streaming&sort=endTime&sortDirection=asc&limit=25&cursor=${encodeURIComponent(cursor)}`,
    );

    expect(res.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({
        sender: SENDER,
        status: "streaming",
        sortKey: "endTime",
        sortDirection: "asc",
        limit: 25,
        cursor,
      }),
      expect.any(BigInt),
    );
  });

  it("supports 304 Not Modified via If-None-Match on CSV responses", async () => {
    const first = await requestStreams("/streams?format=csv");
    const etag = first.headers["etag"] as string;
    const second = await requestStreams("/streams?format=csv", { "if-none-match": etag });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe("");
  });
});
