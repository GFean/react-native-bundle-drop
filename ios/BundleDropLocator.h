#import <Foundation/Foundation.h>

@class UIWindowScene;

NS_ASSUME_NONNULL_BEGIN

@interface BundleDropLocator : NSObject

+ (nullable NSURL *)bundleURL;
+ (void)prepareStartupWithCompletion:(void (^)(void))completion NS_SWIFT_NAME(prepareStartup(completion:));
+ (void)prepareStartupInWindowScene:(nullable UIWindowScene *)scene
                         completion:(void (^)(void))completion NS_SWIFT_NAME(prepareStartup(in:completion:));
+ (unsigned long long)fileSizeAtURL:(NSURL *)url NS_SWIFT_NAME(fileSize(at:));

@end

NS_ASSUME_NONNULL_END
