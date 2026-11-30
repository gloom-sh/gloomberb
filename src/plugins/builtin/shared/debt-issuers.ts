/**
 * Listed companies whose debt another entity issues than the one their shares
 * trade as, usually an operating subsidiary or a holding company: what their
 * CDS references (CDS) and what their bonds print under (TRACE). Neither tape
 * names the listed parent, so its name would match no trade. Every name here
 * matches the entity's own spellings on those tapes.
 */
const DEBT_ISSUING_ENTITIES: Readonly<Record<string, string>> = {
  CHTR: "CCO Holdings, LLC",
  GNW: "Genworth Holdings, Inc.",
  HLT: "Hilton Domestic Operating Company Inc.",
  HRB: "Block Financial LLC",
  HTZ: "The Hertz Corporation",
  IHRT: "iHeartCommunications, Inc.",
  MPW: "MPT Operating Partnership, LP",
  NCLH: "NCL Corporation Ltd.",
  NXST: "Nexstar Media Inc.",
  OMF: "OneMain Finance Corporation",
  // Optimum Communications (Altice USA until 2025) issues its debt through its operating subsidiary.
  OPTU: "CSC Holdings, LLC",
  ATUS: "CSC Holdings, LLC",
  PARA: "Paramount Global",
  PSKY: "Paramount Global",
  SIRI: "Sirius XM Radio LLC",
  TMUS: "T-Mobile USA, Inc.",
};

/** The entity a ticker's debt is issued by, when it is not the listed company: `OPTU` is `CSC Holdings, LLC`. */
export function debtIssuingEntity(symbol: string): string | null {
  return DEBT_ISSUING_ENTITIES[symbol.trim().toUpperCase()] ?? null;
}
