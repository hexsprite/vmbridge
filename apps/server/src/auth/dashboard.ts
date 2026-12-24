import type { SignedInBrowser } from "@vmbridge/contracts";
import type { Sql } from "../sql.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { passwordHashSecret, passwordLengthSecret, type Secrets } from "../settings.ts";
import type { Place } from "./access-log.ts";
import type { Passwords } from "./password.ts";
import { hashToken, newToken } from "./tokens.ts";

const sessionMs = 30 * 86_400_000;
const minLength = 8;
/** What a new password needs once anyone on the internet can reach the login page. */
export const publicMinLength = 12;
/** The cookie outlives its session, so the browser is still known when it logs in again. The longest browsers allow. */
const cookieSeconds = 400 * 86_400;
const cookieName = "vmbridge_session";
// Over HTTPS the prefix makes browsers refuse the cookie unless it is Secure and host-only, so no other site on the
// domain and no plain HTTP page can set or replace it. Sessions issued before it keep working under the plain name.
const secureCookieName = `__Host-${cookieName}`;
const maxFailures = 5;
/**
 * Failed attempts allowed from every address together, so guesses spread over many addresses (a botnet, or one IPv6
 * block) stay this slow too. Attempts from this machine itself and from known browsers do not count toward it and are
 * never refused by it, so an attack from outside can lock out new browsers for as long as it runs, plus a minute, but
 * never a known browser or someone at the machine VM Bridge runs on. Loopback keeps its own per-address limit, shared
 * by every loopback address and by anyone `tailscale serve` cannot name (tagged devices, Funnel).
 */
const maxGlobalFailures = 20;
const failureWindowMs = 60_000;
// How often a watched session is checked, which catches one that simply expired.
const watchEveryMs = 30_000;
/** How often a session in use writes when it was last used. */
const usedEveryMs = 5 * 60_000;

/** A browser that logged in with the current password before. `browser` is the random part of its signed cookie. */
interface KnownBrowser {
  browser: string;
}

/** Who an attempt is throttled as: a known browser, or for any other its address. */
type Sender = string | KnownBrowser;

/**
 * The dashboard has one secret key, chosen in onboarding or from the terminal. Logging in with it
 * issues a cookie session. Failed attempts are throttled per address, and across all of them, because the dashboard
 * listens on the LAN and tailnet and can be put on the internet with Cloudflare Tunnel. A browser that logged in before
 * has its own limit instead, so strangers cannot use up the owner's attempts, even behind a proxy that gives every
 * visitor one address.
 */
export class DashboardAuth {
  /**
   * Recent attempts per address or known browser that failed or are still being checked. Only attempts the limits let
   * through are added and expired ones are swept, so it never holds many more than `maxGlobalFailures` addresses.
   */
  private readonly failures = new Map<string, number[]>();
  /** The same for every address but loopback together, without known browsers, oldest first. */
  private readonly globalFailures: number[] = [];
  private readonly watchers = new Set<() => void>();
  /** Whether the internet can reach the dashboard. Set where that is known. */
  isPublic = () => false;
  /** Kept only in memory: a restart makes a new one. */
  private setupCode: string | null = null;

  constructor(
    private readonly db: Sql,
    private readonly secrets: Secrets,
    private readonly passwords: Passwords,
  ) {}

  hasKey(): boolean {
    return this.secrets.has(passwordHashSecret);
  }

  /** The fewest characters a new password can have. */
  get minLength(): number {
    return this.isPublic() ? publicMinLength : minLength;
  }

  /** The password in use is known to be shorter than one the internet can try should be. It keeps working. */
  get short(): boolean {
    return this.secrets.get(passwordLengthSecret) === "short";
  }

  private noteLength(key: string) {
    const length = key.length < publicMinLength ? "short" : "long";
    if (this.secrets.get(passwordLengthSecret) !== length) this.secrets.set(passwordLengthSecret, length);
  }

  private checkLength(key: string) {
    if (key.length >= this.minLength) return;
    throw new InvalidPassword(`The password needs at least ${this.minLength} characters${this.isPublic() ? ", because VM Bridge is on the internet" : ""}.`);
  }

  async setKey(key: string): Promise<void> {
    this.checkLength(key);
    this.secrets.set(passwordHashSecret, await this.passwords.hash(key));
    this.noteLength(key);
    // A new key ends every existing dashboard session.
    this.db.run("DELETE FROM admin_sessions");
    this.checkWatched();
  }

  /**
   * Sets a new key only when `current` is the key in use, and returns null when it is not. Throws when the sender is
   * throttled. The Set-Cookie value it returns has no session, but keeps the browser known, which a new key ends for
   * every other one.
   */
  async changeKey(current: string, next: string, sender: Sender, secure: boolean): Promise<string | null> {
    if (!(await this.verify(current, sender))) return null;
    await this.setKey(next);
    return cookie(this.signedToken(), secure);
  }

  /**
   * A one-time code for choosing the first password in the dashboard. Anyone on the LAN or tailnet can open a fresh
   * bridge, so only the terminal that started it gets the code. Null once a password exists.
   */
  createSetupCode(): string | null {
    this.setupCode = this.hasKey() ? null : newToken();
    return this.setupCode;
  }

  /**
   * Sets the first password when `code` is the setup code, and returns a Set-Cookie value for a new session. Returns
   * null when the code is wrong, used, or a password already exists. Throws when the address is throttled or the
   * password is too short; a short password leaves the code usable.
   */
  async claim(code: string, key: string, address: string, secure: boolean, place: Place = {}): Promise<string | null> {
    const succeeded = this.throttle(address);
    const expected = this.setupCode;
    if (!expected || this.hasKey() || !same(code, expected)) return null;
    // A right code with a short password is not a guess, so it is not counted.
    succeeded();
    this.checkLength(key);
    // Spent before hashing the password, so a second request racing this one cannot use it too.
    this.setupCode = null;
    await this.setKey(key);
    return this.session(secure, place);
  }

  /** Returns a Set-Cookie value, or null when the key is wrong. Throws when the sender is throttled. */
  async login(key: string, sender: Sender, secure: boolean, place: Place = {}): Promise<string | null> {
    if (!(await this.verify(key, sender))) return null;
    return this.session(secure, place);
  }

  /**
   * The browser behind a request when it logged in with the current password before, also once that session ended.
   * It is only trusted to have its own limit on attempts. Copies of a cookie share that limit.
   */
  knownBrowser(request: Request): KnownBrowser | null {
    if (!this.hasKey()) return null;
    for (const value of sessionTokens(request)) {
      const [token, signature] = value.split(".");
      if (token && signature && same(signature, this.sign(token))) return { browser: token };
    }
    return null;
  }

  /** Only for someone who just gave the current password: each one gets its own limit on attempts. */
  private signedToken(): string {
    const token = newToken();
    return `${token}.${this.sign(token)}`;
  }

  /** Signs with the password's salted hash, so a new password ends every signature without a list of browsers to keep. */
  private sign(token: string): string {
    return createHmac("sha256", this.secrets.get(passwordHashSecret)!).update(`vmbridge-browser-v1:${token}`).digest("base64url");
  }

  private session(secure: boolean, { device = null, address = null }: Place): string {
    const now = Date.now();
    const token = this.signedToken();
    this.db.run(
      "INSERT INTO admin_sessions (token_hash, id, browser, address, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      hashToken(token), crypto.randomUUID(), device, address, now, now, now + sessionMs,
    );
    this.db.run("DELETE FROM admin_sessions WHERE expires_at < ?", now);
    return cookie(token, secure);
  }

  authenticated(request: Request): boolean {
    const now = Date.now();
    return sessionTokens(request).some((token) => {
      const row = this.db.one<{ id: string; expires_at: number; last_used_at: number | null }>(
        "SELECT id, expires_at, last_used_at FROM admin_sessions WHERE token_hash = ?", hashToken(token),
      );
      if (!row || row.expires_at <= now) return false;
      if (now - (row.last_used_at ?? 0) >= usedEveryMs) this.db.run("UPDATE admin_sessions SET last_used_at = ? WHERE id = ?", now, row.id);
      return true;
    });
  }

  /** The browsers signed in now, the last used first. `request` is from the one asking. */
  browsers(request: Request): SignedInBrowser[] {
    const own = new Set(sessionTokens(request).map(hashToken));
    return this.db
      .all<Omit<SignedInBrowser, "current"> & { hash: string }>(
        "SELECT token_hash AS hash, id, browser AS name, address, created_at AS signedInAt, last_used_at AS lastUsedAt FROM admin_sessions WHERE expires_at > ? ORDER BY COALESCE(last_used_at, created_at) DESC",
        Date.now(),
      )
      .map(({ hash, ...browser }) => ({ ...browser, current: own.has(hash) }));
  }

  /** Signs one browser out. Returns false when it is not signed in. */
  end(id: string): boolean {
    const ended = this.db.run("DELETE FROM admin_sessions WHERE id = ?", id) > 0;
    this.checkWatched();
    return ended;
  }

  /** Ends the request's sessions. The browser keeps its cookie, which then only makes it a known one. */
  logout(request: Request): void {
    for (const token of sessionTokens(request)) this.db.run("DELETE FROM admin_sessions WHERE token_hash = ?", hashToken(token));
    this.checkWatched();
  }

  /**
   * Calls `ended` once the request's session is gone: logged out, ended by a new key, or expired.
   * Long-lived responses such as the event stream use it, since they only check the cookie when they open.
   * Returns a function that stops watching.
   */
  watch(request: Request, ended: () => void): () => void {
    const check = () => {
      if (this.authenticated(request)) return;
      stop();
      ended();
    };
    const timer = setInterval(check, watchEveryMs);
    const stop = () => {
      clearInterval(timer);
      this.watchers.delete(check);
    };
    this.watchers.add(check);
    return stop;
  }

  private checkWatched() {
    for (const check of this.watchers) check();
  }

  /**
   * Counts an attempt as failed before its key is checked, with nothing awaited in between, so attempts running at the
   * same time all see each other and the ones past a limit are refused before any hashing. Throws when the sender,
   * or every address together, failed too often lately. Returns a function to call once the attempt succeeds, which
   * clears the sender's failures and takes this attempt back from the shared count.
   */
  private throttle(sender: Sender): () => void {
    const now = Date.now();
    this.sweep(now);
    const known = typeof sender !== "string";
    // One bucket for every loopback address, which a local process can otherwise pick from 127.0.0.0/8 at will.
    const bucket = known ? `browser:${sender.browser}` : isLoopback(sender) ? "loopback" : sender;
    const shared = !known && bucket !== "loopback";
    const recent = this.failures.get(bucket) ?? [];
    if (recent.length >= maxFailures || (shared && this.globalFailures.length >= maxGlobalFailures)) throw new TooManyAttempts();
    recent.push(now);
    this.failures.set(bucket, recent);
    if (shared) this.globalFailures.push(now);
    return () => {
      this.failures.delete(bucket);
      const index = shared ? this.globalFailures.lastIndexOf(now) : -1;
      if (index >= 0) this.globalFailures.splice(index, 1);
    };
  }

  /** Forgets attempts older than the window. */
  private sweep(now: number) {
    for (const [bucket, times] of this.failures) {
      const recent = times.filter((at) => now - at < failureWindowMs);
      if (recent.length) this.failures.set(bucket, recent);
      else this.failures.delete(bucket);
    }
    const expired = this.globalFailures.findIndex((at) => now - at < failureWindowMs);
    this.globalFailures.splice(0, expired === -1 ? this.globalFailures.length : expired);
  }

  /** Checks a key against the one in use, throttling failed attempts. */
  async verify(key: string, sender: Sender): Promise<boolean> {
    const succeeded = this.throttle(sender);
    const hash = this.secrets.get(passwordHashSecret);
    const { ok, outdated } = hash ? await this.passwords.verify(key, hash) : { ok: false, outdated: false };
    if (!ok) return false;
    succeeded();
    this.noteLength(key);
    // Swaps a hash from an older version for the current kind, keeping every session. Checked again after hashing,
    // with no await before the write, so a password changed meanwhile is never put back.
    if (outdated) {
      const replacement = await this.passwords.hash(key);
      if (this.secrets.get(passwordHashSecret) === hash) this.secrets.set(passwordHashSecret, replacement);
    }
    return true;
  }
}

export class InvalidPassword extends Error {}

export const isLoopback = (address: string) => /^(?:127\.|::ffff:127\.)/.test(address) || address === "::1";

export class TooManyAttempts extends Error {
  constructor() {
    super("Too many attempts. Wait a minute and try again.");
  }
}

const same = (given: string, expected: string) => timingSafeEqual(Buffer.from(hashToken(given)), Buffer.from(hashToken(expected)));

function cookie(value: string, secure: boolean): string {
  return `${secure ? secureCookieName : cookieName}=${value}; Path=/; Max-Age=${cookieSeconds};${secure ? " Secure;" : ""} HttpOnly; SameSite=Strict`;
}

function sessionTokens(request: Request): string[] {
  return [readCookie(request, secureCookieName), readCookie(request, cookieName)].filter((token) => token !== null);
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=") || null;
  }
  return null;
}
