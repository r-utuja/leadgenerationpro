// Research links for a project lead: ready-made searches the team opens in their own browser
// to find the right people and public evidence. Nothing is fetched or scraped by the app, no
// paid data service is used, and LinkedIn is only opened as a normal search page (which needs
// the user's own sign-in). Results still need human judgement before outreach.
import { safeUrl, type Lead } from "./leadgen.ts";
import { registrableDomain } from "./dedupe.ts";

export type ResearchLink = { kind: "people" | "need" | "setup" | "capability" | "exports" | "posts"; label: string; why: string; url: string };

const google = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;
const quoted = (s: string) => `"${s.replace(/"/g, "").trim().slice(0, 120)}"`;
// Roles a buying team usually holds; used for people searches.
export const buyerRoles = ["procurement", "sourcing", "\"supply chain\"", "\"category manager\"", "purchasing", "\"strategic sourcing\""];

/**
 * Searches for one lead. A lead outside the project's home country is treated as a possible
 * overseas buyer or partner; a lead in the home country as a possible supplier.
 */
export function researchLinks(lead: Lead, home = "IN"): ResearchLink[] {
  const name = lead.name.trim();
  if (!name) return [];
  const p = lead.project;
  const country = (p?.country || "").toUpperCase();
  const city = p?.city || p?.locality || "";
  const domain = registrableDomain(lead.website);
  const n = quoted(name);
  if (country && country !== home.toUpperCase()) {
    return [
      { kind: "people", label: "Procurement people (web)", why: "Public LinkedIn profiles of buyers, sourcing and supply-chain staff at this company.", url: google(`site:linkedin.com/in ${n} (${buyerRoles.join(" OR ")})`) },
      { kind: "people", label: "Procurement people (LinkedIn)", why: "The same search inside LinkedIn (uses your own LinkedIn sign-in).", url: `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${name} procurement sourcing`)}` },
      { kind: "need", label: "Sourcing-need signals", why: "Public pages where the company talks about Indian suppliers, new or alternative suppliers, RFQs or tenders.", url: google(`${n} ("Indian suppliers" OR "sourcing from India" OR "supplier diversification" OR "China plus one" OR "new suppliers" OR RFQ OR tender)`) },
      { kind: "setup", label: "India sourcing set-up", why: "Signs of an India sourcing office, buying team or supplier-development unit.", url: google(`${n} India ("sourcing office" OR "international procurement office" OR "supplier development" OR "procurement centre" OR "buying office")`) },
      { kind: "posts", label: "LinkedIn posts", why: "Recent posts mentioning the company with sourcing or India (uses your own LinkedIn sign-in).", url: `https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(`${name} sourcing India`)}` },
    ];
  }
  return [
    { kind: "capability", label: "Capabilities & certifications", why: "Evidence of processes, machines, capacity and certifications (ISO 9001, IATF 16949, AS9100).", url: google(`${n}${city ? ` ${city}` : ""} (ISO 9001 OR "IATF 16949" OR AS9100 OR capacity OR machines OR "in-house")`) },
    ...(domain && safeUrl(lead.website)
      ? [{ kind: "capability" as const, label: "Products on their website", why: "Product and infrastructure pages on the supplier's own site.", url: google(`site:${domain} (products OR capabilities OR infrastructure OR quality)`) }]
      : []),
    { kind: "exports", label: "Export track record", why: "Signs the supplier already ships to overseas customers.", url: google(`${n} (export OR exporter) (USA OR Europe OR UAE OR Germany OR "United Kingdom")`) },
    { kind: "people", label: "Owner / sales contacts (web)", why: "Public LinkedIn profiles of the owner, directors or sales heads.", url: google(`site:linkedin.com/in ${n} (director OR owner OR founder OR "sales head" OR "business development")`) },
  ];
}
