/**
 * A store as one caller sees it, with places where that caller can be made to wait, so
 * a test can run two callers against the same rows in an order it chooses: both read
 * before either writes, or one stops between its two writes while the other runs a
 * whole pass. Every caller gets its own `gated(store)` around the one shared store.
 *
 * `stopBefore` and `stopAfter` stop the caller once, at its first call that `match`
 * picks (before the call reaches the store, or after the store has answered). Await
 * `reached` to know the caller is there, and `release()` to let it go on.
 */
export type Stop = { reached: Promise<void>; release: () => void };

type Match = (method: string, args: unknown[]) => boolean;

export function gated<T extends object>(store: T) {
  const stops: {
    when: "before" | "after";
    match: Match;
    reach: () => void;
    wait: Promise<void>;
  }[] = [];
  const at = async (
    when: "before" | "after",
    method: string,
    args: unknown[],
  ) => {
    const i = stops.findIndex((s) => s.when === when && s.match(method, args));
    if (i < 0) return;
    const [stop] = stops.splice(i, 1);
    stop.reach();
    await stop.wait;
  };
  const add = (when: "before" | "after", match: Match): Stop => {
    let reach = () => {};
    let release = () => {};
    const reached = new Promise<void>((r) => (reach = r));
    const wait = new Promise<void>((r) => (release = r));
    stops.push({ when, match, reach, wait });
    return { reached, release };
  };
  const proxy = new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function" || typeof key !== "string") return value;
      return async (...args: unknown[]) => {
        await at("before", key, args);
        const out = await value.apply(target, args);
        await at("after", key, args);
        return out;
      };
    },
  });
  return {
    store: proxy as T,
    stopBefore: (match: Match) => add("before", match),
    stopAfter: (match: Match) => add("after", match),
  };
}

/** A stop at a `transition` whose patch `pick` chooses. */
export const transitionOf =
  <P>(pick: (patch: P) => boolean): Match =>
  (method, args) =>
    method === "transition" && pick(args[2] as P);
