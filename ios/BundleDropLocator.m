#import "BundleDropLocator.h"
#import <UIKit/UIKit.h>
#import <React/RCTEventEmitter.h>

#if __has_include(<BundleDrop/BundleDrop-Swift.h>)
#import <BundleDrop/BundleDrop-Swift.h>
#else
#import "BundleDrop-Swift.h"
#endif

@implementation BundleDropLocator

+ (nullable NSURL *)bundleURL
{
  return [BundleDropLocatorCore bundleURL];
}

+ (void)prepareStartupWithCompletion:(void (^)(void))completion
{
  [self prepareStartupInWindowScene:nil completion:completion];
}

+ (void)prepareStartupInWindowScene:(UIWindowScene *)scene
                         completion:(void (^)(void))completion
{
  if (![NSThread isMainThread]) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self prepareStartupInWindowScene:scene completion:completion];
    });
    return;
  }

  __block BOOL started = NO;
  __block UIWindow *launchWindow = nil;
  [BundleDropLocatorCore prepareStartupWithCompletion:^{
    started = YES;
    completion();
    launchWindow.hidden = YES;
    launchWindow = nil;
  }];
  if (!started) {
    launchWindow = [self showLaunchWindowInScene:scene];
  }
}

+ (UIWindow *)showLaunchWindowInScene:(UIWindowScene *)scene
{
  NSBundle *bundle = [NSBundle mainBundle];
  NSString *storyboardName = [bundle objectForInfoDictionaryKey:@"UILaunchStoryboardName"];
  UIViewController *controller = nil;
  if ([storyboardName isKindOfClass:[NSString class]] &&
      [bundle URLForResource:storyboardName withExtension:@"storyboardc"] != nil) {
    controller = [[UIStoryboard storyboardWithName:storyboardName bundle:bundle] instantiateInitialViewController];
  }
  if (controller == nil) {
    controller = [UIViewController new];
    controller.view.backgroundColor = [UIColor systemBackgroundColor];
  }
  UIWindow *window = scene == nil
    ? [[UIWindow alloc] initWithFrame:[UIScreen mainScreen].bounds]
    : [[UIWindow alloc] initWithWindowScene:scene];
  window.rootViewController = controller;
  window.windowLevel = UIWindowLevelNormal + 1;
  window.userInteractionEnabled = NO;
  window.hidden = NO;
  return window;
}

+ (unsigned long long)fileSizeAtURL:(NSURL *)url
{
  return [BundleDropLocatorCore fileSizeAt:url];
}

@end
