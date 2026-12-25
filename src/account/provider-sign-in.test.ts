import { describe, expect, test } from "bun:test";
import { forgotPasswordPlacement } from "./auth-model";
import { heardFromDueAccount, takeHeardFromDue } from "./heard-from";
import {
  noteLeftForProvider,
  offersProviderSignIn,
  providerForKey,
  providerReturnAddress,
  resumeProviderSignIn,
  takeLogInDue,
  takeProviderRefusal,
  takeProviderReturn,
} from "./provider-sign-in";

function memoryStore() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
}

describe("Google and GitHub in the account dialog", () => {
  test("only the browser app offers the buttons, and never over a plan", () => {
    expect(offersProviderSignIn(undefined, "web", true)).toBe(true);
    for (const target of ["desktop", "tui", "cli"] as const) {
      expect(offersProviderSignIn(undefined, target, true)).toBe(false);
    }
    // No page to leave from.
    expect(offersProviderSignIn(undefined, "web", false)).toBe(false);
    // A plan's sign-up goes on to its checkout.
    expect(offersProviderSignIn("plus", "web", true)).toBe(false);
    expect(offersProviderSignIn("pro", "web", true)).toBe(false);
  });

  test("the way back carries the company and the tab, and nothing else of the address", () => {
    expect(providerReturnAddress("https://term.gloom.sh/?ticker=NVDA&tab=financials&fn=CHAT&arg=1#x"))
      .toBe("https://term.gloom.sh/?ticker=NVDA&tab=financials");
    expect(providerReturnAddress("https://term.gloom.sh/some/path?next=https%3A%2F%2Fevil.test"))
      .toBe("https://term.gloom.sh/");
    expect(providerReturnAddress("https://term.gloom.sh/?tab=chart")).toBe("https://term.gloom.sh/?tab=chart");
  });

  test("the chords are Ctrl and the letter alone, so typing in a field never leaves", () => {
    expect(providerForKey({ name: "g", ctrl: true })).toBe("google");
    expect(providerForKey({ name: "i", ctrl: true })).toBe("github");
    for (const typed of [
      { name: "g" },
      { name: "i" },
      { name: "g", shift: true },
      { name: "g", ctrl: true, shift: true },
      { name: "g", ctrl: true, alt: true },
      { name: "g", meta: true },
      { name: "l", ctrl: true },
    ]) {
      expect(providerForKey(typed)).toBeNull();
    }
  });

  test("a tab back from a provider is told so once, and not after the visit went stale", () => {
    const store = memoryStore();
    expect(takeProviderReturn(1_000, store)).toBe(false);
    noteLeftForProvider(1_000, store);
    expect(takeProviderReturn(61_000, store)).toBe(true);
    expect(takeProviderReturn(62_000, store)).toBe(false);
    noteLeftForProvider(1_000, store);
    expect(takeProviderReturn(1_000 + 31 * 60_000, store)).toBe(false);
    // Storage the browser refuses never breaks the press or the load.
    const refusing = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
      removeItem: () => { throw new Error("blocked"); },
    };
    noteLeftForProvider(1_000, refusing);
    expect(takeProviderReturn(1_000, refusing)).toBe(false);
    expect(takeProviderReturn(1_000, null)).toBe(false);
  });

  test("an account that comes back signed in is due the question the dialog would have asked", () => {
    resumeProviderSignIn({ id: "account-back" }, false);
    expect(heardFromDueAccount()).not.toBe("account-back");
    // Back from the provider's page without a session.
    resumeProviderSignIn(null, true);
    expect(heardFromDueAccount()).not.toBe("account-back");
    resumeProviderSignIn({ id: "account-back" }, true);
    expect(heardFromDueAccount()).toBe("account-back");
    expect(takeHeardFromDue("account-back")).toBe(true);
    takeLogInDue();
  });

  test("a tab that comes back with nobody signed in is due the Log in form, once", () => {
    expect(takeLogInDue()).toBeNull();
    // Not back from a provider's page: nothing opens by itself.
    resumeProviderSignIn(null, false);
    expect(takeLogInDue()).toBeNull();
    // Back signed in: the account is in, no form.
    resumeProviderSignIn({ id: "account-in" }, true);
    expect(takeLogInDue()).toBeNull();
    takeHeardFromDue("account-in");
    resumeProviderSignIn(null, true);
    expect(takeLogInDue()).toBe("returned");
    expect(takeLogInDue()).toBeNull();
  });

  test("an email the provider was refused for gets the form without the provider buttons, once", () => {
    let href = "https://term.gloom.sh/?ticker=NVDA&provider_refused=google";
    const page = {
      get location() { return { href }; },
      history: { state: null, replaceState: (_state: unknown, _title: string, next: string) => { href = next; } },
    } as unknown as Window;
    expect(takeProviderRefusal(page)).toBe(true);
    expect(href).toBe("https://term.gloom.sh/?ticker=NVDA");
    expect(takeProviderRefusal(page)).toBe(false);
    // The refusal says more than the return, and stands without it (a tab reopened, storage blocked).
    for (const returned of [true, false]) {
      resumeProviderSignIn(null, returned, true);
      expect(takeLogInDue()).toBe("refused");
    }
    resumeProviderSignIn({ id: "account-in" }, false, true);
    expect(takeLogInDue()).toBeNull();
  });
});

describe("where the form puts Forgot password?", () => {
  test("only a login shows it", () => {
    for (const roomy of [true, false]) {
      for (const reviewingPlan of [true, false]) {
        expect(forgotPasswordPlacement({ mode: "signup", roomy, reviewingPlan })).toBeNull();
      }
    }
  });

  test("the desktop and the web keep it with the links, unless a plan has that place", () => {
    expect(forgotPasswordPlacement({ mode: "login", roomy: true, reviewingPlan: false })).toBe("links-row");
    expect(forgotPasswordPlacement({ mode: "login", roomy: true, reviewingPlan: true })).toBe("own-row");
  });

  test("the terminal gives it a row of its own", () => {
    expect(forgotPasswordPlacement({ mode: "login", roomy: false, reviewingPlan: false })).toBe("own-row");
    expect(forgotPasswordPlacement({ mode: "login", roomy: false, reviewingPlan: true })).toBe("own-row");
  });
});
