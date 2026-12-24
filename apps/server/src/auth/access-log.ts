import type { AccessAction, AccessEvent } from "@vmbridge/contracts";
import type { Sql } from "../sql.ts";

const keepMs = 90 * 86_400_000;
/** A failed sign-in this soon after another from the same place adds to its count. */
const foldMs = 60 * 60_000;
/** Strangers can fail to sign in from any number of addresses, so only this many of their entries are kept. */
const maxFailed = 1_000;
const shown = 500;

/** Where something was done from. */
export interface Place {
  device?: string | null;
  address?: string | null;
}

/**
 * Adds to the lasting record of sign-ins, devices and secrets. `subject` names what it was about, such as a device or
 * an environment variable. Never pass a secret, or anything a stranger typed: it is stored as it is and shown.
 */
export function recordAccess(db: Sql, action: AccessAction, { device = null, address = null }: Place, subject: string | null = null) {
  const now = Date.now();
  prune(db, now);
  if (action === "sign-in-failed") {
    const folded = db.run(
      "UPDATE access_log SET count = count + 1, at = ?1 WHERE id = (SELECT id FROM access_log WHERE action = ?2 AND address IS ?3 AND device IS ?4 AND at > ?5 ORDER BY at DESC LIMIT 1)",
      now, action, address, device, now - foldMs,
    );
    if (folded) return;
  }
  db.run("INSERT INTO access_log (at, action, subject, device, address) VALUES (?, ?, ?, ?, ?)", now, action, subject, device, address);
  if (action === "sign-in-failed") {
    db.run("DELETE FROM access_log WHERE action = ?1 AND id NOT IN (SELECT id FROM access_log WHERE action = ?1 ORDER BY at DESC, id DESC LIMIT ?2)", action, maxFailed);
  }
}

export function accessEvents(db: Sql): AccessEvent[] {
  prune(db, Date.now());
  return db.all<AccessEvent>("SELECT id, at, action, subject, device, address, count FROM access_log ORDER BY at DESC, id DESC LIMIT ?", shown);
}

const prune = (db: Sql, now: number) => db.run("DELETE FROM access_log WHERE at < ?", now - keepMs);

const browsers = [["Edg", "Edge"], ["OPR/", "Opera"], ["Firefox/", "Firefox"], ["FxiOS/", "Firefox"], ["CriOS/", "Chrome"], ["Chrome/", "Chrome"], ["Safari/", "Safari"]] as const;
const systems = [["iPhone", "iPhone"], ["iPad", "iPad"], ["Android", "Android"], ["CrOS", "ChromeOS"], ["Mac OS X", "Mac"], ["Windows", "Windows"], ["Linux", "Linux"]] as const;

/** The browser and system a request says it is from, such as "Chrome on Mac". Only names from here, as anyone can send any text. */
export function browserName(request: Request): string | null {
  const agent = request.headers.get("user-agent") ?? "";
  const [browser, system] = [browsers, systems].map((names) => names.find(([mark]) => agent.includes(mark))?.[1]);
  return browser && system ? `${browser} on ${system}` : (browser ?? system ?? null);
}
