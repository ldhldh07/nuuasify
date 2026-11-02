#import <AppKit/AppKit.h>
#import <ServiceManagement/ServiceManagement.h>

// Electron 44's default login item is this same mainAppService. Merely reading
// status must not register, unregister or migrate the user's existing item.
// https://github.com/electron/electron/blob/v44.9.0/shell/common/platform_util_mac.mm
// NSProcessInfo performs the availability check without Clang's compiler-rt
// version helper, which Rust's release linker does not implicitly link.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
static SMAppService *NuuasifyMainAppService(void) {
  NSOperatingSystemVersion minimum = {13, 0, 0};
  if (![NSProcessInfo.processInfo isOperatingSystemAtLeastVersion:minimum]) return nil;
  Class serviceClass = NSClassFromString(@"SMAppService");
  if (![serviceClass respondsToSelector:@selector(mainAppService)]) return nil;
  return [serviceClass mainAppService];
}

int nuuasify_login_status(void) {
  @autoreleasepool {
    SMAppService *service = NuuasifyMainAppService();
    return service ? (int)service.status : -2;
  }
}

int nuuasify_set_login_enabled(bool enabled) {
  @autoreleasepool {
    SMAppService *service = NuuasifyMainAppService();
    if (!service) return -2;
    NSError *error = nil;
    BOOL changed = enabled ? [service registerAndReturnError:&error]
                           : [service unregisterAndReturnError:&error];
    if (!changed || error) return -1;
    return (int)service.status;
  }
}
#pragma clang diagnostic pop

bool nuuasify_was_opened_at_login(void) {
  // Matches electron_application_delegate.mm, including mainAppService launches
  // which do not carry the LaunchAgent's --background argument.
  NSAppleEventDescriptor *event = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
  return event.eventID == kAEOpenApplication &&
      [event paramDescriptorForKeyword:keyAEPropData].enumCodeValue == keyAELaunchedAsLogInItem;
}
