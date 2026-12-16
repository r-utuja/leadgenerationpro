// Lists modeling agencies, talent / artist management and casting agencies,
// modeling academies and modeling studios in India from the local Overture and
// Foursquare extracts, plus notable Indian models on Wikidata, into one Excel
// workbook in ./exports. Place data lists businesses; individuals appear only
// when Wikidata publishes them as notable people.
// Usage: node --experimental-strip-types scripts/export-modeling.mjs
import { DuckDBInstance } from "@duckdb/node-api";
import { mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { xlsxBook } from "../lib/xlsx.ts";

const latest = (root) =>
  path.join(root, readdirSync(root).filter((d) => existsSync(path.join(root, d, "IN.parquet"))).sort().at(-1), "IN.parquet");
const overture = latest("data/overture");
const fsq = latest("data/foursquare");

// Broad SQL prefilter, then a stricter name test: bare "model", "talent" or
// "casting" match schools, hardware, metal casting and so on.
const WORD = String.raw`model(l)?ing|\bmodels?\b|talent|casting|artist(e)?s? (management|manager)|artiste? management`;
const COMPANION = String.raw`agency|management|mgmt|managers?|casting|academy|institute|studio|hunt|world|hub|portfolio|photograph|shoot|entertain|production|talent|coordinator|co-ordinator|international|india|group|club|zone|company|factory|house|inc|pvt|ltd|llp`;
const NAME = new RegExp(
  [
    String.raw`model(l)?ing`,
    String.raw`\bmodels?\b.*\b(${COMPANION})\b`,
    String.raw`\b(${COMPANION})\b.*\bmodels?\b`,
    String.raw`^[\p{L}0-9'&. -]{2,28}\bmodels$`,
    String.raw`talent (management|agency|mgmt|manager)`,
    String.raw`\b(artist|artiste|celebrity|celeb) (management|manager|mgmt)`,
    String.raw`\bcasting (agency|director|house|co|company|studio|call|services?|couch)`,
    String.raw`\b(agency|director|film|tv|ad|serial)\b.*casting`,
    String.raw`\bcasting\b.*(agency|director)`,
  ].join("|"),
  "iu",
);
const NOT_MODELING = /school|coaching|neet|tutorial|hospital|apartment|church|village|bank|fuels|knitting|dresses|\bdress\b|wear|hardware|stationery|tahsil|\broad\b|masjid|indane|honda|mahindra|estates?\b|habitat|career center|foundation|attestation|openings|forecasting|serviced|gas service|camp\b|broadcast|engineers?|infra|construction|technical|commercial|driving|educational|education|wood|\barchi\b|dukan|institute of|^model institute|polytechnic|kendra|fasteners?|printery|printing|model making|model and company|media solutions|brand models|corporation|enterprises?\b.*model|optical|model sports|photographic co|components|die casting|sugar|cement|motors?\b|textile|exports?\b|traders?\b/i;
const REJECT = new RegExp(
  [
    "metal", "steel", "foundr", "alloy", "engineering", "castings", "\\biron", "montessori", "play ?school", "industrial", "polymer",
    "plastic", "machine", "forg", "valve", "pump", "fabricat", "scale model", "aero ?model", "bim\\b", "building information",
    "financial model", "united nations", "\\bmun\\b", "miniature", "life ?casting", "hand casting", "baby casting", "3d ",
    "model (academy|school|high|public|english|town|colony|house|cricket|club|gift|photo studio)", "model.*(academy|school)\\b", "academy of aero",
    "talent (solutions?|hunter|hunt placement|acquisition|search|consult|house institute)", "hr\\b", "staffing", "recruit", "placement", "executive search",
    "\\bphysics\\b", "interior", "architect", "elevation", "mens? (salon|wear)", "massage", "spa\\b", "hair", "gym", "bar\\b", "remodel", "tyre", "model n\\b",
    "software", "talent hunt (badminton|classes|dance|academy)", "talent house (dancing|acting)", "university", "college", "institute of technology",
    "production modeling", "ranro", "galaxy models", "hitech models", "model sales",
    "models (meridien|legacy|marine|millennium|boulevard|mystique|estate|exotica|alta|status)",
    "simulation", "casting couch", "gifts?\\b", "mall\\b", "clothes gallery", "tattoo",
  ].join("|"),
  "i",
);

function kind(name, cat) {
  const n = name.toLowerCase();
  if (cat === "talent_agency") {
    return /cast/.test(n) ? "Casting agency / director" : /manage|talent/.test(n) && !/model/.test(n) ? "Talent / artist management" : "Modeling agency";
  }
  if (/\bcasting\b/.test(n) && !/model/.test(n)) return "Casting agency / director";
  if (/(academy|institute|class|training|school)/.test(n)) return "Modeling academy / institute";
  if (/(management|manager)/.test(n) && !/model/.test(n)) return "Talent / artist management";
  if (/(agency|management|mgmt|casting|co-?ordinator|hunt|company)/.test(n)) return "Modeling agency";
  if (/studio|photo|shoot|portfolio|digital/.test(n)) return "Modeling / photo studio";
  return "Modeling agency";
}

const MH_CITIES =
  /^(mumbai|pune|thane|navi mumbai|nagpur|nashik|aurangabad|chhatrapati sambhajinagar|solapur|kolhapur|amravati|nanded|sangli|jalgaon|akola|latur|dhule|ahmednagar|ahilyanagar|satara|ratnagiri|panvel|kalyan|dombivli?|ulhasnagar|vasai|virar|mira|bhayander|pimpri|chinchwad|jalna|chandrapur|wardha|yavatmal|bhiwandi|malegaon|baramati|ambejogai|beed|parbhani|osmanabad|dharashiv|murbad|shahade)\b/i;
const STATE_NAMES = {
  AP: "Andhra Pradesh", AR: "Arunachal Pradesh", AS: "Assam", BR: "Bihar", CG: "Chhattisgarh", CT: "Chhattisgarh", DL: "Delhi",
  GJ: "Gujarat", GA: "Goa", HR: "Haryana", HP: "Himachal Pradesh", JH: "Jharkhand", JK: "Jammu & Kashmir", KA: "Karnataka",
  KL: "Kerala", MP: "Madhya Pradesh", MN: "Manipur", ML: "Meghalaya", OD: "Odisha", OR: "Odisha", PB: "Punjab", RJ: "Rajasthan",
  TN: "Tamil Nadu", TG: "Telangana", TS: "Telangana", UP: "Uttar Pradesh", UT: "Uttarakhand", UK: "Uttarakhand",
  WB: "West Bengal", CH: "Chandigarh", PY: "Puducherry",
};
const CITY_STATE = [
  [/kolkata|howrah/i, "West Bengal"], [/chennai|coimbatore|madurai|tiruppur|karur|salem|trichy|nagercoil|palani|dindigul/i, "Tamil Nadu"],
  [/bengaluru|bangalore|mysuru|mysore|mangal|kolar|davanagere/i, "Karnataka"], [/hyderabad|secunderabad|sangareddy/i, "Telangana"],
  [/kochi|ernakulam|thiruvananthapuram|thrissur|kozhikode|kollam|kakkanad|aluva|cherthala/i, "Kerala"],
  [/delhi|noida|gurugram|gurgaon|faridabad|ghaziabad/i, "Delhi NCR"], [/ahmedabad|surat|vadodara|rajkot|junagadh|mehsana|navsari|valsad/i, "Gujarat"],
  [/jaipur|udaipur|jodhpur|bhilwara|barmer/i, "Rajasthan"], [/lucknow|kanpur|varanasi|agra|prayagraj|meerut/i, "Uttar Pradesh"],
  [/bhopal|indore|gwalior/i, "Madhya Pradesh"], [/patna|gaya|hajipur/i, "Bihar"], [/bhubaneswar|cuttack/i, "Odisha"],
  [/panaji|margao|goa/i, "Goa"], [/chandigarh|ludhiana|amritsar/i, "Punjab / Chandigarh"], [/ranchi|jamshedpur/i, "Jharkhand"],
  [/raipur|bhilai/i, "Chhattisgarh"], [/visakhapatnam|vijayawada|nellore/i, "Andhra Pradesh"], [/puducherry/i, "Puducherry"],
];
function stateName(a) {
  const r = (a.reg ?? "").trim();
  if (/^(MH|maharashtra)$/i.test(r)) return "Maharashtra";
  if (r) return STATE_NAMES[r.toUpperCase()] ?? r;
  const pin = Number((a.pin ?? "").slice(0, 3));
  if (pin >= 400 && pin <= 445 && pin !== 403) return "Maharashtra";
  if (MH_CITIES.test(a.loc ?? "")) return "Maharashtra";
  return CITY_STATE.find(([re]) => re.test(a.loc ?? ""))?.[1] ?? "";
}
function region(a, st) {
  const t = `${a.loc ?? ""} ${a.addr ?? ""}`;
  if (st !== "Maharashtra") return "Rest of India";
  if (/pune|pimpri|chinchwad|hinjewadi|baner|kothrud|hadapsar|wakad/i.test(t)) return "Pune";
  if (
    /mumbai|thane|navi mumbai|panvel|kalyan|dombivli?|ulhasnagar|vasai|virar|mira|bhayander|bhiwandi|andheri|bandra|borivali|kharghar/i.test(t) ||
    /^40[0-2]|^421|^410/.test(a.pin ?? "")
  ) return "Mumbai region";
  return "Rest of Maharashtra";
}

const db = await DuckDBInstance.create(":memory:");
const c = await db.connect();
const rows = [];
for (const [src, f] of [["Overture", overture], ["Foursquare", fsq]]) {
  const r = await c.runAndReadAll(
    `SELECT names.primary nm, taxonomy.primary cat, operating_status st, addresses[1].freeform addr, addresses[1].locality loc, addresses[1].region reg, addresses[1].postcode pin, phones, emails, websites, socials, bbox.xmin lon, bbox.ymin lat, id FROM read_parquet('${f}') WHERE names.primary IS NOT NULL AND (regexp_matches(lower(names.primary), '${WORD}') OR taxonomy.primary = 'talent_agency')`,
  );
  for (const o of r.getRowObjects()) {
    const name = (o.nm ?? "").trim();
    if (!name || (o.st && /closed|inactive/i.test(o.st))) continue;
    if (o.cat !== "talent_agency" && (!NAME.test(name) || REJECT.test(name) || NOT_MODELING.test(name))) continue;
    const list = (v) => (v?.items ?? v ?? []).filter(Boolean);
    const a = { loc: o.loc, reg: o.reg, pin: o.pin, addr: o.addr };
    const st = stateName(a);
    // "Casting company" also names foundries; outside Maharashtra keep it only with a screen or talent cue.
    if (/casting (co\b|company)/i.test(name) && st !== "Maharashtra" && !/film|tv|serial|talent|model|entertain|agency|director|star|artist|actor/i.test(name)) continue;
    rows.push({
      name, type: kind(name, o.cat), city: o.loc ?? "", state: st, area: region(a, st), addr: o.addr ?? "", pin: o.pin ?? "",
      phone: list(o.phones).join(", "), email: list(o.emails).join(", "), web: list(o.websites)[0] ?? "", social: list(o.socials).join(", "),
      lat: o.lat, lon: o.lon, src, id: (src === "Overture" ? "ov:" : "fsq:") + o.id,
    });
  }
}

// Wikidata: notable people whose occupation is model, Indian citizens.
async function wikidata() {
  const q = `SELECT ?p ?pLabel ?ig ?site ?placeLabel WHERE { ?p wdt:P106 wd:Q4610556; wdt:P27 wd:Q668. OPTIONAL{?p wdt:P2003 ?ig} OPTIONAL{?p wdt:P856 ?site} OPTIONAL{?p wdt:P19 ?place} SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } }`;
  try {
    const res = await fetch("https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(q), {
      headers: { "User-Agent": "LeadGenPro-export/1.0 (local script)", Accept: "application/sparql-results+json" },
    });
    if (!res.ok) throw new Error(String(res.status));
    const json = await res.json();
    const seen = new Map();
    for (const b of json.results.bindings) {
      const cur = seen.get(b.p.value) ?? { name: b.pLabel?.value ?? "", ig: "", site: "", place: "", url: b.p.value };
      cur.ig ||= b.ig?.value ?? "";
      cur.site ||= b.site?.value ?? "";
      cur.place ||= b.placeLabel?.value ?? "";
      seen.set(b.p.value, cur);
    }
    return [...seen.values()].filter((m) => m.name && !/^Q\d+$/.test(m.name));
  } catch (e) {
    console.warn("Wikidata unavailable:", e.message);
    return [];
  }
}
const models = await wikidata();

// Dedupe by normalised name + city, keeping the row with the most contact detail.
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const score = (r) => (r.phone ? 2 : 0) + (r.email ? 2 : 0) + (r.web ? 2 : 0) + (r.social ? 1 : 0);
const best = new Map();
for (const r of rows) {
  const k = `${norm(r.name)}|${norm(r.city)}`;
  const cur = best.get(k);
  if (!cur) best.set(k, r);
  else {
    const both = cur.src === r.src ? r.src : "Overture + Foursquare";
    best.set(k, { ...(score(r) > score(cur) ? r : cur), src: both });
  }
}
const order = { Pune: 0, "Mumbai region": 1, "Rest of Maharashtra": 2, "Rest of India": 3 };
const list = [...best.values()].sort(
  (a, b) => order[a.area] - order[b.area] || a.state.localeCompare(b.state) || a.city.localeCompare(b.city) || a.name.localeCompare(b.name),
);

const head = ["Name", "Type", "Region", "City / Locality", "State", "Address", "PIN", "Phone", "Email", "Website", "Social links", "Latitude", "Longitude", "Source"];
const sheet = (rs) => [head, ...rs.map((r) => [r.name, r.type, r.area, r.city, r.state, r.addr, r.pin, r.phone, r.email, r.web, r.social, r.lat, r.lon, r.src])];
const w = [34, 26, 18, 20, 18, 40, 9, 22, 28, 32, 36, 10, 10, 18];
const sheets = [
  { name: "All India", rows: sheet(list), widths: w },
  { name: "Pune", rows: sheet(list.filter((r) => r.area === "Pune")), widths: w },
  { name: "Mumbai region", rows: sheet(list.filter((r) => r.area === "Mumbai region")), widths: w },
  { name: "Maharashtra (all)", rows: sheet(list.filter((r) => r.state === "Maharashtra")), widths: w },
  { name: "Agencies only", rows: sheet(list.filter((r) => /agency|management/i.test(r.type))), widths: w },
  {
    name: "Notable models (Wikidata)",
    rows: [["Name", "Born in", "Instagram", "Website", "Wikidata"], ...models.map((m) => [m.name, m.place, m.ig ? "https://www.instagram.com/" + m.ig : "", m.site, m.url])],
    widths: [30, 22, 40, 36, 44],
  },
];
mkdirSync("exports", { recursive: true });
const file = path.join("exports", `gloss-modeling-agencies-india-${new Date().toISOString().slice(0, 10)}.xlsx`);
writeFileSync(file, xlsxBook(sheets));
const count = (f) => list.filter(f).length;
console.log(file);
console.log({
  total: list.length, pune: count((r) => r.area === "Pune"), mumbai: count((r) => r.area === "Mumbai region"),
  maharashtra: count((r) => r.state === "Maharashtra"), withPhone: count((r) => r.phone), withEmail: count((r) => r.email),
  withWeb: count((r) => r.web), models: models.length,
});
const byType = {};
for (const r of list) byType[r.type] = (byType[r.type] ?? 0) + 1;
console.log(byType);
if (process.env.DUMP) writeFileSync(process.env.DUMP, list.map((r) => [r.type, r.area, r.name, r.city].join("\t")).join("\n"));
if (process.env.JSONOUT) writeFileSync(process.env.JSONOUT, JSON.stringify(list));
