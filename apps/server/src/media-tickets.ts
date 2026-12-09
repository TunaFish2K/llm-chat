import { randomBytes } from "node:crypto";

export interface MediaTicketRecord {
  ticket: string;
  sessionId: string;
  sourceKey: string;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_TICKETS = 512;

/**
 * Ephemeral single-file read tickets for <video>/<audio> streaming over
 * cross-site Bearer channels where browsers cannot attach Authorization headers
 * to native media Range requests.
 */
export class MediaTicketStore {
  private readonly tickets = new Map<string, MediaTicketRecord>();

  issue(sessionId: string, sourceKey: string, now = Date.now(), ttlMs = DEFAULT_TTL_MS): MediaTicketRecord {
    this.prune(now);
    while (this.tickets.size >= MAX_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (!oldest) break;
      this.tickets.delete(oldest);
    }
    const ticket = randomBytes(32).toString("base64url");
    const record: MediaTicketRecord = {
      ticket,
      sessionId,
      sourceKey,
      expiresAt: now + ttlMs
    };
    this.tickets.set(ticket, record);
    return record;
  }

  verify(ticket: string | undefined, expectedSourceKey: string, now = Date.now()): MediaTicketRecord | null {
    if (!ticket) return null;
    const record = this.tickets.get(ticket);
    if (!record) return null;
    if (record.expiresAt <= now) {
      this.tickets.delete(ticket);
      return null;
    }
    if (record.sourceKey !== expectedSourceKey) return null;
    return record;
  }

  hasValidTicket(ticket: string | undefined, now = Date.now()): boolean {
    if (!ticket) return false;
    const record = this.tickets.get(ticket);
    if (!record) return false;
    if (record.expiresAt <= now) {
      this.tickets.delete(ticket);
      return false;
    }
    return true;
  }

  revokeSession(sessionId: string): void {
    for (const [key, value] of this.tickets) {
      if (value.sessionId === sessionId) this.tickets.delete(key);
    }
  }

  clear(): void {
    this.tickets.clear();
  }

  private prune(now: number): void {
    for (const [key, value] of this.tickets) {
      if (value.expiresAt <= now) this.tickets.delete(key);
    }
  }
}
