#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#import <WebKit/WebKit.h>

bool nuuasify_tray_geometry(const void *pointer, double *geometry) {
  if (![NSThread isMainThread] || !pointer || !geometry) return false;
  NSStatusItem *item = (__bridge NSStatusItem *)pointer;
  NSWindow *window = item.button.window;
  NSScreen *screen = window.screen;
  NSScreen *primary = NSScreen.screens.firstObject;
  if (!window || !screen || !primary) return false;
  NSRect frame = window.frame;
  NSRect work = screen.visibleFrame;
  if (NSIsEmptyRect(frame) || NSIsEmptyRect(work)) return false;
  double top = NSMaxY(primary.frame);
  double values[8] = {
    NSMinX(frame), top - NSMaxY(frame), NSWidth(frame), NSHeight(frame),
    NSMinX(work), top - NSMaxY(work), NSWidth(work), NSHeight(work)
  };
  for (int i = 0; i < 8; i++) geometry[i] = values[i];
  return true;
}

void nuuasify_configure_window(void *pointer) {
  NSWindow *window = (__bridge NSWindow *)pointer;
  window.collectionBehavior |= NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
  window.animationBehavior = NSWindowAnimationBehaviorNone;
  window.hidesOnDeactivate = NO;
}

void nuuasify_capture_webview(void *pointer, const char *destination) {
  WKWebView *webview = (__bridge WKWebView *)pointer;
  NSString *path = [NSString stringWithUTF8String:destination];
  [webview takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
    if (error || !image) return;
    NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:[image TIFFRepresentation]];
    [[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:path atomically:YES];
  }];
}

// Called on a worker thread so the macOS permission sheet can use the main loop.
int nuuasify_notification_permission(bool request) {
  @autoreleasepool {
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSInteger status = -1;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
      status = settings.authorizationStatus;
      dispatch_semaphore_signal(done);
    }];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC))) return -1;
    if (request && status == UNAuthorizationStatusNotDetermined) {
      dispatch_semaphore_t requested = dispatch_semaphore_create(0);
      [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionBadge | UNAuthorizationOptionSound)
                           completionHandler:^(BOOL granted, NSError *error) {
        status = error ? -1 : (granted ? UNAuthorizationStatusAuthorized : UNAuthorizationStatusDenied);
        dispatch_semaphore_signal(requested);
      }];
      if (dispatch_semaphore_wait(requested, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC))) return -1;
    }
    return (int)status;
  }
}
