import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { sqliteDatabase } from "../src/db/sqlite";
import { applyMigrations } from "../src/db/migrate";
import { createApp } from "../src/http/app";
import type { SqlDatabase } from "../src/db/types";

// ---------------------------------------------------------------------------
// Minimal CBOR encoder (just enough for WebAuthn attestation objects).

class CborWriter {
  bytes: number[] = [];
  head(major: number, n: number) {
    if (n < 24) this.bytes.push((major << 5) | n);
    else if (n < 256) this.bytes.push((major << 5) | 24, n);
    else if (n < 65536) this.bytes.push((major << 5) | 25, (n >> 8) & 0xff, n & 0xff);
    else this.bytes.push((major << 5) | 26, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
  }
  write(v: unknown) {
    if (typeof v === "number") {
      if (v >= 0) this.head(0, v);
      else this.head(1, -1 - v);
    } else if (typeof v === "string") {
      const b = new TextEncoder().encode(v);
      this.head(3, b.length);
      this.bytes.push(...b);
    } else if (v instanceof Uint8Array) {
      this.head(2, v.length);
      this.bytes.push(...v);
    } else if (Array.isArray(v)) {
      this.head(4, v.length);
      for (const e of v) this.write(e);
    } else if (v instanceof Map) {
      this.head(5, v.size);
      for (const [k, val] of v) {
        this.write(k);
        this.write(val);
      }
    } else if (v === null) {
      this.bytes.push(0xf6);
    } else {
      throw new Error(`CBOR: unsupported value ${String(v)}`);
    }
  }
}

function cborEncode(v: unknown): Uint8Array {
  const w = new CborWriter();
  w.write(v);
  return new Uint8Array(w.bytes);
}

// ---------------------------------------------------------------------------
// Software WebAuthn authenticator (real ES256 keys, real signatures —
// the ceremonies are verified by @simplewebauthn/server, not mocked).

export interface SoftwareAuthenticator {
  credentialId: Uint8Array;
  privateKey: KeyObject;
  publicKeyCose: Uint8Array;
  signCount: number;
}

export function newAuthenticator(): SoftwareAuthenticator {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const x = new Uint8Array(Buffer.from(jwk.x, "base64url"));
  const y = new Uint8Array(Buffer.from(jwk.y, "base64url"));
  const cose = cborEncode(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]]));
  return {
    credentialId: new Uint8Array(randomBytes(32)),
    privateKey,
    publicKeyCose: cose,
    signCount: 0,
  };
}

const RP_ID = "localhost";
const ORIGIN = "http://localhost:8787";

function b64url(data: Uint8Array | Buffer): string {
  return Buffer.from(data).toString("base64url");
}

function sha256(data: Uint8Array | string): Buffer {
  return createHash("sha256").update(data as never).digest();
}

function clientData(type: string, challenge: string): string {
  return JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false });
}

export function attestationResponse(authn: SoftwareAuthenticator, challenge: string) {
  const rpIdHash = sha256(RP_ID);
  const flags = 0x01 | 0x04 | 0x40; // UP | UV | AT
  const signCount = Buffer.alloc(4);
  const aaguid = Buffer.alloc(16);
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(authn.credentialId.length);
  const authData = Buffer.concat([
    rpIdHash, Buffer.from([flags]), signCount, aaguid, credIdLen,
    Buffer.from(authn.credentialId), Buffer.from(authn.publicKeyCose),
  ]);
  const attestationObject = cborEncode(
    new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]),
  );
  const cdj = clientData("webauthn.create", challenge);
  return {
    id: b64url(authn.credentialId),
    rawId: b64url(authn.credentialId),
    type: "public-key",
    authenticatorAttachment: "platform",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64url(new TextEncoder().encode(cdj)),
      attestationObject: b64url(attestationObject),
      transports: ["internal"],
    },
  };
}

export function assertionResponse(authn: SoftwareAuthenticator, challenge: string) {
  authn.signCount += 1;
  const rpIdHash = sha256(RP_ID);
  const flags = 0x01 | 0x04; // UP | UV
  const signCount = Buffer.alloc(4);
  signCount.writeUInt32BE(authn.signCount);
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), signCount]);
  const cdj = clientData("webauthn.get", challenge);
  const clientDataHash = sha256(new TextEncoder().encode(cdj));
  const signed = Buffer.concat([authData, clientDataHash]);
  // WebAuthn authenticators return ASN.1 DER-encoded ECDSA signatures
  // (Node's default dsaEncoding), which @simplewebauthn/server unwraps.
  const signature = createSign("SHA256").update(signed).sign(authn.privateKey);
  return {
    id: b64url(authn.credentialId),
    rawId: b64url(authn.credentialId),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64url(new TextEncoder().encode(cdj)),
      authenticatorData: b64url(authData),
      signature: b64url(signature),
      userHandle: null,
    },
  };
}

// ---------------------------------------------------------------------------
// Test harness: real Hono app + real SQLite (node:sqlite) + real migrations.

export interface TestEnv {
  db: SqlDatabase;
  app: ReturnType<typeof createApp>;
}

export async function setupEnv(): Promise<TestEnv> {
  const { db } = sqliteDatabase(":memory:");
  await applyMigrations(db);
  const app = createApp(db, {
    rpID: RP_ID,
    rpName: "Yunedia Business (test)",
    origin: ORIGIN,
    sessionCookieSecure: false,
  });
  return { db, app };
}

export interface CallResult {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
  headers: Headers;
  text: string;
}

export interface CallOpts {
  token?: string;
  cookie?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body?: any;
  headers?: Record<string, string>;
}

export async function call(env: TestEnv, method: string, path: string, opts: CallOpts = {}): Promise<CallResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  if (opts.token) headers["authorization"] = `Bearer ${opts.token}`;
  if (opts.cookie) headers["cookie"] = opts.cookie;
  const res = await env.app.request(path, { method, headers, body });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json, headers: res.headers, text };
}

export interface TestUser {
  email: string;
  userId: string;
  token: string;
  authn: SoftwareAuthenticator;
  cookie: string;
}

let userCounter = 0;

export async function registerUser(env: TestEnv, label?: string): Promise<TestUser> {
  userCounter += 1;
  const email = `${label ?? "user"}${userCounter}@example.test`;
  const authn = newAuthenticator();
  const optRes = await call(env, "POST", "/api/v1/auth/register/options", {
    body: { email, displayName: label ?? "User" },
  });
  if (optRes.status !== 200) throw new Error(`register options failed: ${optRes.status} ${optRes.text}`);
  const challenge = optRes.json.options.challenge as string;
  const response = attestationResponse(authn, challenge);
  const verRes = await call(env, "POST", "/api/v1/auth/register/verify", {
    body: { email, response },
  });
  if (verRes.status !== 200) throw new Error(`register verify failed: ${verRes.status} ${verRes.text}`);
  const setCookie = verRes.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  return {
    email,
    userId: verRes.json.user.id as string,
    token: verRes.json.token as string,
    authn,
    cookie,
  };
}

export async function loginUser(env: TestEnv, user: TestUser): Promise<string> {
  const optRes = await call(env, "POST", "/api/v1/auth/authenticate/options", {
    body: { email: user.email },
  });
  if (optRes.status !== 200) throw new Error(`auth options failed: ${optRes.status} ${optRes.text}`);
  const challenge = optRes.json.options.challenge as string;
  const response = assertionResponse(user.authn, challenge);
  const verRes = await call(env, "POST", "/api/v1/auth/authenticate/verify", {
    body: { email: user.email, response },
  });
  if (verRes.status !== 200) throw new Error(`auth verify failed: ${verRes.status} ${verRes.text}`);
  return verRes.json.token as string;
}

export async function createOrg(env: TestEnv, owner: TestUser, name: string): Promise<string> {
  const res = await call(env, "POST", "/api/v1/orgs", { token: owner.token, body: { name } });
  if (res.status !== 201) throw new Error(`create org failed: ${res.status} ${res.text}`);
  return res.json.organization.id as string;
}

export async function inviteAndJoin(
  env: TestEnv,
  orgId: string,
  inviter: TestUser,
  role: string,
  invitee: TestUser,
): Promise<string> {
  const inv = await call(env, "POST", `/api/v1/orgs/${orgId}/invitations`, {
    token: inviter.token,
    body: { role },
  });
  if (inv.status !== 201) throw new Error(`invite failed: ${inv.status} ${inv.text}`);
  const token = inv.json.token as string;
  const acc = await call(env, "POST", `/api/v1/invitations/${token}/accept`, { token: invitee.token });
  if (acc.status !== 201) throw new Error(`accept failed: ${acc.status} ${acc.text}`);
  return acc.json.membershipId as string;
}
