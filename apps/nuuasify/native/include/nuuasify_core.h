#ifndef NUUASIFY_CORE_H
#define NUUASIFY_CORE_H
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

/* All input strings are valid NUL-terminated UTF-8, borrowed for the call only.
 * Returned strings are owned by Rust: free exactly once with string_free.
 * Never pass host memory to string_free. NULL may be freed safely.
 * JSON return envelope: {"ok":true,"result":...} or {"ok":false,"error":"..."}.
 * Functions catch Rust panics; invalid/dangling pointers remain a C contract error.
 *
 * Production configuration is {}. No environment-selected profile is honored.
 * Synthetic configuration:
 * {"testProfile":{"directory":"/absolute/private/profile",
 *                  "fixturePath":"/absolute/fixture.json"}}
 * The existing directory must be owned by the current user, mode0700, outside
 * production/legacy account directories. Fixture must include a synthetic
 * derivedKey (base64 AES128 key), with optional HTTP loopback endpoint.
 * Paths should stay short: macOS Unix sockets have a 104-byte path limit.
 *
 * open/request may block for network or Keychain; call off the UI thread.
 * Handles support concurrent request/poll/close. Close invalidates the handle,
 * stops events, and fails pending native operations; subsequent calls error.
 * A caller already running when close occurs may return a completed result.
 */
char *nuuasify_core_open(const char *config_json);
/* args_json is an array with zero or one item, matching Runtime.request.
 * "native-result", [{"id":N,"ok":true,"value":null}] completes a host operation.
 * Reply requests bypass ordinary request limits and may run concurrently.
 */
char *nuuasify_core_request(uint64_t handle, const char *method, const char *args_json);
/* Drains [{"event":"changed","value":snapshot},
 *         {"event":"work-changed","value":workSnapshot},
 *         {"event":"new-notifications","value":[notification]},
 *         {"event":"desktop-banner","value":[notification]},
 *         {"event":"orca-banner","value":result},
 *         {"event":"show"|"hide","value":null},
 *         {"event":"native-request","value":{"id":N,
 *                    "method":"open-external","args":["https://..."]}}].
 * Queue holds at most256 frames; full snapshots coalesce, live native-request
 * frames are preserved. Poll independently of blocking requests (e.g. every50ms).
 */
char *nuuasify_core_poll(uint64_t handle);
void nuuasify_core_close(uint64_t handle);
void nuuasify_core_string_free(char *string);
/* Arguments exclude executable and --cli. Also accepts --storage OP and
 * --install-cli [--no-path] [--bin-dir PATH], with existing stdout/exit contracts.
 */
int nuuasify_core_cli(int argc, const char *const *argv);
#ifdef __cplusplus
}
#endif
#endif
