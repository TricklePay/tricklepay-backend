import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const streamsRepo = vi.hoisted(() => ({ getStream: vi.fn() }));

vi.mock("../../src/repositories/streams.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/streams.js")>();
  return { ...actual, getStream: streamsRepo.getStream };
});

const { streamUpdateRoutes } = await import("../../src/routes/stream-updates.js");

describe("GET /streams/:id/updates", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    streamsRepo.getStream.mockResolvedValue(null);
  });

  it("uses the shared stream id parser for padded ids", async () => {
    const app = Fastify();
    await app.register(streamUpdateRoutes);

    const response = await app.inject({ method: "GET", url: "/streams/007/updates" });

    expect(response.statusCode).toBe(404);
    expect(streamsRepo.getStream).toHaveBeenCalledWith({ streamId: 7n });
    await app.close();
  });

  it.each(["-1", "1.5", "18446744073709551616"])('rejects "%s" like the detail route', async (id) => {
    const app = Fastify();
    await app.register(streamUpdateRoutes);

    const response = await app.inject({ method: "GET", url: `/streams/${id}/updates` });

    expect(response.statusCode).toBe(400);
    expect(streamsRepo.getStream).not.toHaveBeenCalled();
    await app.close();
  });
});
