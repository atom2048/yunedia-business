import { d1Database } from "./db/d1";
import { createApp } from "./http/app";

/**
 * Worker entry point. The app is constructed per request from the
 * request's own origin so WebAuthn RP/origin checks stay correct;
 * construction is cheap (no I/O) at this scale.
 *
 * NOT DEPLOYED: no production D1 database or domain exists yet.
 * See docs/business/BLOCKED.md.
 */
export interface Env {
  DB: D1Database;
  RP_ID?: string;
  RP_NAME?: string;
  ORIGIN?: string;
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    const origin = env.ORIGIN ?? new URL(req.url).origin;
    const app = createApp(d1Database(env.DB), {
      rpID: env.RP_ID ?? "localhost",
      rpName: env.RP_NAME ?? "Yunedia Business",
      origin,
      sessionCookieSecure: origin.startsWith("https://"),
    });
    return Promise.resolve(app.fetch(req));
  },
};
