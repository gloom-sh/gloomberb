import { tf } from "../../../i18n";
import type { ProLock } from "../shared/pro-lock-note";

/** What the Pro card says over research the service keeps for Gloom Pro, and the ids its two forms are counted under. */
export interface ResearchWall {
  /** The Pro wall's id, for a signed-in reader. */
  placement: string;
  /** The same card's id for a signed-out reader. */
  signInPlacement: string;
  /** What signing in and upgrading is for, finishing "Sign in to ...". */
  action: string;
  title: string;
  /** What the function holds. */
  message: string;
  /** Names the sample every reader can open, where the function has one. */
  lock?: ProLock;
}

interface WallCopy {
  id: string;
  action: string;
  title: string;
  message: string;
  /** The command that opens the function's sample. */
  sample?: string;
}

const KPIS: WallCopy = {
  id: "kpis", sample: "KPIS NVDA",
  action: "view company KPIs",
  title: "Company KPIs are part of Gloom Cloud Pro.",
  message: "The operating figures a company reports beyond its statements, period by period, each with its quote and source.",
};
const GUIDE: WallCopy = {
  id: "guide", sample: "GUIDE NVDA",
  action: "view company guidance",
  title: "Company guidance is part of Gloom Cloud Pro.",
  message: "The ranges management guided to, each raise and cut, and how the actual result compared, each with its quote and source.",
};
const REVENUE: WallCopy = {
  id: "seg", sample: "SEG NVDA",
  action: "view the revenue breakdown",
  title: "Revenue breakdowns are part of Gloom Cloud Pro.",
  message: "Reported revenue by product, segment and region, quarter by quarter, from the company's own filings.",
};
const HIRING: WallCopy = {
  id: "hire", sample: "HIRE NVDA",
  action: "view hiring momentum",
  title: "Hiring momentum is part of Gloom Cloud Pro.",
  message: "Open roles week by week, what was added and removed, the mix of roles and places, and how peers compare.",
};
const APPS: WallCopy = {
  id: "apps", sample: "APPS",
  action: "view app attention",
  title: "App attention is part of Gloom Cloud Pro.",
  message: "A company's app store ranks by country, how fast they move, and how its ratings drift.",
};

/** By the pane's type, the nested view's or the research tab's id (`PaneSurfaceContext`). */
const COPY: Record<string, WallCopy> = {
  "company-kpis": KPIS,
  "company-guidance": GUIDE,
  "revenue-breakdown": REVENUE,
  revenue: REVENUE,
  hiring: HIRING,
  "hiring-momentum": HIRING,
  apps: APPS,
  "app-attention": APPS,
  "credit-documents": {
    id: "crdoc", sample: "CRDOC NVDA",
    action: "view credit documents",
    title: "Credit documents are part of Gloom Cloud Pro.",
    message: "Capital structure, covenants with their headroom, maturities and amendments, read from a company's credit agreements.",
  },
  "debt-maturities": {
    id: "ddis", sample: "DDIS NVDA",
    action: "view debt maturities",
    title: "Debt maturities are part of Gloom Cloud Pro.",
    message: "How much debt falls due in each coming year, how that schedule changed between filings, and the interest paid on it.",
  },
  cds: {
    id: "cds", sample: "CDS NVDA",
    action: "view credit default swaps",
    title: "Single-name CDS is part of Gloom Cloud Pro.",
    message: "A company's 5-year CDS spread with its daily history and the trades behind it, from public swap reports.",
  },
  "cdx-board": {
    id: "cdx",
    action: "view index and sovereign CDS",
    title: "Index and sovereign CDS are part of Gloom Cloud Pro.",
    message: "CDX, iTraxx and sovereign CDS levels with their moves and history, from public swap reports.",
  },
  catalysts: {
    id: "catl", sample: "CATL",
    action: "view catalysts",
    title: "Catalysts are part of Gloom Cloud Pro.",
    message: "Regulatory, clinical, legal and trade-policy dates for each company, with the source and every revision.",
  },
  litigation: {
    id: "liti",
    action: "view company litigation",
    title: "Company litigation is part of Gloom Cloud Pro.",
    message: "A company's court cases, enforcement actions and antitrust dockets, each with its dates and source.",
  },
  "supply-chain": {
    id: "splc", sample: "SPLC NVDA",
    action: "view supply chain disclosures",
    title: "Supply chains are part of Gloom Cloud Pro.",
    message: "A company's suppliers, customers and partners, with the share of sales where one is stated and the source of each link.",
  },
  exposure: {
    id: "expo",
    action: "analyze exposures",
    title: "Exposure analysis is part of Gloom Cloud Pro.",
    message: "How a scenario reaches your holdings through where they sell, who supplies them and who buys from them, with the evidence.",
  },
  gpu: {
    id: "gpu", sample: "GPU",
    action: "browse GPU rental prices",
    title: "Full GPU rental prices are part of Gloom Cloud Pro.",
    message: "List, spot and commitment prices from each provider, with their history and every change.",
  },
  power: {
    id: "power", sample: "POWER",
    action: "view power and interconnection data",
    title: "Full power data is part of Gloom Cloud Pro.",
    message: "Interconnection queues, project outcomes, datacenter loads, utility exposure and generating capacity, with the source of each.",
  },
  awards: {
    id: "awards", sample: "AWARDS",
    action: "view government awards",
    title: "Government awards are part of Gloom Cloud Pro.",
    message: "Government contracts won by listed companies, by agency, beside the company's revenue.",
  },
  "store-footprints": {
    id: "stores", sample: "STORES",
    action: "view store footprints",
    title: "Store footprints are part of Gloom Cloud Pro.",
    message: "Store counts by brand, recent openings and closures, ratings, and each branch.",
  },
  "alt-kpis": {
    id: "akpi", sample: "AKPI",
    action: "view operational KPIs",
    title: "Operational KPIs are part of Gloom Cloud Pro.",
    message: "Monthly same-store sales, unit deliveries and other operating series, read as they are published.",
  },
  buybacks: {
    id: "buybacks",
    action: "view share buybacks",
    title: "Share buybacks are part of Gloom Cloud Pro.",
    message: "A Hong Kong listing's buybacks day by day, how much of its mandate is used, and what it paid.",
  },
};

/** For a pane that reads Pro research and has no words of its own here, such as an installed plugin's. */
const OTHER: WallCopy = {
  id: "other",
  action: "open this research",
  title: "This research is part of Gloom Cloud Pro.",
  message: "Gloom Cloud Pro opens Gloom's company research for every company it covers.",
};

function researchWall({ id, sample, ...copy }: WallCopy): ResearchWall {
  return {
    ...copy,
    placement: `research-${id}-wall`,
    signInPlacement: `research-${id}-signin`,
    ...(sample ? {
      lock: {
        token: sample.split(" ")[0]!, does: copy.message, shows: "it" as const,
        free: [{ text: () => sample, wall: () => tf("{command}, as a sample", { command: sample }) }],
      },
    } : {}),
  };
}

// Built once: a wall asks about its lock again whenever it is given another.
const WALLS = new Map(Object.entries(COPY).map(([surface, copy]) => [surface, researchWall(copy)]));
const OTHER_WALL = researchWall(OTHER);

/** The card for the function a refused read belongs to. */
export function researchWallFor(surface: string | null): ResearchWall {
  return knownResearchWall(surface) ?? OTHER_WALL;
}

/**
 * What a signed-out reader is asked for where a wall stands: Pro where the function is kept for it, however its
 * pane words the wall, because an account alone opens nothing more there. Anywhere else a free account.
 */
export function signedOutAsk(surface: string | null, wall: { pro?: boolean; placement: string; needsVerification?: boolean }): { pro: boolean; signUp: "Sign up free" | "Review Pro" } {
  const pro = !!wall.pro || (!wall.needsVerification && knownResearchWall(surface) !== null);
  return { pro, signUp: pro || wall.placement === "flow-signin" ? "Review Pro" : "Sign up free" };
}

/** The card for a function known to be Pro, or null for any other pane. */
export function knownResearchWall(surface: string | null): ResearchWall | null {
  return (surface !== null && WALLS.get(surface)) || null;
}
