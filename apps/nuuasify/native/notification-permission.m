#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  int status;
  bool request;
} PermissionRequest;

static void Execute(napi_env env, void *data) {
  PermissionRequest *job = data;
  @autoreleasepool {
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSInteger status = -1;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
      status = settings.authorizationStatus;
      dispatch_semaphore_signal(done);
    }];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) { job->status = -1; return; }
    if (job->request && status == UNAuthorizationStatusNotDetermined) {
      // Only a user-triggered enable action can request permission.
      dispatch_semaphore_t requested = dispatch_semaphore_create(0);
      __block BOOL granted = NO;
      [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionBadge | UNAuthorizationOptionSound)
          completionHandler:^(BOOL allowed, NSError *error) { granted = allowed && !error; dispatch_semaphore_signal(requested); }];
      // The OS prompt is interactive; allow the user time to answer off the main thread.
      if (dispatch_semaphore_wait(requested, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC))) { job->status = -1; return; }
      status = granted ? UNAuthorizationStatusAuthorized : UNAuthorizationStatusDenied;
    }
    job->status = (int)status;
  }
}
static void Complete(napi_env env, napi_status status, void *data) {
  PermissionRequest *job = data;
  const char *name = "unknown";
  if (status == napi_ok) switch (job->status) {
    case UNAuthorizationStatusNotDetermined: name = "not-determined"; break;
    case UNAuthorizationStatusDenied: name = "denied"; break;
    case UNAuthorizationStatusAuthorized: name = "authorized"; break;
    case UNAuthorizationStatusProvisional: name = "provisional"; break;
  }
  napi_value value;
  napi_create_string_utf8(env,name,NAPI_AUTO_LENGTH,&value);
  napi_resolve_deferred(env,job->deferred,value);
  napi_delete_async_work(env,job->work);
  free(job);
}
static napi_value GetPermission(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1], promise, name;
  napi_get_cb_info(env,info,&argc,argv,NULL,NULL);
  PermissionRequest *job = calloc(1,sizeof(PermissionRequest));
  if (!job) { napi_throw_error(env,NULL,"Cannot allocate notification query"); return NULL; }
  job->status = -1;
  if (argc) napi_get_value_bool(env,argv[0],&job->request);
  napi_create_promise(env,&job->deferred,&promise);
  napi_create_string_utf8(env,"nuuasify.notificationPermission",NAPI_AUTO_LENGTH,&name);
  napi_create_async_work(env,NULL,name,Execute,Complete,job,&job->work);
  napi_queue_async_work(env,job->work);
  return promise;
}
static napi_value Init(napi_env env, napi_value exports) {
  napi_value function;
  napi_create_function(env,"getPermission",NAPI_AUTO_LENGTH,GetPermission,NULL,&function);
  napi_set_named_property(env,exports,"getPermission",function);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME,Init)
