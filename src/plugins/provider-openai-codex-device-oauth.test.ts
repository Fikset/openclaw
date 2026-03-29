import { describe, expect, it, vi } from "vitest";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { loginOpenAICodexDeviceCode } from "./provider-openai-codex-device-oauth.js";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
}

function createPrompter() {
  const spin = { update: vi.fn(), stop: vi.fn() };
  const prompter: Pick<WizardPrompter, "note" | "progress" | "text" | "confirm" | "intro" | "outro" | "select" | "multiselect"> = {
    note: vi.fn(async () => {}),
    progress: vi.fn(() => spin),
    text: vi.fn(async () => ""),
    confirm: vi.fn(async () => false),
    intro: vi.fn(async () => {}),
    outro: vi.fn(async () => {}),
    select: vi.fn(async () => ""),
    multiselect: vi.fn(async () => []),
  };
  return { prompter: prompter as WizardPrompter, spin };
}

function createRuntime(): RuntimeEnv {
  return {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn((code: number) => {
      throw new Error(`exit:${code}`);
    }),
  };
}

describe("loginOpenAICodexDeviceCode", () => {
  it("requests a device code, waits for approval, and exchanges tokens", async () => {
    const { prompter, spin } = createPrompter();
    const runtime = createRuntime();
    const openUrl = vi.fn(async () => {});
    const sleepImpl = vi.fn(async () => {});
    let pollCount = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/accounts/deviceauth/usercode")) {
        return jsonResponse({
          device_auth_id: "device-1",
          user_code: "CODE-1234",
          interval: "5",
        });
      }
      if (url.endsWith("/api/accounts/deviceauth/token")) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response("", { status: 404 });
        }
        return jsonResponse({
          authorization_code: "auth-code-1",
          code_verifier: "verifier-1",
        });
      }
      if (url.endsWith("/oauth/token")) {
        return jsonResponse({
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
          id_token: "id-token",
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const result = await loginOpenAICodexDeviceCode({
      prompter,
      runtime,
      openUrl,
      fetchImpl: fetchImpl as typeof fetch,
      sleepImpl,
    });

    expect(result).toEqual({
      access: "access-token",
      refresh: "refresh-token",
      expires: expect.any(Number),
    });
    expect(openUrl).toHaveBeenCalledWith("https://auth.openai.com/codex/device");
    expect(sleepImpl).toHaveBeenCalledWith(8000);
    expect(spin.update).toHaveBeenCalledWith("Device code ready");
    expect(spin.update).toHaveBeenCalledWith("Waiting for device code approval…");
    expect(spin.stop).toHaveBeenCalledWith("OpenAI OAuth complete");
    expect(runtime.error).not.toHaveBeenCalled();
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("never share"),
      "OpenAI Codex Device Code",
    );
  });
});
