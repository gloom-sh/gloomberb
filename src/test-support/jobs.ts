import type { CloudJobsBucket, CloudJobsPosting, CloudJobsSummaryPayload } from "../api-client/types";

/**
 * One company's hiring as the summary read returns it, invented: enough
 * seniority levels, functions, countries and pay bands that every section of
 * the company view runs past a short pane.
 */

const FUNCTIONS: Array<[string, string, number, number]> = [
  ["engineering", "Engineering", 2395, 758],
  ["data_ai", "Data & AI", 925, 350],
  ["customer", "Customer", 429, 202],
  ["sales", "Sales", 388, 301],
  ["consulting", "Consulting", 342, 290],
  ["operations", "Operations", 301, 260],
  ["finance", "Finance", 188, 170],
  ["people", "People", 140, 131],
  ["legal", "Legal", 72, 70],
];

const SENIORITY: Array<[string, string, number, number]> = [
  ["mid", "Mid", 4163, 1700],
  ["lead", "Lead / principal", 653, 300],
  ["manager", "Manager", 349, 200],
  ["intern", "Intern", 209, 40],
  ["senior", "Senior", 205, 120],
  ["entry", "Entry", 116, 60],
  ["executive", "Executive", 18, 12],
  ["director", "Director", 7, 5],
];

const COUNTRIES: Array<[string, string, number, number]> = [
  ["US", "United States", 1830, 900],
  ["IN", "India", 1210, 500],
  ["DE", "Germany", 402, 180],
  ["GB", "United Kingdom", 351, 160],
  ["FR", "France", 290, 120],
  ["CA", "Canada", 260, 130],
  ["BR", "Brazil", 220, 100],
  ["JP", "Japan", 198, 90],
  ["PL", "Poland", 180, 70],
  ["IE", "Ireland", 160, 80],
  ["AU", "Australia", 140, 60],
  ["ES", "Spain", 120, 50],
  ["IT", "Italy", 101, 40],
  ["NL", "Netherlands", 50, 30],
  ["SG", "Singapore", 38, 20],
];

function buckets(rows: Array<[string, string, number, number]>, total: number): CloudJobsBucket[] {
  return rows.map(([id, label, count, previous]) => ({ id, label, count, share: count / total, previous }));
}

function posting(index: number): CloudJobsPosting {
  const [functionId, functionLabel] = FUNCTIONS[index % FUNCTIONS.length]!;
  const [, country] = COUNTRIES[index % COUNTRIES.length]!;
  return {
    id: 1000 + index,
    title: `${functionLabel} role ${index + 1}`,
    function: functionId,
    seniority: SENIORITY[index % SENIORITY.length]![1],
    location: country,
    country: COUNTRIES[index % COUNTRIES.length]![0],
    remote: index % 9 === 0,
    postedAt: `2026-11-${String(28 - (index % 27)).padStart(2, "0")}`,
    postedPrecision: "exact",
    firstSeenAt: "2026-11-01T00:00:00.000Z",
    url: null,
    salaryMin: index % 3 === 0 ? 90_000 + index * 1000 : null,
    salaryMax: index % 3 === 0 ? 140_000 + index * 1000 : null,
    salaryCurrency: index % 3 === 0 ? "USD" : null,
    salaryPeriod: index % 3 === 0 ? "year" : null,
    tags: [],
  };
}

export function createTestJobsSummary(overrides: Partial<CloudJobsSummaryPayload> = {}): CloudJobsSummaryPayload {
  const open = SENIORITY.reduce((sum, [, , count]) => sum + count, 0);
  const days = 44;
  const series = Array.from({ length: days }, (_, index) => {
    const day = new Date(Date.UTC(2026, 9, 17 + index)).toISOString().slice(0, 10);
    const ramp = index < 24 ? 2300 + index * 40 : index < 35 ? 3600 : 5700;
    return { day, open: index === days - 1 ? open : ramp, new: index === 0 ? null : 60, closed: 40 };
  });
  return {
    status: "ok",
    ticker: "ACME",
    companyName: "Acme Systems",
    coverage: {
      status: "covered",
      vendor: null,
      careersUrl: "https://careers.example.com",
      lastCollectedAt: "2026-11-29T06:00:00.000Z",
      firstObservedAt: "2026-10-17T06:00:00.000Z",
      daysObserved: days,
      employeeCount: 280_000,
    },
    openCount: open,
    openPerThousandEmployees: (open / 280_000) * 1000,
    new7d: 1057,
    new30d: 3600,
    closed30d: 205,
    change30d: { count: 3395, percent: 146 },
    change90d: null,
    datesReliable: true,
    posted30d: 3600,
    remoteShare: 0.018,
    evergreenCount: 166,
    evergreenShare: 0.029,
    contractShare: 0,
    medianAgeDays: 13,
    series,
    functions: buckets(FUNCTIONS, open),
    countries: buckets(COUNTRIES, open),
    seniority: buckets(SENIORITY, open),
    tags: [
      { id: "cloud", label: "Cloud", count: 5084, share: 0.89, previous: null },
      { id: "ai_ml", label: "AI / ML", count: 5013, share: 0.88, previous: null },
      { id: "security", label: "Security", count: 282, share: 0.05, previous: null },
    ],
    salary: {
      count: 1210,
      currency: "USD",
      period: "year",
      medianMin: 98_000,
      medianMax: 172_000,
      byFunction: FUNCTIONS.map(([id, label, count], index) => ({
        id, label, count: Math.round(count / 4), medianMin: 80_000 + index * 6000, medianMax: 150_000 + index * 7000,
      })),
    },
    recent: Array.from({ length: 40 }, (_, index) => posting(index)),
    ...overrides,
  };
}
