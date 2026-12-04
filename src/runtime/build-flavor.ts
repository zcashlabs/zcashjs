/**
 * This build serves Node and browsers: WebAssembly engines in workers, verified artifact
 * downloads and Cache Storage. The React Native bundle (scripts/build-react-native.js)
 * replaces this module with `false`, and the bundler drops what only those platforms run
 * (#381). Read it as a constant condition so that the bundler can see through it.
 */
export const webPlatforms: boolean = true;
