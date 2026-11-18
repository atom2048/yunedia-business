import { describe, expect, it } from "vitest";
import {
  assertionResponse,
  attestationResponse,
  call,
  loginUser,
  newAuthenticator,
  registerUser,
  setupEnv,
} from "./helpers";

describe("Passkey authentication (real WebAuthn verification)", () => {
  it("registers with a software authenticator and logs in again", async () => {
    const env = await setupEnv();
    const user = await registerUser(env, "alice");
    expect(user.userId).toBeTruthy();
    expect(user.token).toBeTruthy();

    const me = await call(env, "GET", "/api/v1/me", { token: user.token });
    expect(me.status).toBe(200);
    expect(me.json.user.email).toBe(user.email);

    // A fresh login ceremony with the same authenticator succeeds.
    const token2 = await loginUser(env, user);
    const me2 = await call(env, "GET", "/api/v1/me", { token: token2 });
    expect(me2.status).toBe(200);
    expect(me2.json.user.id).toBe(user.userId);
  });

  it("rejects a tampered assertion signature", async () => {
    const env = await setupEnv();
    const user = await registerUser(env, "bob");
    const opt = await call(env, "POST", "/api/v1/auth/authenticate/options", {
      body: { email: user.email },
    });
    const response = assertionResponse(user.authn, opt.json.options.challenge);
    // Flip bytes in the signature.
    const sig = Buffer.from(response.response.signature, "base64url");
    sig[10] = (sig[10] ?? 0) ^ 0xff;
    response.response.signature = sig.toString("base64url");
    const ver = await call(env, "POST", "/api/v1/auth/authenticate/verify", {
      body: { email: user.email, response },
    });
    expect(ver.status).toBe(401);
    expect(ver.json.error.code).toBe("authentication_failed");
  });

  it("rejects challenge replay (challenges are single-use)", async () => {
    const env = await setupEnv();
    const user = await registerUser(env, "carol");
    const opt = await call(env, "POST", "/api/v1/auth/authenticate/options", {
      body: { email: user.email },
    });
    const response = assertionResponse(user.authn, opt.json.options.challenge);
    const first = await call(env, "POST", "/api/v1/auth/authenticate/verify", {
      body: { email: user.email, response },
    });
    expect(first.status).toBe(200);
    const replay = await call(env, "POST", "/api/v1/auth/authenticate/verify", {
      body: { email: user.email, response },
    });
    expect(replay.status).toBe(401);
  });

  it("rejects an assertion from a different authenticator", async () => {
    const env = await setupEnv();
    const user = await registerUser(env, "dave");
    const stranger = newAuthenticator();
    // Reuse the victim's credential id but sign with a different key.
    stranger.credentialId = user.authn.credentialId;
    const opt = await call(env, "POST", "/api/v1/auth/authenticate/options", {
      body: { email: user.email },
    });
    const response = assertionResponse(stranger, opt.json.options.challenge);
    const ver = await call(env, "POST", "/api/v1/auth/authenticate/verify", {
      body: { email: user.email, response },
    });
    expect(ver.status).toBe(401);
  });

  it("rejects a cloned-authenticator counter regression", async () => {
    const env = await setupEnv();
    const user = await registerUser(env, "erin");
    await loginUser(env, user); // signCount -> 1
    await loginUser(env, user); // signCount -> 2
    // Rewind the counter, as a cloned authenticator would present.
    user.authn.signCount = 0;
    const opt = await call(env, "POST", "/api/v1/auth/authenticate/options", {
      body: { email: user.email },
    });
    const response = assertionResponse(user.authn, opt.json.options.challenge); // signCount -> 1 < stored 2
    const ver = await call(env, "POST", "/api/v1/auth/authenticate/verify", {
      body: { email: user.email, response },
    });
    expect(ver.status).toBe(401);
  });

  it("refuses a second passkey registration for an email that already has a credential", async () => {
    const env = await setupEnv();
    const user = await registerUser(env, "frank");
    // Refused up front, at options time, so the existing account
    // cannot be taken over by registering a new passkey for its email.
    const opt = await call(env, "POST", "/api/v1/auth/register/options", {
      body: { email: user.email, displayName: "Frank II" },
    });
    expect(opt.status).toBe(409);
    expect(opt.json.error.code).toBe("email_in_use");
  });

  it("rejects unauthenticated access and revoked sessions", async () => {
    const env = await setupEnv();
    const anon = await call(env, "GET", "/api/v1/me");
    expect(anon.status).toBe(401);

    const user = await registerUser(env, "grace");
    const out = await call(env, "POST", "/api/v1/auth/logout", { token: user.token });
    expect(out.status).toBe(200);
    const after = await call(env, "GET", "/api/v1/me", { token: user.token });
    expect(after.status).toBe(401);
  });

  it("enforces the CSRF header for cookie-authenticated mutations", async () => {
    const env = await setupEnv();
    const user = await registerUser(env, "heidi");
    const noHeader = await call(env, "POST", "/api/v1/orgs", {
      cookie: user.cookie,
      body: { name: "Cookie Org" },
    });
    expect(noHeader.status).toBe(403);
    expect(noHeader.json.error.code).toBe("csrf_check_failed");

    const withHeader = await call(env, "POST", "/api/v1/orgs", {
      cookie: user.cookie,
      headers: { "x-yb-request": "1" },
      body: { name: "Cookie Org" },
    });
    expect(withHeader.status).toBe(201);
  });
});
