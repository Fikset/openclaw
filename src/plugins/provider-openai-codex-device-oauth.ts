import type { OAuthCredentials } from "@mariozechner/pi-ai/oauth";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter } from "../wizard/prompts.js";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const ISSUER = "https://auth.openai.com";
const DEVICE_CODE_VERIFICATION_URL = `${ISSUER}/codex/device`;
const OAUTH_POLLING_SAFETY_MARGIN_MS = 3000;
const OAUTH_DEVICE_CODE_TIMEOUT_MS = 10 * 60 * 1000;
const OPENCLAW_DEVICE_AUTH_USER_AGENT = `openclaw/${process.env.npm_package_version ?? "dev"}`;

interface TokenResponse {
  id_token: string;
  access_token: string;
  refresh_token: string;
  expires_in?: number;
}

interface DeviceCodeResponse {
  device_auth_id: string;
  user_code: string;
  interval: string;
}

interface DeviceTokenResponse {
  authorization_code: string;
  code_verifier: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestDeviceCode(fetchImpl: typeof fetch): Promise<DeviceCodeResponse> {
  const response = await fetchImpl(`${ISSUER}/api/accounts/deviceauth/usercode`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": OPENCLAW_DEVICE_AUTH_USER_AGENT,
    },
    body: JSON.stringify({ client_id: CLIENT_ID }),
  });

  if (!response.ok) {
    throw new Error(`Device code request failed: ${response.status}`);
  }

  const payload = (await response.json()) as Partial<DeviceCodeResponse>;
  if (!payload.device_auth_id || !payload.user_code || !payload.interval) {
    throw new Error("Device code request returned an incomplete payload");
  }

  return {
    device_auth_id: payload.device_auth_id,
    user_code: payload.user_code,
    interval: payload.interval,
  };
}

async function pollForDeviceToken(params: {
  fetchImpl: typeof fetch;
  deviceAuthId: string;
  userCode: string;
  intervalMs: number;
  timeoutMs: number;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<DeviceTokenResponse> {
  const startedAt = Date.now();
  const sleepImpl = params.sleepImpl ?? sleep;

  while (Date.now() - startedAt < params.timeoutMs) {
    const response = await params.fetchImpl(`${ISSUER}/api/accounts/deviceauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": OPENCLAW_DEVICE_AUTH_USER_AGENT,
      },
      body: JSON.stringify({
        device_auth_id: params.deviceAuthId,
        user_code: params.userCode,
      }),
    });

    if (response.ok) {
      const payload = (await response.json()) as Partial<DeviceTokenResponse>;
      if (!payload.authorization_code || !payload.code_verifier) {
        throw new Error("Device code authorization returned incomplete payload");
      }
      return {
        authorization_code: payload.authorization_code,
        code_verifier: payload.code_verifier,
      };
    }

    if (response.status !== 403 && response.status !== 404) {
      throw new Error(`Device code polling failed: ${response.status}`);
    }

    await sleepImpl(params.intervalMs + OAUTH_POLLING_SAFETY_MARGIN_MS);
  }

  throw new Error("OAuth device code expired - run login again");
}

async function exchangeAuthorizationCodeForTokens(
  code: string,
  redirectUri: string,
  codeVerifier: string,
  fetchImpl: typeof fetch,
): Promise<TokenResponse> {
  const response = await fetchImpl(`${ISSUER}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
    }).toString(),
  });

  if (!response.ok) {
    throw new Error(`Token exchange failed: ${response.status}`);
  }

  return (await response.json()) as TokenResponse;
}

export async function loginOpenAICodexDeviceCode(params: {
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  openUrl: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<OAuthCredentials | null> {
  await params.prompter.note(
    [
      "Device code sign-in is intended for headless or remote environments.",
      "Treat the code as sensitive: never share it.",
    ].join("\n"),
    "OpenAI Codex Device Code",
  );

  const spin = params.prompter.progress("Requesting device code…");
  try {
    const fetchImpl = params.fetchImpl ?? fetch;
    const device = await requestDeviceCode(fetchImpl);
    const intervalMs = Math.max(Number.parseInt(device.interval, 10) || 5, 1) * 1000;

    spin.update("Device code ready");
    await params.prompter.note(
      [
        `Open ${DEVICE_CODE_VERIFICATION_URL} to approve access.`,
        `Enter code: ${device.user_code}`,
        "Never share this device code with anyone.",
      ].join("\n"),
      "OpenAI Codex Device Code",
    );

    try {
      await params.openUrl(DEVICE_CODE_VERIFICATION_URL);
    } catch {
      // Fall back to the manual code instructions above.
    }

    spin.update("Waiting for device code approval…");
    const token = await pollForDeviceToken({
      fetchImpl,
      deviceAuthId: device.device_auth_id,
      userCode: device.user_code,
      intervalMs,
      timeoutMs: OAUTH_DEVICE_CODE_TIMEOUT_MS,
      sleepImpl: params.sleepImpl,
    });

    const tokens = await exchangeAuthorizationCodeForTokens(
      token.authorization_code,
      `${ISSUER}/deviceauth/callback`,
      token.code_verifier,
      fetchImpl,
    );

    spin.stop("OpenAI OAuth complete");
    return {
      access: tokens.access_token,
      refresh: tokens.refresh_token,
      expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    };
  } catch (err) {
    spin.stop("OpenAI OAuth failed");
    params.runtime.error(String(err));
    await params.prompter.note("Trouble with OAuth? See https://docs.openclaw.ai/start/faq", "OAuth help");
    throw err;
  }
}
