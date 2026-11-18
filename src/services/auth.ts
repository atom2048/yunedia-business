import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
  WebAuthnCredential,
} from "@simplewebauthn/types";
import type { SqlDatabase } from "../db/types";
import * as store from "../dal/store";
import { ApiError, err } from "../domain/errors";
import { base64UrlDecode, base64UrlEncode } from "../util";

/**
 * Passkey (WebAuthn) authentication (AUTHENTICATION.md §2).
 *
 * Implemented with @simplewebauthn/server: real registration and
 * authentication ceremonies, real signature verification. Challenges
 * are stored server-side and consumed exactly once. No password
 * fallback exists, and no dummy authentication is provided.
 *
 * Bootstrap note (honest limitation): initial account creation is
 * possession-based — anyone can create an account by registering a
 * passkey for an email address, because email delivery is
 * unavailable on the free tier (AUTHENTICATION.md §3). Accounts by
 * themselves grant nothing: all data access requires organization
 * membership. If an email already has a credential, re-registration
 * is refused (409) rather than silently taking the account over.
 */

export interface AuthConfig {
  rpID: string;
  rpName: string;
  origin: string;
}

function toCredential(row: store.CredentialRow): WebAuthnCredential {
  return {
    id: row.credential_id,
    publicKey: base64UrlDecode(row.public_key),
    counter: row.counter,
    transports: row.transports ? (JSON.parse(row.transports) as WebAuthnCredential["transports"]) : undefined,
  };
}

export async function registrationOptions(
  db: SqlDatabase,
  cfg: AuthConfig,
  email: string,
  displayName: string,
): Promise<{ options: Awaited<ReturnType<typeof generateRegistrationOptions>>; userId: string }> {
  let user = await store.getUserByEmail(db, email);
  if (user) {
    const creds = await store.listCredentials(db, user.id);
    if (creds.length > 0) {
      throw err.conflict(
        "email_in_use",
        "An account with this email already exists. Sign in with its passkey instead.",
      );
    }
  } else {
    user = await store.createUser(db, email, displayName);
  }
  const existing = await store.listCredentials(db, user.id);
  const options = await generateRegistrationOptions({
    rpName: cfg.rpName,
    rpID: cfg.rpID,
    userID: new TextEncoder().encode(user.id),
    userName: email,
    userDisplayName: displayName,
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({ id: c.credential_id })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
  });
  await store.saveChallenge(db, user.id, options.challenge, "registration");
  return { options, userId: user.id };
}

export async function verifyRegistration(
  db: SqlDatabase,
  cfg: AuthConfig,
  email: string,
  response: RegistrationResponseJSON,
): Promise<{ user: store.UserRow; token: string; expiresAt: string }> {
  const user = await store.getUserByEmail(db, email);
  if (!user) throw new ApiError(401, "authentication_failed", "Registration could not be verified.");
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: (challenge) => store.consumeChallenge(db, challenge, "registration"),
      expectedOrigin: cfg.origin,
      expectedRPID: cfg.rpID,
    });
  } catch {
    throw new ApiError(401, "authentication_failed", "Registration could not be verified.");
  }
  if (!verification.verified || !verification.registrationInfo) {
    throw new ApiError(401, "authentication_failed", "Registration could not be verified.");
  }
  const { credential } = verification.registrationInfo;
  await store.addCredential(
    db,
    user.id,
    credential.id,
    base64UrlEncode(credential.publicKey),
    credential.counter,
    credential.transports,
  );
  const session = await store.createSession(db, user.id);
  return { user, token: session.token, expiresAt: session.expiresAt };
}

export async function authenticationOptions(
  db: SqlDatabase,
  cfg: AuthConfig,
  email?: string,
): Promise<Awaited<ReturnType<typeof generateAuthenticationOptions>>> {
  let userId: string | null = null;
  let allowCredentials: { id: string }[] | undefined;
  if (email) {
    const user = await store.getUserByEmail(db, email);
    if (user) {
      userId = user.id;
      const creds = await store.listCredentials(db, user.id);
      allowCredentials = creds.map((c) => ({ id: c.credential_id }));
    }
  }
  const options = await generateAuthenticationOptions({
    rpID: cfg.rpID,
    userVerification: "preferred",
    ...(allowCredentials ? { allowCredentials } : {}),
  });
  await store.saveChallenge(db, userId, options.challenge, "authentication");
  return options;
}

export async function verifyAuthentication(
  db: SqlDatabase,
  cfg: AuthConfig,
  email: string,
  response: AuthenticationResponseJSON,
): Promise<{ user: store.UserRow; token: string; expiresAt: string }> {
  const fail = () => new ApiError(401, "authentication_failed", "Authentication failed.");
  const user = await store.getUserByEmail(db, email);
  if (!user || user.status !== "active") throw fail();
  const credRow = await store.getCredential(db, user.id, response.id);
  if (!credRow) throw fail();
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: (challenge) => store.consumeChallenge(db, challenge, "authentication"),
      expectedOrigin: cfg.origin,
      expectedRPID: cfg.rpID,
      credential: toCredential(credRow),
    });
  } catch {
    throw fail();
  }
  if (!verification.verified) throw fail();
  await store.updateCredentialCounter(db, credRow.id, verification.authenticationInfo.newCounter);
  const session = await store.createSession(db, user.id);
  return { user, token: session.token, expiresAt: session.expiresAt };
}
