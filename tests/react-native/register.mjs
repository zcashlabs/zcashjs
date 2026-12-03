// The simulated React Native runs: the native package's JSI transport, from its test
// stand-in (companion-stub.mjs). On React Native the SDK require()s the app's native
// package, an optional dependency to Metro; ES modules on Node have no require(), so
// the stand-in installs the transport before the SDK loads.
await import('./companion-stub.mjs');
