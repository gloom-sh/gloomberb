/*
 * The macOS URL handler Electrobun's main process registers, built beside its
 * native wrapper (scripts/electrobun-url-open-relay.ts) and loaded by the SDK
 * patch in patches/electrobun-devkit@*.patch.
 *
 * Electrobun's native wrapper hands its URL handler a C string it frees as
 * soon as the handler returns: a URL that started the app sits in a list freed
 * when setURLOpenHandler returns, and one that reaches a running app in an
 * autoreleased buffer. The handler it is given is a threadsafe Bun callback,
 * which reads its arguments later on the JavaScript thread, so a link that
 * started the app arrived as whatever had reused that memory.
 *
 * This relay is the handler instead. It copies the string on the caller's
 * thread, before returning, and passes the copy on; the callback frees it
 * with url_open_relay_free once it has read it.
 */
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

typedef void (*url_open_relay_target)(char *url);

static _Atomic(url_open_relay_target) relay_target;

static void url_open_relay_handler(const char *url) {
  url_open_relay_target target = atomic_load(&relay_target);
  if (!url || !target) return;
  char *copy = strdup(url);
  if (copy) target(copy);
}

/* Where each copied URL goes: set before the handler is registered. */
void url_open_relay_set_target(url_open_relay_target target) {
  atomic_store(&relay_target, target);
}

/* The function to register with Electrobun's setURLOpenHandler. */
void *url_open_relay_handler_address(void) {
  return (void *)url_open_relay_handler;
}

void url_open_relay_free(char *url) {
  free(url);
}
