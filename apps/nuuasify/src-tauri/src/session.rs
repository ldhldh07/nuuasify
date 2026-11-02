use std::{ffi::c_void, ptr::NonNull};

struct Callback(Box<dyn Fn() + Send + Sync>);

pub(crate) struct SessionObserver {
    token: NonNull<c_void>,
    _callback: Box<Callback>,
}

// The native token is opaque: registration, delivery and removal are serialized
// on the main queue. The callback itself may be shared across threads.
unsafe impl Send for SessionObserver {}
unsafe impl Sync for SessionObserver {}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn nuuasify_session_observe(
        context: *mut c_void,
        callback: extern "C" fn(*mut c_void),
    ) -> *mut c_void;
    fn nuuasify_session_unobserve(token: *mut c_void);
}

#[cfg(target_os = "macos")]
extern "C" fn dispatch(context: *mut c_void) {
    // The native observer disables delivery and drains its active main-queue
    // callback before unobserve returns and this allocation can be dropped.
    let callback = unsafe { &*context.cast::<Callback>() };
    // Rust panics must not unwind through the Objective-C notification handler.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (callback.0)()));
}

pub(crate) fn observe(
    callback: impl Fn() + Send + Sync + 'static,
) -> Result<SessionObserver, String> {
    #[cfg(target_os = "macos")]
    {
        let mut callback = Box::new(Callback(Box::new(callback)));
        let context = (&mut *callback as *mut Callback).cast::<c_void>();
        let token = NonNull::new(unsafe { nuuasify_session_observe(context, dispatch) })
            .ok_or_else(|| "세션 복귀 감시를 시작하지 못했어요.".to_string())?;
        Ok(SessionObserver {
            token,
            _callback: callback,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = callback;
        Err("세션 복귀 감시는 macOS에서만 사용할 수 있어요.".into())
    }
}

impl Drop for SessionObserver {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        unsafe {
            // Unregister before Rust drops the callback context. Any already
            // queued native delivery retains only its disabled observer.
            nuuasify_session_unobserve(self.token.as_ptr());
        }
    }
}
