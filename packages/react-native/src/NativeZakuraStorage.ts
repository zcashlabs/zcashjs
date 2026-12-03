// TurboModule spec (codegen input) for the platform storage helper: Objective-C++ on iOS
// (ios/ZakuraStorage.mm), Java on Android (ZakuraStorageModule.java).
import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  noBackupDirectory(): string;
}

export default TurboModuleRegistry.getEnforcing<Spec>('NativeZakuraStorage');
