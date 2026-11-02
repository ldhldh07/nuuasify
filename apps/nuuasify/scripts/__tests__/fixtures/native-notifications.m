// This harness calls the production adapter with injected completions and plain
// response objects. It never creates a notification center or requests permission.
#import "../../../src-tauri/native-notification.m"

@interface SyntheticResponse : NSObject
@property(nonatomic, copy) NSString *actionIdentifier;
@property(nonatomic, copy) NSDictionary *userInfo;
- (id)notification;
- (id)request;
- (id)content;
@end
@implementation SyntheticResponse
- (id)notification { return self; }
- (id)request { return self; }
- (id)content { return self; }
@end

static int foregroundEvents = 0;
static int tappedEvents = 0;
static BOOL payloadMatches = NO;

static void receive(void *context, int event, const char *payload) {
  if (context != &foregroundEvents) abort();
  if (event == 2) foregroundEvents++;
  if (event == 1) {
    tappedEvents++;
    NSData *data = [[NSString stringWithUTF8String:payload] dataUsingEncoding:NSUTF8StringEncoding];
    id targets = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    payloadMatches = [targets isEqual:@[@{@"id":@"synthetic",@"accountId":@"fixture"}]];
  }
}

static void fail(NSString *message) {
  fputs(message.UTF8String, stderr);
  exit(1);
}

int main(void) {
  @autoreleasepool {
    int64_t code = -1;
    if (NuuasifyAwaitSubmission(^(void (^completion)(NSError *)) { completion(nil); }, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), &code) != 0 || code != 0) fail(@"acceptance");
    if (NuuasifyAwaitSubmission(^(void (^completion)(NSError *)) { completion([NSError errorWithDomain:@"synthetic" code:42 userInfo:nil]); }, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), &code) != 1 || code != 42) fail(@"rejection");
    if (NuuasifyAwaitSubmission(^(void (^completion)(NSError *)) {}, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_MSEC), &code) != 2) fail(@"timeout");
    __block void (^late)(NSError *) = nil;
    if (NuuasifyAwaitSubmission(^(void (^completion)(NSError *)) { late = [completion copy]; }, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_MSEC), &code) != 2) fail(@"late timeout");
    code = 87;
    late([NSError errorWithDomain:@"synthetic" code:99 userInfo:nil]);
    late = nil;
    if (code != 87) fail(@"late completion touched caller memory");
    if (nuuasify_notification_send("synthetic", "[]", &code) != 3) fail(@"main thread wait guard");

    dispatch_async(dispatch_get_main_queue(), ^{
      UNUserNotificationCenter *syntheticCenter = (UNUserNotificationCenter *)[NSObject new];
      UNNotification *syntheticNotification = (UNNotification *)[NSObject new];
      NuuasifyNotificationObserver *observer = [NuuasifyNotificationObserver new];
      observer.context = &foregroundEvents;
      observer.callback = receive;
      observer.active = YES;
      __block int completions = 0;
      __block BOOL foregroundOptions = NO;
      [observer userNotificationCenter:syntheticCenter willPresentNotification:syntheticNotification withCompletionHandler:^(UNNotificationPresentationOptions options) {
        foregroundOptions = options == (UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
        completions++;
      }];
      SyntheticResponse *response = [SyntheticResponse new];
      response.actionIdentifier = UNNotificationDefaultActionIdentifier;
      response.userInfo = @{@"targets":@[@{@"id":@"synthetic",@"accountId":@"fixture"}]};
      [observer userNotificationCenter:syntheticCenter didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:^{ completions++; }];
      SyntheticResponse *dismissed = [SyntheticResponse new];
      dismissed.actionIdentifier = UNNotificationDismissActionIdentifier;
      [observer userNotificationCenter:syntheticCenter didReceiveNotificationResponse:(UNNotificationResponse *)dismissed withCompletionHandler:^{ completions++; }];

      NuuasifyNotificationObserver *stopped = [NuuasifyNotificationObserver new];
      // A stale callback would abort instead of accessing an already-freed context.
      stopped.context = (void *)1;
      stopped.callback = receive;
      stopped.active = YES;
      __block int stoppedCompletions = 0;
      __block BOOL stoppedSilent = NO;
      [stopped userNotificationCenter:syntheticCenter willPresentNotification:syntheticNotification withCompletionHandler:^(UNNotificationPresentationOptions options) {
        stoppedSilent = options == UNNotificationPresentationOptionNone;
        stoppedCompletions++;
      }];
      [stopped userNotificationCenter:syntheticCenter didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:^{ stoppedCompletions++; }];
      nuuasify_notification_unobserve((__bridge_retained void *)stopped);
      dispatch_async(dispatch_get_main_queue(), ^{
        if (completions != 3 || foregroundEvents != 1 || tappedEvents != 1 || !payloadMatches || !foregroundOptions) fail(@"active delegate contracts");
        if (stoppedCompletions != 2 || !stoppedSilent) fail(@"queued delegate teardown");
        nuuasify_notification_unobserve((__bridge_retained void *)observer);
        puts("{\"accepted\":true,\"rejected\":true,\"timeout\":true,\"lateCompletion\":true,\"foreground\":true,\"tap\":true,\"stoppedCallbacks\":true,\"mainThreadGuard\":true}");
        exit(0);
      });
    });
    // Keep the Cocoa main thread alive: dispatch_main() can hand its queue to a
    // worker in command-line programs, unlike the application's native run loop.
    CFRunLoopRun();
  }
  return 0;
}
