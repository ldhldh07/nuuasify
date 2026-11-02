#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

typedef void (*NuuasifyNotificationCallback)(void *, int, const char *);

static void NuuasifyNotificationOnMain(dispatch_block_t block) {
  if ([NSThread isMainThread]) block();
  else dispatch_sync(dispatch_get_main_queue(), block);
}

@interface NuuasifyNotificationObserver : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic, assign) void *context;
@property(nonatomic, assign) NuuasifyNotificationCallback callback;
@property(nonatomic, assign) BOOL active;
@property(nonatomic, strong) UNUserNotificationCenter *center;
- (void)stop;
@end

@implementation NuuasifyNotificationObserver
- (void)stop {
  self.active = NO;
  self.callback = NULL;
  self.context = NULL;
  if (self.center.delegate == self) self.center.delegate = nil;
  self.center = nil;
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
      willPresentNotification:(UNNotification *)notification
        withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
  dispatch_async(dispatch_get_main_queue(), ^{
    UNNotificationPresentationOptions options = UNNotificationPresentationOptionNone;
    @try {
      if (self.active) {
        if (self.callback) self.callback(self.context, 2, NULL);
        // Supported macOS versions are 12+. No sound preserves the silent policy.
        options = UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList;
      }
    } @catch (NSException *exception) {
      options = UNNotificationPresentationOptionNone;
    } @finally {
      completionHandler(options);
    }
  });
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       didReceiveNotificationResponse:(UNNotificationResponse *)response
                withCompletionHandler:(void (^)(void))completionHandler {
  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      if (self.active && self.callback && [response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        id targets = response.notification.request.content.userInfo[@"targets"];
        if (![targets isKindOfClass:[NSArray class]]) targets = @[];
        NSData *data = [NSJSONSerialization dataWithJSONObject:targets options:0 error:nil];
        NSString *payload = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"[]";
        self.callback(self.context, 1, payload.UTF8String);
      }
    } @catch (NSException *exception) {
      // No native error text or payload crosses the diagnostic boundary.
    } @finally {
      completionHandler();
    }
  });
}
@end

void *nuuasify_notification_observe(void *context, NuuasifyNotificationCallback callback) {
  if (!context || !callback) return NULL;
  __block NuuasifyNotificationObserver *observer = nil;
  NuuasifyNotificationOnMain(^{
    @try {
      observer = [[NuuasifyNotificationObserver alloc] init];
      observer.context = context;
      observer.callback = callback;
      observer.active = YES;
      observer.center = [UNUserNotificationCenter currentNotificationCenter];
      observer.center.delegate = observer;
    } @catch (NSException *exception) {
      @try { [observer stop]; } @catch (NSException *cleanupException) {}
      observer = nil;
    }
  });
  return (__bridge_retained void *)observer;
}

void nuuasify_notification_unobserve(void *token) {
  if (!token) return;
  NuuasifyNotificationObserver *observer = (__bridge_transfer NuuasifyNotificationObserver *)token;
  NuuasifyNotificationOnMain(^{
    // Queued blocks retain this observer; after disabling it they cannot access Rust.
    @try { [observer stop]; } @catch (NSException *exception) {}
  });
}

static int NuuasifyAwaitSubmission(void (^submit)(void (^)(NSError *)), dispatch_time_t deadline, int64_t *errorCode) {
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block BOOL rejected = NO;
  __block int64_t code = 0;
  submit(^(NSError *error) {
    rejected = error != nil;
    code = error ? (int64_t)error.code : 0;
    dispatch_semaphore_signal(done);
  });
  if (dispatch_semaphore_wait(done, deadline)) return 2;
  *errorCode = code;
  return rejected ? 1 : 0;
}

// Only called from a worker. The completion indicates scheduling acceptance,
// not that macOS showed a banner. Late completions retain only native objects.
int nuuasify_notification_send(const char *body, const char *targets, int64_t *errorCode) {
  if (!body || !targets || !errorCode || [NSThread isMainThread]) return 3;
  @autoreleasepool {
    @try {
      NSString *bodyText = [NSString stringWithUTF8String:body];
      NSString *targetsText = [NSString stringWithUTF8String:targets];
      NSData *data = [targetsText dataUsingEncoding:NSUTF8StringEncoding];
      id targetValues = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
      if (!bodyText || ![targetValues isKindOfClass:[NSArray class]]) return 3;
      UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
      content.title = @"nuuasify";
      content.body = bodyText;
      content.sound = nil;
      content.userInfo = @{@"targets":targetValues};
      UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil];
      return NuuasifyAwaitSubmission(^(void (^completion)(NSError *)) {
        [[UNUserNotificationCenter currentNotificationCenter] addNotificationRequest:request withCompletionHandler:completion];
      }, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), errorCode);
    } @catch (NSException *exception) {
      return 3;
    }
  }
}
