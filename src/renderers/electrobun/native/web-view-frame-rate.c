/*
 * Lets the macOS web view draw at the display's own rate. Built into the same
 * library as url-open-relay.c (scripts/electrobun-url-open-relay.ts).
 *
 * WebKit holds a page to about 60 frames a second whatever the display runs
 * at, so on a 120 Hz screen everything the app moves (a dragged pane, a
 * scrolled table) stood still every other frame beside the system's own
 * windows. It is a WebKit preference, read when a web view is made: turning it
 * off later does nothing. Electrobun makes the web view and its configuration
 * in one call, so this steps in where WKWebView takes the configuration.
 *
 * The preference is private. Where WebKit no longer has it, the web view is
 * made as before.
 */
#include <CoreGraphics/CGGeometry.h>
#include <objc/message.h>
#include <objc/runtime.h>
#include <stdbool.h>
#include <string.h>

#define NEAR_60_FPS "PreferPageRenderingUpdatesNear60FPSEnabled"

typedef id (*web_view_init)(id self, SEL command, CGRect frame, id configuration);

static web_view_init original_init;

static bool responds(id object, SEL selector) {
  return object && ((BOOL(*)(id, SEL, SEL))objc_msgSend)(object, sel_registerName("respondsToSelector:"), selector);
}

static id get(id object, const char *name) {
  SEL selector = sel_registerName(name);
  return responds(object, selector) ? ((id(*)(id, SEL))objc_msgSend)(object, selector) : NULL;
}

static void draw_at_display_rate(id preferences) {
  SEL set_enabled = sel_registerName("_setEnabled:forFeature:");
  if (!responds(preferences, set_enabled)) return;
  id features = get((id)objc_getClass("WKPreferences"), "_features");
  if (!responds(features, sel_registerName("objectAtIndex:"))) return;
  unsigned long count = ((unsigned long (*)(id, SEL))objc_msgSend)(features, sel_registerName("count"));
  for (unsigned long index = 0; index < count; index += 1) {
    id feature = ((id(*)(id, SEL, unsigned long))objc_msgSend)(features, sel_registerName("objectAtIndex:"), index);
    id key = get(feature, "key");
    if (!responds(key, sel_registerName("UTF8String"))) continue;
    const char *name = ((const char *(*)(id, SEL))objc_msgSend)(key, sel_registerName("UTF8String"));
    if (!name || strcmp(name, NEAR_60_FPS) != 0) continue;
    ((void (*)(id, SEL, BOOL, id))objc_msgSend)(preferences, set_enabled, NO, feature);
    return;
  }
}

static id init_at_display_rate(id self, SEL command, CGRect frame, id configuration) {
  draw_at_display_rate(get(configuration, "preferences"));
  return original_init(self, command, frame, configuration);
}

/* Call once, before the first web view is made. False where there is no WKWebView to change. */
bool web_view_frame_rate_install(void) {
  if (original_init) return true;
  Class web_view = objc_getClass("WKWebView");
  Method init = web_view ? class_getInstanceMethod(web_view, sel_registerName("initWithFrame:configuration:")) : NULL;
  if (!init) return false;
  original_init = (web_view_init)method_getImplementation(init);
  method_setImplementation(init, (IMP)init_at_display_rate);
  return true;
}
