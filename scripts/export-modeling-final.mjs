// Builds the final Gloss modeling workbook from the leads of the app's modeling
// project (JSON dumped from /api/workspace) plus notable Indian models on Wikidata.
// Usage: node --experimental-strip-types scripts/export-modeling-final.mjs <leads.json>
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { xlsxBook } from "../lib/xlsx.ts";

const leads = JSON.parse(readFileSync(process.argv[2], "utf8"));

const kind = (name, industry) => {
  const n = name.toLowerCase();
  if (/\bcasting\b/.test(n) && !/model/.test(n)) return "Casting agency / director";
  if (/(academy|institute|class|training)/.test(n)) return "Modeling academy / institute";
  if (/(management|manager|mgmt)/.test(n) && !/model/.test(n)) return "Talent / artist management";
  if (/(studio|portfolio|shoot|photo)/.test(n) && !/(agency|management)/.test(n)) return "Modeling / photo studio";
  return "Modeling agency";
};
const pune = /pune|pimpri|chinchwad|hinjewadi|baner|kothrud|hadapsar|wakad/i;
const region = (l) => {
  const p = l.project;
  const t = `${p.city} ${p.address}`;
  if (p.region !== "MH" && !/maharashtra/i.test(p.region)) return "Rest of India";
  if (pune.test(t)) return "Pune";
  if (p.tier === "city" || /mumbai|thane|navi mumbai|panvel|kalyan|vasai|virar|bhayander/i.test(t)) return "Mumbai region";
  return "Rest of Maharashtra";
};
const order = { Pune: 0, "Mumbai region": 1, "Rest of Maharashtra": 2, "Rest of India": 3 };
const rows = leads
  .map((l) => {
    const p = l.project;
    const social = [l.creator?.instagramUrl, l.creator?.facebookUrl, l.creator?.linkedinUrl, l.creator?.youtubeUrl, l.creator?.tiktokUrl].filter(Boolean).join(", ");
    const area = region(l);
    return {
      area, state: area === "Rest of India" ? p.region : "Maharashtra", name: l.name, type: kind(l.name, l.industry), city: p.city, addr: p.address,
      phone: l.phone, email: l.email, web: l.website, social, lat: p.lat, lon: p.lon, source: p.sources.map((s) => s.name).join(" + "),
      status: p.delivery.status === "given" ? `Given (batch ${p.delivery.batch})` : "Available",
    };
  })
  .sort((a, b) => order[a.area] - order[b.area] || a.state.localeCompare(b.state) || a.city.localeCompare(b.city) || a.name.localeCompare(b.name));

const head = ["Name", "Type", "Region", "City", "State", "Address", "Phone", "Email", "Website", "Social links", "Latitude", "Longitude", "Source", "Delivery"];
const sheet = (rs) => [head, ...rs.map((r) => [r.name, r.type, r.area, r.city, r.state, r.addr, r.phone, r.email, r.web, r.social, r.lat, r.lon, r.source, r.status])];
const widths = [36, 26, 18, 20, 18, 40, 22, 28, 32, 36, 10, 10, 26, 16];

const q = `SELECT ?p ?pLabel ?ig ?site ?placeLabel WHERE { ?p wdt:P106 wd:Q4610556; wdt:P27 wd:Q668. OPTIONAL{?p wdt:P2003 ?ig} OPTIONAL{?p wdt:P856 ?site} OPTIONAL{?p wdt:P19 ?place} SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } }`;
let models = [];
try {
  const res = await fetch("https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(q), { headers: { "User-Agent": "LeadGenPro-export/1.0 (local script)", Accept: "application/sparql-results+json" } });
  if (!res.ok) throw new Error(String(res.status));
  const seen = new Map();
  for (const b of (await res.json()).results.bindings) {
    const cur = seen.get(b.p.value) ?? { name: b.pLabel?.value ?? "", ig: "", site: "", place: "", url: b.p.value };
    cur.ig ||= b.ig?.value ?? "";
    cur.site ||= b.site?.value ?? "";
    cur.place ||= b.placeLabel?.value ?? "";
    seen.set(b.p.value, cur);
  }
  models = [...seen.values()].filter((m) => m.name && !/^Q\d+$/.test(m.name)).sort((a, b) => a.name.localeCompare(b.name));
} catch (e) {
  console.warn("Wikidata unavailable:", e.message);
}

const sheets = [
  { name: "All agencies (India)", rows: sheet(rows), widths },
  { name: "Mumbai + Pune + Maharashtra", rows: sheet(rows.filter((r) => r.area !== "Rest of India")), widths },
  { name: "Agencies & management", rows: sheet(rows.filter((r) => /agency|management/i.test(r.type))), widths },
  { name: "Models (Wikidata)", rows: [["Name", "Born in", "Instagram", "Website", "Wikidata"], ...models.map((m) => [m.name, m.place, m.ig ? "https://www.instagram.com/" + m.ig : "", m.site, m.url])], widths: [30, 22, 40, 36, 44] },
];
mkdirSync("exports", { recursive: true });
const file = path.join("exports", "gloss-modeling-agencies-and-models-FINAL.xlsx");
writeFileSync(file, xlsxBook(sheets));
const c = (f) => rows.filter(f).length;
console.log(file, { total: rows.length, pune: c((r) => r.area === "Pune"), mumbai: c((r) => r.area === "Mumbai region"), restMH: c((r) => r.area === "Rest of Maharashtra"), india: c((r) => r.area === "Rest of India"), phone: c((r) => r.phone), email: c((r) => r.email), web: c((r) => r.web), models: models.length });
