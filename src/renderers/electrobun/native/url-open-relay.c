/*
 * The macOS URL and menu click handlers Electrobun's main process registers,
 * built beside its native wrapper (scripts/electrobun-url-open-relay.ts) and
 * loaded by the SDK patch in patches/electrobun-devkit@*.patch.
 *
 * Electrobun's native wrapper hands these handlers a C string it frees soon
 * after the handler returns: a URL that started the app sits in a list freed
 * when setURLOpenHandler returns, and one that reaches a running app, like a
 * clicked menu item's action, in an autoreleased buffer. The handler it is
 * given is a threadsafe Bun callback, which reads its arguments later on the
 * JavaScript thread. So a link that started the app arrived as whatever had
 * reused that memory, and so did a click in a context menu when that thread
 * was waiting on the one the menu held, which it is every few seconds with a
 * second window open.
 *
 * These relays are the handlers instead. They copy the string on the caller's
 * thread, before returning, and pass the copy on; the callback frees it with
 * url_open_relay_free once it has read it.
 */
#include <stdatomic.h>
#include <stdint.h>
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

typedef void (*menu_click_relay_target)(uint32_t id, char *action);

static _Atomic(menu_click_relay_target) application_menu_target;
static _Atomic(menu_click_relay_target) context_menu_target;

static void relay_menu_click(menu_click_relay_target target, uint32_t id, const char *action) {
  if (!action || !target) return;
  char *copy = strdup(action);
  if (copy) target(id, copy);
}

static void application_menu_relay_handler(uint32_t id, const char *action) {
  relay_menu_click(atomic_load(&application_menu_target), id, action);
}

static void context_menu_relay_handler(uint32_t id, const char *action) {
  relay_menu_click(atomic_load(&context_menu_target), id, action);
}

/* Where each copied action goes: set before a menu is given its handler. */
void menu_click_relay_set_targets(menu_click_relay_target application_menu, menu_click_relay_target context_menu) {
  atomic_store(&application_menu_target, application_menu);
  atomic_store(&context_menu_target, context_menu);
}

/* The functions to give Electrobun's setApplicationMenu and showContextMenu. */
void *application_menu_relay_handler_address(void) {
  return (void *)application_menu_relay_handler;
}

void *context_menu_relay_handler_address(void) {
  return (void *)context_menu_relay_handler;
}

/* Frees a copy one of the relays passed on. */
void url_open_relay_free(char *copy) {
  free(copy);
}
