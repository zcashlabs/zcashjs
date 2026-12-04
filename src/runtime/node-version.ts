// The Node releases the SDK runs on: the first on each line with the fix for the Brotli
// decoder flaw CVE-2026-111497 (reachable through fetch() and node:zlib). package.json
// `engines` names only what the code needs, so that React Native apps, which install
// the SDK under any build-time Node but run it on Hermes, are not refused; the floor
// applies where the SDK runs on Node.
const FLOOR: Readonly<Record<number, readonly [number, number]>> = { 22: [23, 4], 24: [22, 1], 26: [12, 1] };
export const NODE_FLOOR = '22.23.4+, 24.22.1+ or 26.12.1+';

/** Whether a Node version (`process.versions.node`) has the fix. */
export function nodeHasSecurityFloor(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  if (major > 26) return true;
  const floor = FLOOR[major];
  return !!floor && (minor > floor[0] || (minor === floor[0] && patch >= floor[1]));
}

let warned = false;
/**
 * Warns once, on Node only (not Bun, Deno or Electron, which report their own Node
 * compatibility versions), when the running Node lacks the fix.
 */
export function checkNodeSecurityFloor(): void {
  const host = globalThis as {
    navigator?: { product?: string };
    process?: {
      versions?: Record<string, string | undefined>;
      emitWarning?(message: string, options: object): void;
    };
  };
  // A React Native `process` shim may set versions.node: that is not Node (#342).
  if (host.navigator?.product === 'ReactNative') return;
  const process = host.process;
  const versions = process?.versions;
  if (warned || !versions?.node || versions.bun || versions.deno || versions.electron) return;
  if (nodeHasSecurityFloor(versions.node)) return;
  warned = true;
  process?.emitWarning?.(`@zcashlabs/zcash.js needs Node ${NODE_FLOOR} (the fix for CVE-2026-111497, reachable `
    + `through fetch() and node:zlib); this is Node ${versions.node}. Upgrade Node.`,
  { code: 'ZCASHJS_NODE_SECURITY' });
}
