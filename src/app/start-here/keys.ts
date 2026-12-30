import { createNotificationKeyBinding } from "../notification-keys";

const binding = createNotificationKeyBinding();

/** Hands the notification keys to the band while it shows; returns the release. */
export const bindStartHereKeys = binding.bind;

/** Runs the band's next step or closes it for the notification keys. */
export const pressStartHereKey = binding.press;
