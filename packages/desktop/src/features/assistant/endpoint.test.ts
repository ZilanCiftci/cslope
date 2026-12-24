import { describe, expect, it } from "vitest";
import { ANTHROPIC_BASE_URL, resolveEndpoint } from "./endpoint";

const HTTPS_ONLY = "Use an https:// address; plain http:// is allowed only for a server on this computer (localhost).";
const NO_QUERY = "Remove the query or fragment (? or #) from the base URL.";

describe("resolveEndpoint", () => {
  it("gives the Anthropic API its fixed address, whatever is typed", () => {
    for (const typed of ["", "http://elsewhere.example.com/v1", "not a url"]) {
      expect(resolveEndpoint("anthropic", typed)).toEqual({ ok: true, baseUrl: ANTHROPIC_BASE_URL, host: "api.anthropic.com" });
    }
  });

  it.each([
    ["https://models.example.com/v1", "https://models.example.com/v1", "models.example.com"],
    ["https://models.example.com/v1/", "https://models.example.com/v1", "models.example.com"],
    ["https://models.example.com/v1///", "https://models.example.com/v1", "models.example.com"],
    ["https://models.example.com/", "https://models.example.com", "models.example.com"],
    ["https://models.example.com", "https://models.example.com", "models.example.com"],
    ["  https://models.example.com:8443/api/v1/  ", "https://models.example.com:8443/api/v1", "models.example.com:8443"],
    ["https://localhost.example.com/v1", "https://localhost.example.com/v1", "localhost.example.com"],
    // plain http, for a server on this computer only
    ["http://localhost:11434/v1", "http://localhost:11434/v1", "localhost:11434"],
    ["http://localhost:11434/v1/", "http://localhost:11434/v1", "localhost:11434"],
    ["http://127.0.0.1:8080/v1", "http://127.0.0.1:8080/v1", "127.0.0.1:8080"],
    ["http://[::1]:8080/v1", "http://[::1]:8080/v1", "[::1]:8080"],
    ["http://localhost", "http://localhost", "localhost"],
  ])("accepts %j as %s", (typed, baseUrl, host) => {
    expect(resolveEndpoint("openai-compatible", typed)).toEqual({ ok: true, baseUrl, host });
  });

  it.each([
    ["", "Enter the base URL of the endpoint, for example http://localhost:11434/v1."],
    ["   ", "Enter the base URL of the endpoint, for example http://localhost:11434/v1."],
    ["localhost", "The base URL is not a valid address. Enter it with https:// or http://."],
    ["models.example.com/v1", "The base URL is not a valid address. Enter it with https:// or http://."],
    ["ftp://models.example.com/v1", "The base URL must start with https:// or http://."],
    ["file:///etc/hosts", "The base URL must start with https:// or http://."],
    // plain http to another computer
    ["http://models.example.com/v1", HTTPS_ONLY],
    ["http://localhost.example.com/v1", HTTPS_ONLY],
    ["http://localhost.example.com:11434/v1", HTTPS_ONLY],
    ["http://127.0.0.1.example.com/v1", HTTPS_ONLY],
    ["http://127.0.0.2:8080/v1", HTTPS_ONLY],
    ["http://192.168.1.20:11434/v1", HTTPS_ONLY],
    ["http://[::2]:8080/v1", HTTPS_ONLY],
    ["http://notlocalhost/v1", HTTPS_ONLY],
    // a user name must not move the host
    ["http://localhost@models.example.com/v1", HTTPS_ONLY],
    ["https://user:secret@models.example.com/v1", "Leave the user name and password out of the base URL; enter a key instead."],
    ["http://user@localhost:11434/v1", "Leave the user name and password out of the base URL; enter a key instead."],
    // a query or a fragment
    ["https://models.example.com/v1?key=abc", NO_QUERY],
    ["https://models.example.com/v1#top", NO_QUERY],
    ["http://localhost:11434/v1?x=1", NO_QUERY],
    ["http://localhost:11434/v1/#a", NO_QUERY],
  ])("refuses %j: %s", (typed, error) => {
    expect(resolveEndpoint("openai-compatible", typed)).toEqual({ ok: false, error });
  });
});
