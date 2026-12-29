import { join } from "path";
import { returnToCallerFolder } from "../../../cli/caller-folder";
import { SHOT_VIEW_ARCHIVE, usePrebuiltShotView } from "../../../cli/desktop-pane-shot-view";

// The command starts Bun in the app folder. Restore cwd before importing the
// CLI graph.
returnToCallerFolder();

usePrebuiltShotView(join(import.meta.dir, SHOT_VIEW_ARCHIVE));
await import("../../../cli/entry");
