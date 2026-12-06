export const DEFAULT_HUB_PORT = 17321;

export function readConfiguredHubPort() {
  const configured = process.env.LIVE_PUSH_PORT?.trim();
  if (!configured) return undefined;
  const port = /^\d+$/.test(configured) ? Number(configured) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Hub client port must be an integer from 1 through 65535");
  }
  return port;
}
