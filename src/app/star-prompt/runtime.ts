import { createNotificationKeyBinding } from "../notification-keys";

/**
 * Off everywhere until the terminal app's entry point allows it, after `starPromptEnvironmentAllows`:
 * the desktop app, the web terminal, CLI commands, `shot` and tests never record days or show the line.
 */
let allowed = false;

export function allowStarPrompt(value: boolean): void {
  allowed = value;
}

export function isStarPromptAllowed(): boolean {
  return allowed;
}

const binding = createNotificationKeyBinding();

/** Hands the notification keys to the line while it shows; returns the release. */
export const bindStarPromptKeys = binding.bind;

/** Runs the line's open or dismiss for the notification keys. */
export const pressStarPromptKey = binding.press;
