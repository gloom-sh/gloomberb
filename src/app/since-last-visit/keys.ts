import { createNotificationKeyBinding } from "../notification-keys";

const binding = createNotificationKeyBinding();

/** Hands the notification keys to the strip while it shows; returns the release. */
export const bindSinceLastVisitKeys = binding.bind;

/** Runs the strip's open (its first item) or hide for the notification keys. */
export const pressSinceLastVisitKey = binding.press;
