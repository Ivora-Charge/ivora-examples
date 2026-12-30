/**
 * Status polls are answered out of order, and a poll sent before a user action can be
 * answered after the action's own reply. Applied as it lands, it would put the old state
 * back for a moment (a stopped charge shows "Charging" again). A guard drops an answer
 * when a write (stop, confirm, card step) overlapped the poll, or a newer poll has
 * already been applied. The server stays the judge: this only keeps a stale picture off
 * the screen.
 */
export type PollGuard = {
  /** Runs a write; polls sent before it ends, and still open, are dropped. */
  write<T>(call: () => Promise<T>): Promise<T>;
  /** Marks a poll as sent; call `accept` when its answer is about to be shown. */
  begin(): PollTicket;
};

export type PollTicket = {
  /** True when this answer must not be shown. */
  stale(): boolean;
  /** False for a stale answer; otherwise true, and newer-than-this polls win from now on. */
  accept(): boolean;
};

export function pollGuard(): PollGuard {
  // Bumped when a write starts and again when it ends.
  let writes = 0;
  let sent = 0;
  let applied = 0;
  return {
    async write(call) {
      writes++;
      try {
        return await call();
      } finally {
        writes++;
      }
    },
    begin() {
      const writesAtStart = writes;
      const mine = ++sent;
      const stale = () => writes !== writesAtStart || mine < applied;
      return {
        stale,
        accept() {
          if (stale()) return false;
          applied = mine;
          return true;
        },
      };
    },
  };
}
