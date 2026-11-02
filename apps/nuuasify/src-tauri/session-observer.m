#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>

typedef void (*NuuasifySessionCallback)(void *);

static void NuuasifySessionOnMain(dispatch_block_t block) {
  if ([NSThread isMainThread]) block();
  else dispatch_sync(dispatch_get_main_queue(), block);
}

@interface NuuasifySessionObserver : NSObject
@property(nonatomic, assign) void *context;
@property(nonatomic, assign) NuuasifySessionCallback callback;
@property(nonatomic, assign) BOOL active;
@property(nonatomic, strong) NSNotificationCenter *workspaceCenter;
@property(nonatomic, strong) id wakeToken;
- (void)receive:(NSNotification *)notification;
- (void)stop;
@end

@implementation NuuasifySessionObserver
- (void)receive:(NSNotification *)notification {
  // Both registrations deliver on the main thread. Defer Rust work so the
  // notification handler never starts service work inline.
  dispatch_async(dispatch_get_main_queue(), ^{
    if (self.active && self.callback) self.callback(self.context);
  });
}

- (void)stop {
  // All delivery and teardown share the main queue. Queued blocks retain this
  // observer, but cannot call the freed Rust context after active becomes NO.
  self.active = NO;
  self.callback = NULL;
  self.context = NULL;
  if (self.wakeToken) [self.workspaceCenter removeObserver:self.wakeToken];
  self.wakeToken = nil;
  [[NSDistributedNotificationCenter defaultCenter] removeObserver:self name:@"com.apple.screenIsUnlocked" object:nil];
}
@end

void *nuuasify_session_observe(void *context, NuuasifySessionCallback callback) {
  if (!context || !callback) return NULL;
  __block NuuasifySessionObserver *observer;
  NuuasifySessionOnMain(^{
    observer = [[NuuasifySessionObserver alloc] init];
    if (!observer) return;
    observer.context = context;
    observer.callback = callback;
    observer.active = YES;
    observer.workspaceCenter = [NSWorkspace sharedWorkspace].notificationCenter;
    __weak NuuasifySessionObserver *weakObserver = observer;
    observer.wakeToken = [observer.workspaceCenter addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *notification) {
      [weakObserver receive:notification];
    }];
    [[NSDistributedNotificationCenter defaultCenter] addObserver:observer selector:@selector(receive:) name:@"com.apple.screenIsUnlocked" object:nil suspensionBehavior:NSNotificationSuspensionBehaviorDeliverImmediately];
  });
  return (__bridge_retained void *)observer;
}

void nuuasify_session_unobserve(void *token) {
  if (!token) return;
  NuuasifySessionObserver *observer = (__bridge_transfer NuuasifySessionObserver *)token;
  NuuasifySessionOnMain(^{ [observer stop]; });
}
