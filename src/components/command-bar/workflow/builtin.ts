import { layoutDisplayName } from "../../../i18n/workspace-names";
import type { AppState } from "../../../state/app/context";
import type { TickerRecord } from "../../../types/ticker";
import {
  buildSetPortfolioPositionWorkflow,
  openedListingMeta,
} from "./portfolio-position";
import type { CommandBarFieldOption, CommandBarWorkflowField, CommandBarWorkflowRoute } from "./types";
import { buildCommandBarWorkflowRoute } from "./route-builder";
import { teamPrefix } from "../../../team/model";
import { teamStore } from "../../../team/store";

/** Where a new collection lives: me, or one of my teams. */
function ownerField(): { field: CommandBarWorkflowField; value: string } | null {
  const snapshot = teamStore.getSnapshot();
  if (snapshot.teams.length === 0) return null;
  const options: CommandBarFieldOption[] = [
    { label: "Me", value: "user", description: "Only you see it" },
    ...snapshot.teams.map((team) => ({
      label: `${teamPrefix(team)} ${team.name}`,
      value: `team:${team.id}`,
      description: "Every member sees and edits it",
    })),
  ];
  const defaultTeamId = teamStore.getDefaultTeamId();
  return {
    field: { id: "owner", label: "Owner", type: "select", options, required: true },
    value: defaultTeamId ? `team:${defaultTeamId}` : "user",
  };
}

export function parseOwnerValue(value: unknown): { kind: "user" } | { kind: "team"; teamId: string } {
  return typeof value === "string" && value.startsWith("team:")
    ? { kind: "team", teamId: value.slice("team:".length) }
    : { kind: "user" };
}

/** Set Portfolio Position on a portfolio and listing, or null with no manual portfolio to set it in. */
export function buildSetPortfolioPositionRoute(
  config: AppState["config"],
  options: { activeCollectionId: string | null; activeTicker: TickerRecord | null; activeQuoteCurrency?: string | null },
): CommandBarWorkflowRoute | null {
  const workflow = buildSetPortfolioPositionWorkflow(config, options);
  if (!workflow) return null;
  return buildCommandBarWorkflowRoute({
    workflowId: "builtin:set-portfolio-position",
    title: "Set Portfolio Position",
    fields: workflow.fields,
    values: workflow.values,
    submitLabel: "Save Position",
    pendingLabel: workflow.pendingLabel,
    payload: { kind: "builtin", actionId: "set-portfolio-position" },
    payloadMeta: openedListingMeta(workflow.listingKey, options.activeTicker, undefined, "saved"),
  });
}

type BrokerWorkflowBuilder = (
  title: string,
  subtitle: string | undefined,
  submitLabel: string,
) => CommandBarWorkflowRoute;

/**
 * New Layout, or Rename Layout for the saved layout at `layoutIndex` with its
 * name filled in to edit. The menus and the bar rename the active layout; the
 * layout gallery renames the one picked in it.
 */
export function buildLayoutNameWorkflowRoute(
  actionId: "new-layout" | "rename-layout",
  layouts: AppState["config"]["layouts"],
  layoutIndex: number,
): CommandBarWorkflowRoute {
  const renaming = actionId === "rename-layout";
  const current = renaming ? layouts[layoutIndex] : undefined;
  const currentName = current ? layoutDisplayName(current, layouts) : "";
  return buildCommandBarWorkflowRoute({
    workflowId: `builtin:${actionId}`,
    title: renaming ? "Rename Layout" : "New Layout",
    fields: [{
      id: "name",
      label: "Layout Name",
      type: "text",
      placeholder: "Trading, Research, Overview",
      required: true,
    }],
    values: { name: currentName },
    submitLabel: renaming ? "Rename Layout" : "Create Layout",
    pendingLabel: renaming ? "Renaming layout…" : "Creating layout…",
    payload: { kind: "builtin", actionId },
    ...(renaming ? { payloadMeta: { layoutIndex, layoutName: currentName } } : {}),
  });
}

export type BuiltInWorkflowRouteResult =
  | { kind: "route"; route: CommandBarWorkflowRoute }
  | { kind: "notice"; message: string }
  | { kind: "none" };

export function buildBuiltInWorkflowRoute(options: {
  actionId: string;
  activeCollectionId: string | null;
  activeTicker: TickerRecord | null;
  /** The active ticker's quote currency, when its quote is loaded. */
  activeQuoteCurrency?: string | null;
  buildBrokerWorkflow: BrokerWorkflowBuilder;
  config: AppState["config"];
}): BuiltInWorkflowRouteResult {
  const {
    actionId,
    activeCollectionId,
    activeTicker,
    activeQuoteCurrency,
    buildBrokerWorkflow,
    config,
  } = options;

  switch (actionId) {
    case "new-watchlist": {
      const owner = ownerField();
      return {
        kind: "route",
        route: buildCommandBarWorkflowRoute({
          workflowId: "builtin:new-watchlist",
          title: "New Watchlist",
          fields: [
            ...(owner ? [owner.field] : []),
            {
              id: "name",
              label: "Watchlist Name",
              type: "text",
              placeholder: "My Watchlist",
              required: true,
            },
          ],
          values: { name: "", ...(owner ? { owner: owner.value } : {}) },
          submitLabel: "Create Watchlist",
          pendingLabel: "Creating watchlist…",
          payload: { kind: "builtin", actionId },
        }),
      };
    }

    case "new-layout":
    case "rename-layout":
      return {
        kind: "route",
        route: buildLayoutNameWorkflowRoute(actionId, config.layouts, config.activeLayoutIndex),
      };

    case "new-portfolio": {
      const route = buildBrokerWorkflow(
        "New Portfolio",
        "Choose a source for the new portfolio.",
        "Create Portfolio",
      );
      // A paper portfolio can belong to a team; broker portfolios never do.
      const owner = ownerField();
      if (owner && route.kind === "workflow") {
        const nameIndex = route.fields.findIndex((field) => field.id === "name");
        const field: CommandBarWorkflowField = { ...owner.field, dependsOn: [{ key: "source", value: "manual" }] };
        route.fields.splice(nameIndex >= 0 ? nameIndex : route.fields.length, 0, field);
        route.values.owner = owner.value;
      }
      // A paper portfolio totals in the base currency, or in the one typed, as `portfolio create --currency` makes it;
      // a broker's comes from its account.
      if (route.kind === "workflow") {
        const nameIndex = route.fields.findIndex((field) => field.id === "name");
        route.fields.splice(nameIndex >= 0 ? nameIndex + 1 : route.fields.length, 0, {
          id: "currency",
          label: "Currency",
          type: "text",
          // What a blank field saves.
          placeholder: config.baseCurrency,
          description: "What its totals convert into. Blank is the base currency.",
          required: false,
          dependsOn: [{ key: "source", value: "manual" }],
        });
        route.values.currency = "";
      }
      return { kind: "route", route };
    }

    case "set-portfolio-position": {
      const route = buildSetPortfolioPositionRoute(config, { activeCollectionId, activeTicker, activeQuoteCurrency });
      return route ? { kind: "route", route } : { kind: "notice", message: "Create a manual portfolio first." };
    }

    default:
      return { kind: "none" };
  }
}
