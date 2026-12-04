import { createNotificationKeyBinding } from "../notification-keys";

const binding = createNotificationKeyBinding();

/** Hands the notification keys to the row while it shows; returns the release. */
export const bindProWelcomeKeys = binding.bind;

/** Runs the row's open (its first function) or dismiss for the notification keys. */
export const pressProWelcomeKey = binding.press;
