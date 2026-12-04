export interface NotificationKeyHandlers {
  open(): void;
  dismiss(): void;
}

/** Shared single-slot notification-key binding for dismissible banners and prompt strips. */
export function createNotificationKeyBinding() {
  let handlers: NotificationKeyHandlers | null = null;
  return {
    bind(next: NotificationKeyHandlers): () => void {
      handlers = next;
      return () => {
        if (handlers === next) handlers = null;
      };
    },
    press(kind: "open" | "dismiss"): boolean {
      if (!handlers) return false;
      if (kind === "open") handlers.open();
      else handlers.dismiss();
      return true;
    },
  };
}
