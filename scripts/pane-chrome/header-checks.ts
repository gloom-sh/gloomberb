import { click, evaluate, frames, pressKey, waitFor, type Cdp } from "./browser";
import { HEADER_UPDATE_STATES } from "./header-fixture";
import { HEADER_MEASURE, headerControl, headerFailures, type HeaderMeasure } from "./header-measure";

/**
 * The app's top bar (header-fixture.tsx) in every update state, with the
 * command bar closed and open, at window widths from 520 to 1440 px, as the
 * macOS title bar (also in full screen and at the largest text size), the
 * Windows one with its caption buttons, Linux and the web app draw it. No two
 * of its items may paint over each other, and nothing may be cut by its slot
 * or the window edge instead of ending in an ellipsis of its own: the update
 * status gives way, Help and the market summary keep their room (where Restart
 * ran under Help and Help over the market summary). At the narrowest width a
 * real click on Restart restarts and one on Help opens Help. The open command
 * bar's sheet hangs under its prompt edge to edge at every text size, after
 * the size changes as well (where a 13 px text size left the prompt at the
 * default size's columns and the sheet 6 px to its right). Typed into the open
 * prompt, text goes in at the caret after Home and the line keys cut at it
 * (where only the first key after Home went in there, the rest at the end,
 * and Ctrl+W and Ctrl+U cut at the end whatever the caret).
 */

interface HeaderStep {
  name: string;
  scenario: string;
  run(cdp: Cdp): Promise<void>;
}

const WIDTHS = [520, 640, 800, 1000, 1440];
/** The size every other step expects (checks.ts). */
const RESTORE = { width: 1400, height: 900 };

/**
 * `clickAt`: where the click step runs, when not at the narrowest width. At the
 * largest text size a 640 px window has room for Help and the prompt but not
 * for Restart beside them, so the status gives way there.
 */
const MODES: Array<{ label: string; query: string; fullscreen?: boolean; widths?: number[]; clickAt?: number }> = [
  { label: "macOS title bar", query: "platform=darwin" },
  { label: "macOS title bar in full screen", query: "platform=darwin", fullscreen: true },
  { label: "Windows title bar with caption buttons", query: "platform=win32" },
  { label: "Linux title bar", query: "platform=linux" },
  { label: "web app", query: "host=browser&platform=darwin" },
  // The desktop window is never narrower than 640 px.
  { label: "macOS title bar at the largest text size", query: "platform=darwin&font=20", widths: [640, 800, 1000, 1440], clickAt: 800 },
];

function fail(message: string, detail?: unknown): never {
  throw new Error(detail === undefined ? message : `${message}\n     ${JSON.stringify(detail)}`);
}

async function resize(cdp: Cdp, width: number): Promise<void> {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 400, deviceScaleFactor: 1, mobile: false });
  await frames(cdp, 2);
}

async function measureState(cdp: Cdp, state: string): Promise<HeaderMeasure | null> {
  await evaluate(cdp, `window.__paneChrome.header.show(${JSON.stringify(state)})`);
  await frames(cdp, 2);
  return await evaluate<HeaderMeasure | null>(cdp, HEADER_MEASURE);
}

const presses = (cdp: Cdp) => evaluate<{ restarts: number; helpOpens: number }>(
  cdp,
  "({ restarts: window.__paneChrome.header.restarts, helpOpens: window.__paneChrome.header.helpOpens })",
);

const center = (box: { left: number; right: number; top: number; bottom: number }) => ({ x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 });

/** Text sizes the sheet is checked at, set one after another as FONT+ and FONT- do. */
const SHEET_FONT_SIZES = [12, 13, 16, 11];

/** The open prompt's and the sheet's left and right edges, in px. */
const SHEET_EDGES = `(() => {
  const prompt = document.querySelector('[data-gloom-role="header-command-prompt"]')?.getBoundingClientRect();
  const sheet = document.querySelector('[data-gloom-role="command-bar-panel"]')?.getBoundingClientRect();
  return prompt && sheet ? { prompt: [prompt.left, prompt.right], sheet: [sheet.left, sheet.right] } : null;
})()`;

/** The open prompt's text and caret. */
const PROMPT_FIELD = `(() => {
  const field = document.querySelector('[data-gloom-role="header-command-prompt"] input');
  return field && document.activeElement === field ? { value: field.value, caret: field.selectionStart } : null;
})()`;

/** Real typing: a key down with its text and a key up per character, with no frame between keys, as a fast typist sends them. */
async function typeKeys(cdp: Cdp, text: string): Promise<void> {
  for (const char of text) {
    const code = char === " " ? "Space" : `Key${char.toUpperCase()}`;
    const keyCode = char.toUpperCase().charCodeAt(0);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, code, text: char, windowsVirtualKeyCode: keyCode });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: char, code, windowsVirtualKeyCode: keyCode });
  }
  await frames(cdp, 2);
}

/** Home, as the field's own key: Chrome on a Mac moves the caret for it only when told to. */
async function pressHome(cdp: Cdp): Promise<void> {
  const home = { key: "Home", code: "Home", windowsVirtualKeyCode: 36 };
  await cdp.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    ...home,
    ...(process.platform === "darwin" ? { commands: ["moveToBeginningOfLine"] } : {}),
  });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...home });
  await frames(cdp, 2);
}

const promptCaretStep: HeaderStep = {
  name: "top bar (macOS title bar): the command bar types at the caret after Home, and Ctrl+W and Ctrl+U cut at the caret",
  scenario: "header&platform=darwin",
  async run(cdp) {
    const expectPrompt = async (after: string, value: string, caret: number) => {
      const field = await waitFor<{ value: string; caret: number } | null>(
        cdp,
        `(() => { const field = ${PROMPT_FIELD}; return field && field.value === ${JSON.stringify(value)} && field.caret === ${caret} ? field : null; })()`,
        1_000,
      );
      if (!field) fail(`after ${after} the prompt should read ${JSON.stringify(value)} with the caret at ${caret}`, await evaluate(cdp, PROMPT_FIELD));
    };
    try {
      await evaluate(cdp, "window.__paneChrome.header.commandBar(true)");
      if (!await waitFor(cdp, PROMPT_FIELD)) fail("the open command bar's prompt has no focused field");
      await typeKeys(cdp, "msft");
      await expectPrompt("typing msft", "msft", 4);
      await pressHome(cdp);
      await typeKeys(cdp, "zz aapl ");
      await expectPrompt("Home and typing", "zz aapl msft", 8);
      await pressKey(cdp, "w", ["ctrl"]);
      await expectPrompt("Ctrl+W", "zz msft", 3);
      await pressKey(cdp, "u", ["ctrl"]);
      await expectPrompt("Ctrl+U", "msft", 0);
      await typeKeys(cdp, "x");
      await expectPrompt("Ctrl+U and typing", "xmsft", 1);
    } finally {
      await evaluate(cdp, "window.__paneChrome.header.commandBar(false)");
    }
  },
};

export const headerSteps: HeaderStep[] = [...MODES.flatMap(({ label, query, fullscreen, widths = WIDTHS, clickAt = widths[0]! }): HeaderStep[] => [
  {
    name: `top bar (${label}): every update state fits beside Help and the market summary from ${widths[0]} to ${widths.at(-1)} px, the command bar closed and open`,
    scenario: `header&${query}`,
    async run(cdp) {
      const problems: string[] = [];
      try {
        if (fullscreen) await evaluate(cdp, "window.__paneChrome.header.fullscreen(true)");
        for (const width of widths) {
          await resize(cdp, width);
          for (const open of [false, true]) {
            await evaluate(cdp, `window.__paneChrome.header.commandBar(${open})`);
            for (const state of Object.keys(HEADER_UPDATE_STATES)) {
              const measure = await measureState(cdp, state);
              for (const failure of headerFailures(measure)) problems.push(`${width} px, ${state}${open ? ", command bar open" : ""}: ${failure}`);
            }
          }
        }
      } finally {
        await cdp.send("Emulation.setDeviceMetricsOverride", { ...RESTORE, deviceScaleFactor: 1, mobile: false });
      }
      if (problems.length > 0) fail(`${problems.length} layouts of the top bar overlap or cut:\n     ${problems.slice(0, 12).join("\n     ")}`);
    },
  },
  {
    name: `top bar (${label}): the command bar's sheet hangs under its prompt edge to edge at text sizes ${SHEET_FONT_SIZES.join(", ")} px`,
    scenario: `header&${query}`,
    async run(cdp) {
      const problems: string[] = [];
      try {
        if (fullscreen) await evaluate(cdp, "window.__paneChrome.header.fullscreen(true)");
        await evaluate(cdp, "window.__paneChrome.header.show('none')");
        for (const width of [widths[0]!, widths.at(-1)!]) {
          await resize(cdp, width);
          for (const size of SHEET_FONT_SIZES) {
            await evaluate(cdp, `window.__paneChrome.header.commandBar(false); window.__paneChrome.header.fontSize(${size})`);
            await frames(cdp, 2);
            await evaluate(cdp, "window.__paneChrome.header.commandBar(true)");
            await frames(cdp, 2);
            const edges = await evaluate<{ prompt: [number, number]; sheet: [number, number] } | null>(cdp, SHEET_EDGES);
            if (!edges) {
              problems.push(`${width} px, ${size} px text: no open prompt or sheet`);
            } else if (Math.abs(edges.prompt[0] - edges.sheet[0]) > 0.5 || Math.abs(edges.prompt[1] - edges.sheet[1]) > 0.5) {
              const px = ([left, right]: [number, number]) => `${left.toFixed(2)}-${right.toFixed(2)}`;
              problems.push(`${width} px, ${size} px text: the prompt spans ${px(edges.prompt)} and the sheet ${px(edges.sheet)}`);
            }
          }
        }
      } finally {
        await evaluate(cdp, "window.__paneChrome.header.commandBar(false)");
        await cdp.send("Emulation.setDeviceMetricsOverride", { ...RESTORE, deviceScaleFactor: 1, mobile: false });
      }
      if (problems.length > 0) fail(`the command bar's sheet is off its prompt in ${problems.length} layouts:\n     ${problems.slice(0, 12).join("\n     ")}`);
    },
  },
  {
    name: `top bar (${label}): at ${clickAt} px a click on Restart restarts and a click on Help opens Help`,
    scenario: `header&${query}`,
    async run(cdp) {
      try {
        if (fullscreen) await evaluate(cdp, "window.__paneChrome.header.fullscreen(true)");
        await resize(cdp, clickAt);
        const measure = await measureState(cdp, "ready");
        const restart = headerControl(measure, "Restart") ?? fail("no Restart button in the top bar", measure?.items.map((item) => item.name));
        const help = headerControl(measure, "Open Help") ?? fail("no Help button in the top bar", measure?.items.map((item) => item.name));
        await click(cdp, center(restart));
        const afterRestart = await presses(cdp);
        if (afterRestart.restarts !== 1 || afterRestart.helpOpens !== 0) fail("a click on Restart did not restart, and only restart", afterRestart);
        await click(cdp, center(help));
        const afterHelp = await presses(cdp);
        if (afterHelp.restarts !== 1 || afterHelp.helpOpens !== 1) fail("a click on Help did not open Help, and only Help", afterHelp);
      } finally {
        await cdp.send("Emulation.setDeviceMetricsOverride", { ...RESTORE, deviceScaleFactor: 1, mobile: false });
      }
    },
  },
]), promptCaretStep];
