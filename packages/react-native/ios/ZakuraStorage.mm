// NativeZakuraStorage on iOS: a directory in Application Support that iCloud and device
// backups leave out (NSURLIsExcludedFromBackupKey, which covers everything inside it)
// and that the system never purges, unlike Library/Caches.
#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>
#import <ZakuraNativeSpec/ZakuraNativeSpec.h>

@interface ZakuraStorage : NSObject <NativeZakuraStorageSpec>
@end

@implementation ZakuraStorage

RCT_EXPORT_MODULE(NativeZakuraStorage)

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

- (NSString *)noBackupDirectory
{
  NSFileManager *files = NSFileManager.defaultManager;
  NSError *error = nil;
  NSURL *support = [files URLForDirectory:NSApplicationSupportDirectory
                                 inDomain:NSUserDomainMask
                        appropriateForURL:nil
                                   create:YES
                                    error:&error];
  NSURL *directory = [support URLByAppendingPathComponent:@"zcash.js" isDirectory:YES];
  // The flag is set on every call: a directory that was removed and created again
  // (or restored from an older backup) would be backed up again without it.
  if (!support
      || ![files createDirectoryAtURL:directory
          withIntermediateDirectories:YES
                           attributes:@{NSFilePosixPermissions : @0700}
                                error:&error]
      || ![directory setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:&error]) {
    @throw [NSException exceptionWithName:@"ZakuraNativeError"
                                   reason:[NSString stringWithFormat:@"Cannot prepare the no-backup directory: %@",
                                                                     error.localizedDescription]
                                 userInfo:nil];
  }
  return directory.path;
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
  return std::make_shared<facebook::react::NativeZakuraStorageSpecJSI>(params);
}

@end
