// @vitest-environment node
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { latestAppRelease, latestRelease, toLatestRelease } from "./latest-release";

const answer = (status: number, body: unknown = {}) =>
  (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;
const cacheFile = () => join(mkdtempSync(join(tmpdir(), "release-")), "cache.json");

describe("latest release", () => {
  it("finds the installer among the assets", () => {
    const r = toLatestRelease({
      tag_name: "v0.1.0",
      html_url: "https://github.com/x/y/releases/tag/v0.1.0",
      assets: [
        { name: "cSlope-Windows-0.1.0-Setup.exe", browser_download_url: "https://dl/setup.exe" },
        { name: "cSlope-Windows-0.1.0-Setup.exe.sha256", browser_download_url: "https://dl/setup.sha256" },
        { name: "cSlope-verification-report.pdf", browser_download_url: "https://dl/report.pdf" },
      ],
    });
    expect(r).toEqual({
      tag: "v0.1.0",
      version: "0.1.0",
      url: "https://github.com/x/y/releases/tag/v0.1.0",
      installer: "https://dl/setup.exe",
    });
  });

  it("leaves out files the release does not have", () => {
    const r = toLatestRelease({ tag_name: "v0.2.0", html_url: "u", assets: [] });
    expect(r.installer).toBeUndefined();
  });

  it("takes the newest app release, whichever release is marked latest", async () => {
    const rel = (tag_name: string, extra: object = {}) => ({ tag_name, html_url: `u/${tag_name}`, assets: [], ...extra });
    const list = [
      rel("py-v0.3.0"),
      rel("v0.3.0", { draft: true }),
      rel("v0.3.0-beta.1", { prerelease: true }),
      rel("v0.2.0", { assets: [{ name: "cSlope-Windows-0.2.0-Setup.exe", browser_download_url: "https://dl/setup.exe" }] }),
      rel("v0.1.0"),
    ];
    expect(latestAppRelease(list)?.tag_name).toBe("v0.2.0");
    expect(latestAppRelease([rel("py-v0.1.0")])).toBeUndefined();
    const r = await latestRelease({ VERCEL_ENV: "production" }, answer(200, list), cacheFile());
    expect(r).toMatchObject({ tag: "v0.2.0", version: "0.2.0", installer: "https://dl/setup.exe" });
    expect(await latestRelease({ VERCEL_ENV: "production" }, answer(200, []), cacheFile())).toBeNull();
  });

  it("takes the highest version, not the release made last, and only a tag that is exactly v1.2.3", () => {
    const rel = (tag_name: string, more: object = {}) => ({ tag_name, html_url: "", assets: [], ...more });
    // GitHub lists the releases by when they were made: a fix of an older version comes first.
    expect(latestAppRelease([rel("v0.1.9"), rel("v0.10.0"), rel("v0.2.0")])?.tag_name).toBe("v0.10.0");
    expect(latestAppRelease([rel("v9.0.0-rc.1"), rel("v9"), rel("v9.0.0x"), rel("v0.2.0")])?.tag_name).toBe("v0.2.0");
    expect(latestAppRelease([rel("v1.0.0", { draft: true }), rel("v0.9.0", { prerelease: true }), rel("v0.2.0")])?.tag_name).toBe("v0.2.0");
  });

  it("fails a production build when GitHub cannot be asked (#63)", async () => {
    const cache = cacheFile();
    await expect(latestRelease({ VERCEL_ENV: "production" }, answer(401), cache)).rejects.toThrow(/GitHub answered 401/);
    const unreachable = (() => Promise.reject(new Error("timeout"))) as unknown as typeof fetch;
    await expect(latestRelease({ VERCEL_ENV: "production" }, unreachable, cache)).rejects.toThrow(/could not be reached/);
    expect(existsSync(cache)).toBe(false);
  });

  it("builds a preview without links when GitHub cannot be asked, and does not cache the failure", async () => {
    const cache = cacheFile();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await latestRelease({ VERCEL_ENV: "preview" }, answer(403), cache)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/GitHub answered 403/));
    expect(existsSync(cache)).toBe(false);
    warn.mockRestore();
  });

  it("caches an answer, also that there is no release yet", async () => {
    const cache = cacheFile();
    expect(await latestRelease({ VERCEL_ENV: "production" }, answer(404), cache)).toBeNull();
    expect(existsSync(cache)).toBe(true);
    const r = await latestRelease({}, answer(500), cache);
    expect(r).toBeNull(); // from the cache, not the failing answer
  });
});
