// The compiler options React Native and Expo apps typecheck with, for checking the SDK's
// types and React Native examples the way an app sees them (#331).
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = fileURLToPath(new URL('./', import.meta.url));
/** Stand-ins for React Native's globals and for `expo/fetch`, to add to a program's files. */
export const reactNativeGlobals = `${here}react-native-globals.d.ts`;
export const expoFetch = `${here}expo-fetch.d.ts`;

// `@react-native/typescript-config` 0.79.2 (tsconfig.json): no DOM lib. Its
// `types: ["react-native", "jest"]` is replaced by the react-native-globals stand-in.
const reactNative = {
  target: 'esnext', module: 'esnext', types: [],
  lib: ['es2019', 'es2020.bigint', 'es2020.date', 'es2020.number', 'es2020.promise', 'es2020.string',
    'es2020.symbol.wellknown', 'es2021.promise', 'es2021.string', 'es2021.weakref', 'es2022.array',
    'es2022.object', 'es2022.string'],
  allowJs: true, jsx: 'react-native', noEmit: true, isolatedModules: true, strict: true,
  moduleResolution: 'bundler', customConditions: ['react-native'], allowImportingTsExtensions: true,
  allowArbitraryExtensions: true, resolveJsonModule: true, resolvePackageJsonImports: false,
  allowSyntheticDefaultImports: true, esModuleInterop: true, skipLibCheck: true,
  forceConsistentCasingInFileNames: false,
};
// `expo/tsconfig.base` (Expo 53), with the `strict` an app's tsconfig usually adds.
const expo = {
  allowJs: true, esModuleInterop: true, jsx: 'react-native', lib: ['DOM', 'ESNext'], module: 'preserve',
  moduleDetection: 'force', moduleResolution: 'bundler', customConditions: ['react-native'], noEmit: true,
  resolveJsonModule: true, skipLibCheck: true, target: 'ESNext', strict: true,
};

function options(json) {
  const { options: converted, errors } = ts.convertCompilerOptionsFromJson(json, here);
  if (errors.length) throw Error(ts.flattenDiagnosticMessageText(errors[0].messageText, '\n'));
  return converted;
}
/** Compiler options by name; `files` are the stand-ins a program under it also needs. */
export const platformConfigs = {
  'react-native': { options: options(reactNative), files: [reactNativeGlobals, expoFetch] },
  expo: { options: options(expo), files: [expoFetch] },
};
