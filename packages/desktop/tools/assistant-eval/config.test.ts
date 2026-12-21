/** The runner's settings: nothing is sent without a provider given at run time. */
import { describe, expect, it } from "vitest";
import { flagsToEnv, readConfig } from "./config";

describe("the runner's settings", () => {
  it("refuses to run without a provider, a model, or a key or base URL", () => {
    expect(() => readConfig({})).toThrow(/--provider/);
    expect(() => readConfig({ CSLOPE_EVAL_PROVIDER: "anthropic" })).toThrow(/--model/);
    expect(() => readConfig({ CSLOPE_EVAL_PROVIDER: "anthropic", CSLOPE_EVAL_MODEL: "m" })).toThrow(/CSLOPE_EVAL_KEY/);
    expect(() => readConfig({ CSLOPE_EVAL_PROVIDER: "openai-compatible", CSLOPE_EVAL_MODEL: "m" })).toThrow(/--base-url/);
    expect(() => readConfig({ CSLOPE_EVAL_PROVIDER: "other", CSLOPE_EVAL_MODEL: "m" })).toThrow(/--provider must be/);
  });

  it("allows plain http only on this computer, as the app does", () => {
    const local = { CSLOPE_EVAL_PROVIDER: "openai-compatible", CSLOPE_EVAL_MODEL: "m" };
    expect(() => readConfig({ ...local, CSLOPE_EVAL_BASE_URL: "http://192.168.1.5:8080/v1" })).toThrow(/https/);
    const c = readConfig({ ...local, CSLOPE_EVAL_BASE_URL: "http://localhost:8080/v1/" });
    expect(c.endpoint).toEqual({ provider: "openai-compatible", config: { baseUrl: "http://localhost:8080/v1", host: "localhost:8080", model: "m", key: null }, basicTools: false });
  });

  it("takes --basic-tools for the basic tool set", () => {
    expect(flagsToEnv(["--basic-tools"])).toEqual({ CSLOPE_EVAL_BASIC_TOOLS: "1" });
    const local = { CSLOPE_EVAL_PROVIDER: "openai-compatible", CSLOPE_EVAL_MODEL: "m", CSLOPE_EVAL_BASE_URL: "http://localhost:8080/v1" };
    expect(readConfig({ ...local, CSLOPE_EVAL_BASIC_TOOLS: "1" }).endpoint?.basicTools).toBe(true);
  });

  it("takes --effort and sends it as the app does, with room for thinking on the Anthropic API", () => {
    expect(flagsToEnv(["--effort", "high"])).toEqual({ CSLOPE_EVAL_EFFORT: "high" });
    const anthropic = readConfig({ CSLOPE_EVAL_PROVIDER: "anthropic", CSLOPE_EVAL_MODEL: "m", CSLOPE_EVAL_KEY: "k", CSLOPE_EVAL_EFFORT: "high" });
    expect(anthropic.endpoint?.config).toMatchObject({ effort: "high", maxTokens: 32000 });
    const local = { CSLOPE_EVAL_PROVIDER: "openai-compatible", CSLOPE_EVAL_MODEL: "m", CSLOPE_EVAL_BASE_URL: "http://localhost:8080/v1" };
    expect(readConfig({ ...local, CSLOPE_EVAL_EFFORT: "low" }).endpoint?.config).toEqual({
      baseUrl: "http://localhost:8080/v1",
      host: "localhost:8080",
      model: "m",
      key: null,
      effort: "low",
    });
    expect(readConfig(local).endpoint?.config).not.toHaveProperty("effort");
    expect(() => readConfig({ ...local, CSLOPE_EVAL_EFFORT: "max" })).toThrow(/--effort must be/);
  });

  it("reads the key from the variable --key-env names, never from a flag", () => {
    const c = readConfig({ CSLOPE_EVAL_PROVIDER: "anthropic", CSLOPE_EVAL_MODEL: "m", CSLOPE_EVAL_KEY_ENV: "MY_KEY", MY_KEY: "k" });
    expect(c.endpoint?.config).toMatchObject({ host: "api.anthropic.com", key: "k" });
    expect(() => flagsToEnv(["--key", "k"])).toThrow(/environment variable/);
  });

  it("takes the flags as the environment variables, and --scripted needs nothing else", () => {
    const env = flagsToEnv(["--scripted", "--provider=openai-compatible", "--only", "seismic,follow-up", "--repeat", "3", "--no-usage"]);
    expect(env).toEqual({
      CSLOPE_EVAL_SCRIPTED: "1",
      CSLOPE_EVAL_PROVIDER: "openai-compatible",
      CSLOPE_EVAL_ONLY: "seismic,follow-up",
      CSLOPE_EVAL_REPEAT: "3",
      CSLOPE_EVAL_NO_USAGE: "1",
    });
    expect(readConfig(env)).toMatchObject({ endpoint: null, scriptedProvider: "openai-compatible", only: ["seismic", "follow-up"], repeat: 3, askForUsage: false });
    expect(() => flagsToEnv(["--model"])).toThrow(/needs a value/);
    expect(() => flagsToEnv(["--what"])).toThrow(/Unknown argument/);
    expect(() => readConfig({ CSLOPE_EVAL_SCRIPTED: "1", CSLOPE_EVAL_REPEAT: "0" })).toThrow(/--repeat/);
  });
});
