// Background retry for a provider preflight that failed at startup.
//
// A preflight can fail only because the machine has just logged in or woken:
// the Claude model catalog times out before the network is up. Nothing
// retried it until the plugin happened to reconnect, and that reconnect then
// sat waiting on the retry, which looked like the bridge being unreachable.
// Retry for about ten minutes by default. Not indefinitely: a CLI that is
// simply not installed would otherwise be probed across the whole PATH forever.
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([
  15_000, 30_000, 60_000, 120_000, 120_000, 120_000, 120_000, 120_000,
]);

export function retryPreflight({
  name,
  ensure,
  isReady,
  onReady = () => {},
  onGiveUp = () => {},
  delays = DEFAULT_RETRY_DELAYS_MS,
  schedule = setTimeout,
}) {
  let attempt = 0;
  const tick = async () => {
    if (isReady()) return;
    try {
      await ensure();
      onReady({ name, attempt: attempt + 1 });
    } catch (error) {
      attempt += 1;
      if (attempt >= delays.length) {
        onGiveUp({ name, attempts: attempt, error });
        return;
      }
      schedule(tick, delays[attempt]);
    }
  };
  schedule(tick, delays[0]);
}
