import Fastify from "fastify";

import type { Stream } from "@prisma/client";

import { beforeEach, describe, expect, it, vi } from "vitest";

const repo = vi.hoisted(() => ({
  getStream: vi.fn(),
}));

vi.mock("../../../src/repositories/streams.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/repositories/streams.js")>();
  return { ...actual, ...repo };
});

const { QueryTimeoutError } = await import("../../../src/db.js");
const { registerSharedSchemas } = await import("../../../src/schema-registration.js");
const { registerStreamScheduleRoute } = await import(
  "../../../src/routes/streams/schedule.js"
);

const MAX_INT128 = 170141183460469231731687303715884105727n;

function makeStream(overrides: Partial<Record<keyof Stream, unknown>> = {}): Stream {
  return {
    streamId: 42n,
    sender: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    recipient: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    token: "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
    totalAmount: 1_000n,
    withdrawn: 0n,
    startTime: 1_000n,
    endTime: 2_000n,
    cliffTime: 1_000n,
    cancelled: false,
    createdLedger: 100,
    updatedLedger: 200,
    cancelledAt: null,
    recipientAmount: 0n,
    chainCreatedAt: null,
    reference: null,
    lastEventId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as unknown as Stream;
}

async function getSchedule(
  id: string,
  query = "",
  headers: Record<string, string> = {},
) {
  const app = Fastify({ logger: false });
  registerSharedSchemas(app);
  registerStreamScheduleRoute(app);
  const response = await app.inject({
    method: "GET",
    url: `/streams/${id}/schedule${query ? `?${query}` : ""}`,
    headers,
  });
  await app.close();
  return response;
}

beforeEach(() => {
  repo.getStream.mockReset();
});

describe("GET /streams/:id/schedule", () => {
  it("returns schedule points for a pending stream", async () => {
    repo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: 1_000n,
        startTime: 2_000_000_000n,
        endTime: 2_000_003_600n,
        cliffTime: 2_000_000_000n,
      }),
    );

    const response = await getSchedule("42", "points=5");

    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([
      { time: "2000000000", amount: "0", vested: "0" },
      { time: "2000000900", amount: "250", vested: "250" },
      { time: "2000001800", amount: "500", vested: "500" },
      { time: "2000002700", amount: "750", vested: "750" },
      { time: "2000003600", amount: "1000", vested: "1000" },
    ]);
    expect(repo.getStream).toHaveBeenCalledWith({ streamId: 42n });
  });

  it("returns schedule points for a streaming stream", async () => {
    repo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: 900n,
        startTime: 1_000n,
        endTime: 4_000n,
        cliffTime: 1_000n,
      }),
    );

    const response = await getSchedule("42", "points=4");

    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "2000", amount: "300", vested: "300" },
      { time: "3000", amount: "600", vested: "600" },
      { time: "4000", amount: "900", vested: "900" },
    ]);
  });

  it("returns schedule points for a completed stream", async () => {
    repo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: 1_200n,
        startTime: 100n,
        endTime: 400n,
        cliffTime: 100n,
      }),
    );

    const response = await getSchedule("42", "points=4");

    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([
      { time: "100", amount: "0", vested: "0" },
      { time: "200", amount: "400", vested: "400" },
      { time: "300", amount: "800", vested: "800" },
      { time: "400", amount: "1200", vested: "1200" },
    ]);
  });

  it("returns schedule points frozen at cancellation for a cancelled stream", async () => {
    repo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: 400n,
        startTime: 1_000n,
        endTime: 1_400n,
        cliffTime: 1_000n,
        cancelled: true,
      }),
    );

    const response = await getSchedule("42", "points=3");

    expect(response.statusCode).toBe(200);
    const points = response.json().points as Array<{ time: string; vested: string }>;
    expect(points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "1200", amount: "200", vested: "200" },
      { time: "1400", amount: "400", vested: "400" },
    ]);
    expect(points.at(-1)?.time).toBe("1400");
    expect(points.at(-1)?.vested).toBe("400");
  });

  it("returns a linear schedule when there is no cliff", async () => {
    repo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: 1_000n,
        startTime: 1_000n,
        endTime: 2_000n,
        cliffTime: 1_000n,
      }),
    );

    const response = await getSchedule("42", "points=3");

    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "1500", amount: "500", vested: "500" },
      { time: "2000", amount: "1000", vested: "1000" },
    ]);
  });

  it("holds vesting until the end when the cliff is at the end", async () => {
    repo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: 1_000n,
        startTime: 1_000n,
        endTime: 2_000n,
        cliffTime: 2_000n,
      }),
    );

    const response = await getSchedule("42", "points=5");

    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "1250", amount: "0", vested: "0" },
      { time: "1500", amount: "0", vested: "0" },
      { time: "1750", amount: "0", vested: "0" },
      { time: "2000", amount: "1000", vested: "1000" },
    ]);
  });

  it("keeps large uint128 amounts exact in the response", async () => {
    repo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: MAX_INT128,
        startTime: 0n,
        endTime: 3n,
        cliffTime: 0n,
      }),
    );

    const response = await getSchedule("42", "points=3");

    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([
      { time: "0", amount: "0", vested: "0" },
      {
        time: "1",
        amount: "56713727820156410577229101238628035242",
        vested: "56713727820156410577229101238628035242",
      },
      {
        time: "3",
        amount: "170141183460469231731687303715884105727",
        vested: "170141183460469231731687303715884105727",
      },
    ]);
  });

  it("defaults to 50 points and clamps explicit counts to the supported range", async () => {
    repo.getStream.mockResolvedValue(makeStream());

    const defaultResponse = await getSchedule("42");
    expect(defaultResponse.statusCode).toBe(200);
    expect(defaultResponse.json().points).toHaveLength(50);

    const customResponse = await getSchedule("42", "points=7");
    expect(customResponse.statusCode).toBe(200);
    expect(customResponse.json().points).toHaveLength(7);

    const cappedResponse = await getSchedule("42", "points=500");
    expect(cappedResponse.statusCode).toBe(200);
    expect(cappedResponse.json().points).toHaveLength(100);

    const raisedResponse = await getSchedule("42", "points=1");
    expect(raisedResponse.statusCode).toBe(200);
    expect(raisedResponse.json().points).toHaveLength(2);
  });

  it.each(["points=abc", "points=-5", "points=0", "points=1.5", "points="])(
    "rejects invalid points parameter %s with 400",
    async (query) => {
      const response = await getSchedule("42", query);

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(repo.getStream).not.toHaveBeenCalled();
    },
  );

  it("sets cache headers and honors If-None-Match", async () => {
    repo.getStream.mockResolvedValue(makeStream({ updatedLedger: 777 }));

    const first = await getSchedule("42", "points=7");
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("public, max-age=30");
    expect(first.headers.etag).toBe('"777-schedule-7"');

    const notModified = await getSchedule("42", "points=7", {
      "if-none-match": '"777-schedule-7"',
    });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.body).toBe("");

    const changed = await getSchedule("42", "points=7", {
      "if-none-match": '"776-schedule-7"',
    });
    expect(changed.statusCode).toBe(200);
  });

  it("returns 404 when the stream does not exist", async () => {
    repo.getStream.mockResolvedValue(null);

    const response = await getSchedule("42");

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects malformed stream ids with 400", async () => {
    for (const id of ["not-an-id", "-1", "1.5"]) {
      const response = await getSchedule(id);
      expect(response.statusCode, `id=${id}`).toBe(400);
      expect(response.json()).toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(repo.getStream).not.toHaveBeenCalled();
  });

  it("returns 404 for a stream id outside the uint64 range", async () => {
    const response = await getSchedule("999999999999999999999999999");

    expect(response.statusCode).toBe(404);
    expect(repo.getStream).not.toHaveBeenCalled();
  });

  it("maps a query timeout to a 500 response", async () => {
    repo.getStream.mockRejectedValue(new QueryTimeoutError(100));

    const response = await getSchedule("42");

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      error: "internal server error",
    });
  });
});
