// Module-local stand-ins for intrinsics Hermes lacks. scripts/build-react-native.js injects
// these in place of the global names throughout the React Native bundle, so the SDK uses
// them without installing globals an app would see (#343).
import { cloneMessage } from './local-channel.js';

const engine = globalThis as { structuredClone?: (value: unknown) => unknown };
const nativeClone = typeof engine.structuredClone === 'function' ? engine.structuredClone : undefined;

/**
 * The key of async iteration: `Symbol.asyncIterator` where the engine has it (Hermes V1),
 * otherwise (legacy Hermes) the `'@@asyncIterator'` key that Babel's lowered `for await`
 * and async generators fall back to, so an app's `for await` still finds the SDK's streams
 * and the SDK still finds an app's async generators.
 */
export const asyncIterator: typeof Symbol.asyncIterator = (
  Object.getOwnPropertyDescriptor(Symbol, 'asyncIterator')?.value ?? '@@asyncIterator'
) as typeof Symbol.asyncIterator;

/** The engine's structuredClone, or a clone of the plain data the SDK copies (React Native 0.88 has none). */
export function structuredClone<T>(value: T): T {
  return (nativeClone ? nativeClone(value) : cloneMessage(value)) as T;
}
