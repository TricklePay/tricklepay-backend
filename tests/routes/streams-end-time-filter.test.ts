import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /streams endsAfter / endsBefore (#915).

const streamsRepo = vi.hoisted(() => ({
  getStream: vi.fn(),
  listStreams: vi.fn(),
  countStreams: vi.fn(),
  aggregateStreams: vi.fn(),
}));

vi.mock("../../src/repositories/streams.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/streams.js")>();
  return { ...actual, ...streamsRepo };
});

const { encodeCursor } = await import("../../src/repositories/streams.js");
const { streamRoutes } = await import("../../src/routes/streams.js");

async function list(url: string) {
  const app = Fastify();
  await app.register(streamRoutes);
  const response = await app.inject({ method: "GET", url });
  await app.close();
  return response;
}

beforeEach(() => {
  vi.resetAllMocks();
  streamsRepo.listStreams.mockResolvedValue({ streams: [] });
  streamsRepo.countStreams.mockResolvedValue(0);
});

describe("GET /streams end time range (#915)", () => {
  it("passes both bounds to the repository as bigints", async () => {
    const response = await list("/streams?endsAfter=1767225600&endsBefore=1767830400");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ endsAfter: 1767225600n, endsBefore: 1767830400n }),
    );
  });

  it("accepts a single bound", async () => {
    await list("/streams?endsBefore=10");
    const filter = streamsRepo.listStreams.mock.calls[0][0];
    expect(filter.endsBefore).toBe(10n);
    expect(filter.endsAfter).toBeUndefined();
  });

  it("accepts the uint64 bounds", async () => {
    expect((await list("/streams?endsAfter=0")).statusCode).toBe(200);
    expect((await list("/streams?endsBefore=18446744073709551615")).statusCode).toBe(200);
  });

  it.each([
    ["endsAfter", "-1"],
    ["endsAfter", "1.5"],
    ["endsBefore", "soon"],
    ["endsBefore", "2026-01-01"],
    ["endsAfter", "18446744073709551616"],
  ])("rejects %s=%s with 400", async (field, value) => {
    const response = await list(`/streams?${field}=${encodeURIComponent(value)}`);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "VALIDATION_ERROR", error: `invalid ${field}` });
    expect(streamsRepo.listStreams).not.toHaveBeenCalled();
  });

  it("combines with status, passing the current time for the status predicate", async () => {
    const response = await list("/streams?status=streaming&endsBefore=1767830400&includeTotal=true");
    expect(response.statusCode).toBe(200);
    const [filter, now] = streamsRepo.listStreams.mock.calls[0];
    expect(filter).toMatchObject({ status: "streaming", endsBefore: 1767830400n });
    expect(typeof now).toBe("bigint");
    expect(streamsRepo.countStreams.mock.calls[0][0]).toMatchObject({ status: "streaming", endsBefore: 1767830400n });
  });

  it("keeps the range on the next page when paging with a cursor", async () => {
    const cursor = encodeCursor(99n);
    const response = await list(`/streams?endsAfter=100&cursor=${encodeURIComponent(cursor)}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams.mock.calls[0][0]).toMatchObject({ endsAfter: 100n, cursor: 99n });
  });

  it("documents both parameters in the OpenAPI spec", async () => {
    const { buildServer } = await import("../../src/server.js");
    const app = await buildServer();
    await app.register(streamRoutes);
    await app.ready();
    const spec = (await app.inject({ method: "GET", url: "/docs/json" })).json();
    await app.close();
    const params = spec.paths["/streams"].get.parameters as Array<{ name: string; in: string; description?: string }>;
    for (const name of ["endsAfter", "endsBefore"]) {
      const param = params.find((p) => p.name === name);
      expect(param).toMatchObject({ in: "query" });
      expect(param?.description).toMatch(/Unix timestamp/);
    }
  });
});
