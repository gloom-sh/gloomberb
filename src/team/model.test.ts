import { describe, expect, test } from "bun:test";
import type { TeamNotification } from "../api-client";
import { restingFieldId, sectionFieldIds } from "../plugins/builtin/cloud/team/pane-model";
import {
  canInviteToTeam,
  canManageTeam,
  countTeamUpdates,
  deriveTeamShortName,
  describeExpiry,
  describeTeamNotification,
  findTeam,
  normalizeTeamChannelName,
  normalizeTeamShortName,
  sortTeamChannels,
  teamChannelId,
  teamIdFromChannelId,
} from "./model";
import { parseTeamPrivateName, teamNameKey, teamNameProblem, teamNameValue } from "./names";
import { createTestTeam, createTestTeamCard } from "./test-fixture";


describe("roles", () => {
  test("owners and admins manage; members invite only when allowed", () => {
    expect(canManageTeam("owner")).toBe(true);
    expect(canManageTeam("admin")).toBe(true);
    expect(canManageTeam("member")).toBe(false);
    expect(canInviteToTeam(createTestTeam({ role: "member" }))).toBe(false);
    expect(canInviteToTeam(createTestTeam({ role: "member", allowMemberInvites: true }))).toBe(true);
    expect(canInviteToTeam(createTestTeam({ role: "admin" }))).toBe(true);
  });
});

describe("findTeam", () => {
  const teams = [
    createTestTeam({ id: "a", name: "Macro Desk", shortName: "MD", slug: "macro-desk-1" }),
    createTestTeam({ id: "b", name: "Rates", shortName: "RT", slug: "rates-2" }),
    createTestTeam({ id: "c", name: "Rates Desk", shortName: "RD", slug: "rates-desk-3" }),
  ];

  test("matches id, short name, slug, and name exactly, ignoring case and markers", () => {
    expect(findTeam(teams, "a")?.id).toBe("a");
    expect(findTeam(teams, "md")?.id).toBe("a");
    expect(findTeam(teams, "MD·")?.id).toBe("a");
    expect(findTeam(teams, "#rates-2")?.id).toBe("b");
    expect(findTeam(teams, "rates desk")?.id).toBe("c");
  });

  test("exact wins over prefix and ambiguous prefixes return nothing", () => {
    expect(findTeam(teams, "rates")?.id).toBe("b");
    expect(findTeam(teams, "rat")).toBeNull();
    expect(findTeam(teams, "mac")?.id).toBe("a");
    expect(findTeam(teams, "")).toBeNull();
    expect(findTeam(teams, "nothing")).toBeNull();
  });
});

describe("notifications", () => {
  const base = { id: "n1", channelId: "team:org-1", createdAt: "2026-09-14T12:00:00.000Z" };
  const teamCard = createTestTeamCard();

  test("describes each kind for a toast", () => {
    const invite: TeamNotification = {
      ...base,
      type: "team-invite",
      data: {
        kind: "team-invite",
        team: teamCard,
        invitationId: "inv-1",
        expiresAt: "2026-09-21T12:00:00.000Z",
        inviter: { id: "u1", username: "ada", displayName: "Ada" },
      },
    };
    expect(describeTeamNotification(invite)).toEqual({
      title: "MD· Macro Desk",
      body: "@ada invited you to Macro Desk. Run TEAM to accept.",
    });

    const joined: TeamNotification = {
      ...base,
      id: "n2",
      type: "team-joined",
      data: { kind: "team-joined", team: teamCard, member: { id: "u2", username: null, displayName: "Bob Jones" } },
    };
    expect(describeTeamNotification(joined).body).toBe("Bob Jones joined Macro Desk.");

    const layout: TeamNotification = {
      ...base,
      id: "n3",
      type: "layout-updated",
      data: {
        kind: "layout-updated",
        team: teamCard,
        layoutId: "l1",
        layoutName: "Morning",
        revision: 4,
        author: { id: "u1", username: "ada", displayName: "Ada" },
      },
    };
    expect(describeTeamNotification(layout).body).toBe("Ada updated the layout Morning.");
    expect(countTeamUpdates([invite, joined, layout])).toEqual(new Map([["org-1", 3]]));
  });
});

describe("team channels and names", () => {
  test("channel ids carry the team id, with or without a channel name", () => {
    expect(teamChannelId("org-1")).toBe("team:org-1");
    expect(teamChannelId("org-1", "general")).toBe("team:org-1");
    expect(teamChannelId("org-1", "trades")).toBe("team:org-1:trades");
    expect(teamIdFromChannelId("team:org-1:trades")).toBe("org-1");
    expect(teamIdFromChannelId("team:org-1")).toBe("org-1");
    expect(teamIdFromChannelId("everyone")).toBeNull();
    expect(teamIdFromChannelId("team:")).toBeNull();
  });

  test("#general leads, the rest sort by name", () => {
    const sorted = sortTeamChannels([
      { id: "team:o:zeta", name: "zeta" },
      { id: "team:o:alpha", name: "alpha" },
      { id: "team:o", name: "general" },
    ]);
    expect(sorted.map((channel) => channel.name)).toEqual(["general", "alpha", "zeta"]);
  });

  test("channel names normalize the way the server keeps them", () => {
    expect(normalizeTeamChannelName("Earnings Season")).toBe("earnings-season");
    expect(normalizeTeamChannelName("#Trades")).toBe("trades");
    expect(normalizeTeamChannelName("!!!")).toBe("");
  });

  test("short names derive like the server: initials or the first three letters", () => {
    expect(deriveTeamShortName("Macro Desk")).toBe("MD");
    expect(deriveTeamShortName("Options")).toBe("OPT");
    expect(deriveTeamShortName("a b c d e")).toBe("ABCD");
    expect(deriveTeamShortName("!!!")).toBe("TM");
    expect(deriveTeamShortName("研究部")).toBe("TM");
    expect(normalizeTeamShortName("m-d x1")).toBe("MDX1");
  });

  test("a private name saves as the server reads it: one key a name, comps as tickers", () => {
    const draft = { key: null, name: "  Acme   Robotics ", aliases: "Acme, Project Falcon; Acme Robotics", comps: "rok, $abb 6954:tse, ROK" };
    expect(teamNameProblem(draft, [])).toBeNull();
    const value = teamNameValue(draft);
    expect(value).toEqual({ name: "Acme Robotics", aliases: ["Acme", "Project Falcon"], comps: ["ROK", "ABB", "6954:TSE"] });
    expect(parseTeamPrivateName("acme-robotics", value)).toEqual({ key: "acme-robotics", ...value });
    // The key is what the plugin state route takes, and a second name of the same spelling gets its own.
    expect(teamNameKey("Société Générale PE (Fund IV)", [])).toBe("societe-generale-pe-fund-iv");
    expect(teamNameKey("Acme Robotics", ["acme-robotics"])).toBe("acme-robotics-2");
    expect(teamNameKey("基金", [])).toBe("name");
    expect(teamNameProblem({ ...draft, comps: "ROK, 12$" }, [])).toBe("Not a ticker: 12$.");
    expect(teamNameProblem(draft, [{ key: "acme", name: "acme robotics", aliases: [], comps: [] }])).toBe("Acme Robotics is already on the list.");
    // What another client wrote is read as far as it holds, never trusted.
    expect(parseTeamPrivateName("x", { name: "X", aliases: ["X", 4, " Y "], comps: ["nvda", "bad ticker", "NVDA"] }))
      .toEqual({ key: "x", name: "X", aliases: ["Y"], comps: ["NVDA"] });
    expect(parseTeamPrivateName("x", { aliases: [] })).toBeNull();
  });

  test("expiry reads as a short relative time", () => {
    const now = Date.parse("2026-09-15T12:00:00.000Z");
    expect(describeExpiry("2026-09-21T12:00:00.000Z", now)).toBe("in 6d");
    expect(describeExpiry("2026-09-15T20:00:00.000Z", now)).toBe("in 8h");
    expect(describeExpiry("2026-09-15T12:10:00.000Z", now)).toBe("in minutes");
    expect(describeExpiry("2026-09-14T12:00:00.000Z", now)).toBe("expired");
  });
});

test("the create form starts in Name even with invitation actions above it", () => {
  const ids = sectionFieldIds({
    section: "create",
    team: null,
    members: [],
    invitationIds: [],
    linkTokens: [],
    channelIds: [],
    selfUserId: null,
    receivedInvitationIds: ["pending"],
  });
  expect(restingFieldId(ids, true)).toBe("name");
  expect(restingFieldId(ids, false)).toBe("accept:pending");
});
