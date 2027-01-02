import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JS Worker
import gateway from "../workers/id-gateway/src/index.js";

afterEach(() => vi.unstubAllGlobals());

describe("the login window", () => {
  it("stays tied to the page that opened it, whatever the server behind it sends", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html></html>", { headers: { "Content-Type": "text/html", "Cross-Origin-Opener-Policy": "same-origin" } }));
    const url = "https://id.grudge-studio.com/login?origin=https%3A%2F%2Fgames.grudge-studio.com&redirect_uri=https%3A%2F%2Fgames.grudge-studio.com%2F";
    const res = await gateway.fetch(new Request(url), { UPSTREAM: "https://upstream.example", PUBLIC_HOST: "https://id.grudge-studio.com" }, { waitUntil() {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("unsafe-none");
  });
});
