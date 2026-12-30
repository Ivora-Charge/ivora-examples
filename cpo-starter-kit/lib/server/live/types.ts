import "server-only";
import type { Staff } from "../team/types";

export const COMMAND_ACTIONS = ["start", "stop", "reset", "unlock"] as const;
export type CommandAction = (typeof COMMAND_ACTIONS)[number];

/**
 * pending: sent (or being sent) and not answered for sure; it blocks other commands on
 * the charger. accepted: the charger said yes (the view then watches the sessions and
 * status to see it happen). failed: a definite refusal by Ivora or the charger.
 * unknown: Ivora could not confirm it reached the charger; never resent.
 */
export type CommandPhase = "pending" | "accepted" | "failed" | "unknown";

/** A charger command a staff member sent from the Live view: the kit's own record. */
export interface LiveCommand {
  /** Our ID: the Idempotency-Key is cpo-command-<id>-<action>. */
  id: string;
  /** The confirmation form's random ID: one tap, one command. */
  requestId: string;
  stationId: number;
  action: CommandAction;
  /** Ivora's connector resource ID (start, unlock). */
  connectorId: number | null;
  /** The session to stop (stop). */
  transactionId: number | null;
  mode: "soft" | "hard" | null;
  phase: CommandPhase;
  operationId: string | null;
  /** The charger's own answer, for example Accepted, Rejected or Unlocked. */
  chargerStatus: string | null;
  error: string | null;
  /** Sessions the staff member confirmed this command may end. */
  confirmedSessions: number[];
  requestedBy: string | null;
  requestedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /**
   * The key of the site the charger was at when the command was sent (see
   * lib/server/hosts/site-keys.ts). Null when none was recorded: a host user sees only
   * commands recorded at one of their sites.
   */
  siteId?: string | null;
}

export interface NewCommand {
  requestId: string;
  stationId: number;
  action: CommandAction;
  connectorId: number | null;
  transactionId: number | null;
  mode: "soft" | "hard" | null;
  confirmedSessions: number[];
}

export type CommandChanges = Partial<
  Pick<LiveCommand, "phase" | "operationId" | "chargerStatus" | "error">
>;

/**
 * The operator's staff token: the ID token a remote start from the Live view uses.
 * tokenId is Ivora's token ID once it is registered in the operator's token list.
 */
export interface StaffToken {
  idToken: string;
  tokenId: number | null;
}

/**
 * A session the kit tracks (cpo_active_sessions): what Ivora's `GET /transactions/{id}`
 * reported when it was last read. `active` false is final (the session ended); ended
 * sessions are kept for a day so a station page can show them.
 */
export interface TrackedSession {
  transactionId: number;
  stationId: number;
  connectorId: number | null;
  connectorNumber: number | null;
  /** As Ivora shows it: masked to the last 4 characters behind ****. */
  idToken: string | null;
  startedAt: string | null;
  endedAt: string | null;
  energyWh: number | null;
  active: boolean;
  /** When the kit last read the session from Ivora (ISO 8601). */
  checkedAt: string;
  /** When its energy last grew, or it ended (ISO 8601). */
  changedAt: string;
  /**
   * The site key Ivora copied onto the session when it started
   * (`location_metadata.cpo_site_id`); null when it carries none or it is not known.
   * A host user sees only sessions with the key of one of their sites.
   */
  siteKey?: string | null;
}

/** One page of a station's ended sessions. */
export interface EndedQuery {
  /** Only sessions with a transaction ID below this. */
  before?: number;
  limit?: number;
  /**
   * A host user's site keys: only sessions that carry one of them, cut before the
   * limit. An empty list, none. Unset or null (operator staff): no site filter.
   */
  sites?: string[] | null;
  /**
   * A host user's start on this charger (ms): only sessions that started at or after
   * it, cut before the limit. Unset or null (operator staff): no start.
   */
  sinceMs?: number | null;
}

/** A station's tracker mark (cpo_active_marks). */
export interface TrackerMark {
  /** The highest transaction ID the scan is done with. */
  mark: number;
  /** When a scan last reached the end of the station's list; null: never. */
  scannedAt: string | null;
}

/**
 * A seed's binary search so far: something exists after `lo`; nothing existed after
 * `hi` when it was probed (null: not found yet). Saved after each probe, so a search
 * cut short by a budget carries on from there on the next scan instead of from 0.
 */
export interface SeedProgress {
  lo: number;
  hi: number | null;
}

/** One webhook delivery, as the kit stores it to deduplicate. */
export interface StoredEvent {
  id: string;
  type: string;
  stationId: number | null;
}

/**
 * Where commands and webhook event IDs are kept. The Supabase store claims a command
 * in a database function that checks the actor's role and the charger's pending
 * command in the same statement; the demo store keeps commands in the visitor's
 * cookie and sends nothing anywhere.
 */
export interface LiveStore {
  readonly mode: "live" | "demo";
  /** Newest first. */
  listCommands(
    operatorId: string,
    o?: {
      stationId?: number;
      limit?: number;
      /**
       * A host user's start per charger (ms): only commands requested at or after it,
       * cut before the limit. A charger without an entry has none; an empty map, none.
       */
      since?: Record<number, number> | null;
      /**
       * A host user's site keys: only commands recorded at one of them, cut before the
       * limit. An empty list, none. Unset or null (operator staff): no site filter.
       */
      sites?: string[] | null;
    },
  ): Promise<LiveCommand[]>;
  getCommand(operatorId: string, id: string): Promise<LiveCommand | null>;
  /**
   * Claims a command atomically: technicians and above, or a host user allowed it on
   * the charger's site (else LiveError "not_allowed"), one pending command per charger
   * (LiveError "busy"). The same
   * requestId again returns the command it made, with created false.
   */
  claim(
    actor: Staff,
    c: NewCommand,
    /**
     * The charger's site, as the server read it from Ivora. A host user's claim needs
     * it: the store checks it is one of their host's sites, and that the host's switch
     * for the action is on, in the same statement as the claim. The store also
     * records that site's key on a new command (LiveCommand.siteId).
     */
    at?: { siteId: number | null },
  ): Promise<{ command: LiveCommand; created: boolean }>;
  /** Records what Ivora reported; a final command never changes again. */
  record(
    operatorId: string,
    id: string,
    changes: CommandChanges,
  ): Promise<boolean>;
  /** The pending command waiting on this operation, if any (webhooks). */
  findByOperation(
    operationId: string,
  ): Promise<{ operatorId: string; command: LiveCommand } | null>;
  getStaffToken(operatorId: string): Promise<StaffToken | null>;
  /**
   * Stores the operator's staff token and returns the one stored. Without replace, a
   * token already there wins (two first uses at once keep one token).
   */
  putStaffToken(
    operatorId: string,
    t: StaffToken,
    o?: { replace?: boolean },
  ): Promise<StaffToken>;
  /** The operator's free charging token (driver checkout on free tariffs). */
  getFreeToken(operatorId: string): Promise<StaffToken | null>;
  /** Like putStaffToken, for the free charging token. */
  putFreeToken(
    operatorId: string,
    t: StaffToken,
    o?: { replace?: boolean },
  ): Promise<StaffToken>;
  /**
   * The highest transaction ID at this station that every session finder is done with
   * (lib/server/live/transactions.ts); null before the first scan.
   */
  getTransactionMark(stationId: number): Promise<number | null>;
  /** Moves the mark up to transactionId; never down (two scans at once keep the higher). */
  advanceTransactionMark(
    stationId: number,
    transactionId: number,
  ): Promise<void>;
  /**
   * Every running tracked session (see TrackedSession), of one station or of all,
   * newest transaction first. Not capped: the store pages through them all.
   */
  listActiveSessions(o?: { stationId?: number }): Promise<TrackedSession[]>;
  /**
   * One page of a station's ended sessions (kept for a day), newest first: those with
   * a transaction ID below `before`, if set.
   */
  listEndedSessions(
    stationId: number,
    o?: EndedQuery,
  ): Promise<TrackedSession[]>;
  /** One tracked session, running or ended. */
  getTrackedSession(transactionId: number): Promise<TrackedSession | null>;
  /**
   * Records a session read from Ivora. Idempotent; a session that ended stays ended
   * (a late report of it as running is ignored). checkedAt and changedAt are stamped
   * by the store.
   */
  trackSession(
    s: Omit<TrackedSession, "checkedAt" | "changedAt">,
  ): Promise<void>;
  /** Drops a session Ivora no longer knows (its read answered 404). */
  forgetSession(transactionId: number): Promise<void>;
  /**
   * Drops the sessions and marks of stations not in `keep`, the operator's complete
   * station list.
   */
  forgetRemovedStations(keep: number[]): Promise<void>;
  /** The session tracker's own high-water mark for a station (not the checkout one). */
  getTrackerMark(stationId: number): Promise<number | null>;
  /** Every station's tracker mark. */
  listTrackerMarks(): Promise<Map<number, TrackerMark>>;
  /**
   * Moves the tracker mark up to transactionId; never down. `scanned` also records
   * that a scan reached the end of the station's list now.
   */
  advanceTrackerMark(
    stationId: number,
    transactionId: number,
    o?: { scanned?: boolean },
  ): Promise<void>;
  /** A station's unfinished mark seeding (see SeedProgress); null: none. */
  getTrackerSeed(stationId: number): Promise<SeedProgress | null>;
  /** Saves a seed's search progress; a concurrent search's narrower bounds are kept. */
  saveTrackerSeed(stationId: number, p: SeedProgress): Promise<void>;
  /** True for a new event, false for a redelivery. */
  recordEvent(e: StoredEvent): Promise<boolean>;
  markProcessed(eventId: string): Promise<void>;
  /** Changes when a webhook arrives or a command changes: the browser's refresh cue. */
  version(operatorId: string): Promise<string>;
}

export type LiveErrorCode =
  "invalid" | "not_allowed" | "not_found" | "not_ready" | "busy" | "confirm";

/** An error staff can act on. The message is safe to show. */
export class LiveError extends Error {
  constructor(
    public code: LiveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LiveError";
  }
}

export const notAllowed = () =>
  new LiveError(
    "not_allowed",
    "Your role can't send charger commands (technicians, managers and owners can). If your role just changed, reload the page.",
  );

export const commandBusy = () =>
  new LiveError(
    "busy",
    "Another command is still waiting for an answer from this charger. Check it first; a second command is not sent.",
  );
