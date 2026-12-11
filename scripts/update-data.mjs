#!/usr/bin/env node
// Met à jour scores.js à partir des sources publiques :
//   - BenchLM (pages modèles au format Markdown) : scores par benchmark + lien vers la source originale
//   - Artificial Analysis (leaderboard) : Intelligence Index, prix par million de tokens, open weights
//
// Usage :
//   node scripts/update-data.mjs            met à jour scores.js
//   node scripts/update-data.mjs --dry-run  affiche les changements sans écrire
//
// La configuration (benchmarks, liste des modèles, valeurs saisies à la main) reste dans data.js.
// Une valeur trouvée dans les sources remplace la valeur manuelle ; une valeur absente ne supprime rien.

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRY = process.argv.includes("--dry-run");
const UA = "ERAZ-Index-updater/1.0 (+https://github.com/Geipia/apex-index)";

// Libellés BenchLM acceptés pour chaque benchmark, par ordre de préférence.
// Les variantes auto-déclarées non indépendantes (ex. « Terminal-Bench 2.1 » sans Vals) sont volontairement exclues.
const BENCHLM_LABELS = {
  hle: ["AA-HLE"],
  arc2: ["ARC-AGI-2"],
  arc3: ["ARC-AGI-3"],
  fm13: ["FrontierMath v2 (Tiers 1-3)"],
  fm4: ["FrontierMath v2 (Tier 4)"],
  swepro: ["SWE-bench Pro"],
  fswe: ["FrontierSWE v2"],
  tb21: ["Terminal-Bench 2.1 (Vals)"],
  osw: ["OSWorld 2.0"],
  gdpval: [{ label: "GDPval-AA", slug: "gdpvalaa" }],
  gpqa: ["AA-GPQA Diamond", "GPQA-D"],
  omni: ["AA-Omniscience Index"],
  lcr: ["AA-LCR"],
  mmmu: ["AA-MMMU-Pro"],
};

// Champs du leaderboard Artificial Analysis utilisés quand BenchLM n'a pas le score.
// scale = facteur pour passer en pourcentage (AA stocke des fractions 0-1).
const AA_FALLBACK = {
  hle: { field: "hle", scale: 100 },
  gpqa: { field: "gpqa", scale: 100 },
  lcr: { field: "lcr", scale: 100 },
  mmmu: { field: "mmmuPro", scale: 100 },
  omni: { field: "omniscience", scale: 1 },
};
const AA_URL = "https://artificialanalysis.ai/leaderboards/models";

async function loadConfig() {
  const code = await readFile(path.join(ROOT, "data.js"), "utf8");
  const ctx = { window: {} };
  vm.runInNewContext(code, ctx);
  return ctx.window.APEX_DATA;
}

async function get(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (attempt === 3) throw new Error(`${url} : ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

// ---------- BenchLM ----------
// Lignes de tableau : | [Libellé](/benchmarks/slug) | 91.5% | [Source](https://…) |
function parseBenchLM(md) {
  const rows = [];
  const re = /^\|[ \t]*\[([^\]\n]+)\]\(\/benchmarks\/([^)\n]+)\)[ \t]*\|[ \t]*([^|\n]+?)[ \t]*\|([^\n]*)\|[ \t]*$/gm;
  let m;
  while ((m = re.exec(md))) {
    const value = parseFloat(m[3].replace(",", "."));
    if (Number.isNaN(value)) continue;
    const cells = m[4].split("|").map((c) => c.trim());
    const src = /\]\((https?:[^)]+)\)/.exec(cells.at(-1));
    const independent = cells.length === 2 && /^(Independent run\b|Run by\b|Carried from an upstream page$)/i.test(cells[0]);
    rows.push({ label: m[1].trim(), slug: m[2], value, source: src ? src[1] : null, independent });
  }
  const updated = /Last updated:\s*(.+)/.exec(md)?.[1]?.trim() ?? null;
  return { rows, updated };
}

function pickScores(rows) {
  const scores = {}, refs = {};
  for (const [id, wanted] of Object.entries(BENCHLM_LABELS)) {
    for (const w of wanted) {
      const { label, slug } = typeof w === "string" ? { label: w } : w;
      const row = rows.find((r) => r.label === label && (!slug || r.slug === slug));
      if (row) {
        scores[id] = Math.round(row.value * 10) / 10;
        if (row.source) refs[id] = row.source;
        break;
      }
    }
  }
  return { scores, refs };
}

// ---------- Artificial Analysis ----------
// La page embarque les modèles en JSON (payload React échappé) : {"slug":…,"shortName":…,"intelligenceIndex":…}
function parseAA(html) {
  const text = html.replace(/\\"/g, '"');
  const out = [];
  const re = /\{"(?:slug":"|id":"[^"]+","release":\{"slug":")/g;
  let m;
  while ((m = re.exec(text))) {
    let depth = 0, i = m.index;
    for (; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) break;
    }
    try {
      const o = JSON.parse(text.slice(m.index, i + 1));
      if (o.shortName && "intelligenceIndex" in o) {
        // The current leaderboard nests benchmark scores. HLE Diamond and MLCR
        // are different tests from ERAZ's HLE and LCR, so do not substitute them.
        if (o.mmmuPro == null && o.scores?.["mmmu-pro"] != null) o.mmmuPro = o.scores["mmmu-pro"];
        out.push(o);
      }
    } catch { /* objet tronqué ou non-JSON : ignoré */ }
  }
  const seen = new Set();
  return out.filter((o) => !seen.has(o.shortName) && seen.add(o.shortName));
}

function matchAA(records, aaName) {
  const variants = records.filter((r) =>
    (r.shortName === aaName || r.shortName.startsWith(aaName + " (")) &&
    r.intelligenceIndex != null && !r.intelligenceIndexIsEstimated);
  if (!variants.length) return null;
  // Meilleure configuration publiée (même règle que pour les benchmarks).
  return variants.reduce((a, b) => (b.intelligenceIndex > a.intelligenceIndex ? b : a));
}

// ---------- Historique ----------
// Une photo par jour des scores bruts (valeurs manuelles de data.js + valeurs récupérées).
// Les points sont recalculés dans le navigateur, pour suivre le profil de pondération choisi.
const HISTORY = path.join(ROOT, "history.js");

async function readHistory() {
  try {
    const ctx = { window: {} };
    vm.runInNewContext(await readFile(HISTORY, "utf8"), ctx);
    return ctx.window.ERAZ_HISTORY ?? [];
  } catch { return []; }
}

function formatHistory(snapshots) {
  // Une ligne par jour : le fichier grossit lentement et les diffs git restent lisibles.
  const lines = snapshots.map((s) => "  " + JSON.stringify(s));
  return `// Fichier généré par scripts/update-data.mjs — une photo des scores bruts par jour.\nwindow.ERAZ_HISTORY = [\n${lines.join(",\n")}\n];\n`;
}

async function writeHistory(cfg, fetched, date) {
  const models = {};
  for (const m of cfg.models) {
    const s = { ...m.s, ...(fetched[m.id]?.s ?? {}) };
    if (Object.keys(s).length) models[m.id] = s;
  }
  const snapshots = (await readHistory()).filter((s) => s.date !== date);
  snapshots.push({ date, models });
  snapshots.sort((a, b) => a.date.localeCompare(b.date));
  await writeFile(HISTORY, formatHistory(snapshots));
  console.log(`history.js : ${snapshots.length} jour(s) enregistré(s).`);
}

// ---------- Main ----------
async function main() {
  const cfg = await loadConfig();
  let previous = {};
  try {
    const ctx = { window: {} };
    vm.runInNewContext(await readFile(path.join(ROOT, "scores.js"), "utf8"), ctx);
    previous = ctx.window.APEX_SCORES?.models ?? {};
  } catch { /* premier lancement */ }

  console.log("→ Artificial Analysis…");
  const aaHtml = await get(AA_URL);
  const aa = aaHtml ? parseAA(aaHtml) : [];
  console.log(`  ${aa.length} configurations de modèles lues`);

  const models = {};
  const changes = [];
  const failures = [];
  const kept = [];

  // Dernière valeur connue de chaque score, jour après jour (history.js). Sert à ne jamais perdre
  // un score parce qu'une source ne le renvoie plus un jour donné (modèle renommé, page en panne…).
  const lastKnown = {};
  for (const snap of await readHistory()) {
    for (const [id, s] of Object.entries(snap.models)) Object.assign((lastKnown[id] ??= {}), s);
  }

  for (const m of cfg.models) {
    const slug = m.benchlm === undefined ? m.id : m.benchlm;
    process.stdout.write(`→ ${m.name.padEnd(22)} `);
    const entry = { s: {}, refs: {} };
    if (slug) {
      try {
        const md = await get(`https://benchlm.ai/md/models/${slug}.md`);
        if (!md) throw new Error("page BenchLM introuvable");
        const { rows, updated } = parseBenchLM(md);
        const { scores, refs } = pickScores(m.independentOnly ? rows.filter((r) => r.independent) : rows);
        Object.assign(entry, { s: scores, refs, benchlmUpdated: updated });
      } catch (err) {
        failures.push(`${m.name} : ${err.message}`);
      }
    }
    const rec = matchAA(aa, m.aa ?? m.name);
    if (rec) {
      for (const [id, { field, scale }] of Object.entries(AA_FALLBACK)) {
        if (entry.s[id] != null || (!m.independentOnly && m.s[id] != null) || rec[field] == null) continue;
        entry.s[id] = Math.round(rec[field] * scale * 10) / 10;
        entry.refs[id] = AA_URL;
      }
      entry.aaii = Math.round(rec.intelligenceIndex * 10) / 10;
      if (rec.price1mInputTokens != null && (!m.independentOnly || rec.price1mInputTokens > 0)) entry.priceIn = rec.price1mInputTokens;
      if (rec.price1mOutputTokens != null && (!m.independentOnly || rec.price1mOutputTokens > 0)) entry.priceOut = rec.price1mOutputTokens;
      if (typeof rec.isOpenWeights === "boolean") entry.open = rec.isOpenWeights;
      entry.aaConfig = rec.shortName;
    }
    // Un score déjà connu mais absent aujourd'hui est conservé (avec sa source) au lieu d'être supprimé.
    const prev = previous[m.id] ?? {};
    const known = { ...(lastKnown[m.id] ?? {}), ...(prev.s ?? {}) };
    for (const [k, v] of Object.entries(known)) {
      if (entry.s[k] != null || m.s[k] != null || v == null) continue;
      entry.s[k] = v;
      if (prev.refs?.[k]) entry.refs[k] = prev.refs[k];
      kept.push(`${m.name} · ${k} = ${v}`);
    }
    for (const k of ["aaii", "priceIn", "priceOut", "open", "aaConfig"]) {
      if (entry[k] == null && prev[k] != null) entry[k] = prev[k];
    }
    console.log(`${Object.keys(entry.s).length} scores${rec ? ` · AA ${entry.aaii}` : ""}`);

    const before = previous[m.id]?.s ?? {};
    for (const [k, v] of Object.entries(entry.s)) {
      const old = before[k] ?? m.s[k];
      if (old !== v) changes.push(`${m.name} · ${k} : ${old ?? "—"} → ${v}`);
    }
    models[m.id] = entry;
    await new Promise((r) => setTimeout(r, 300)); // politesse envers le serveur
  }

  // Modèles bien classés chez AA mais pas encore suivis ici.
  const tracked = cfg.models.map((m) => m.aa ?? m.name);
  const seenBase = new Set();
  const suggestions = aa
    .filter((r) => r.intelligenceIndex != null && !r.intelligenceIndexIsEstimated)
    .filter((r) => !tracked.some((t) => r.shortName === t || r.shortName.startsWith(t + " (")))
    .sort((a, b) => b.intelligenceIndex - a.intelligenceIndex)
    .filter((r) => { const base = r.shortName.replace(/\s*\(.*\)$/, ""); return !seenBase.has(base) && seenBase.add(base); })
    .slice(0, 8);

  console.log(`\n${changes.length} score(s) modifié(s)`);
  for (const c of changes) console.log("  " + c);
  if (kept.length) {
    console.log(`
${kept.length} score(s) absent(s) des sources aujourd'hui, dernière valeur connue conservée :`);
    for (const k of kept) console.log("  " + k);
  }
  if (failures.length) {
    console.log(`\n${failures.length} échec(s) :`);
    for (const f of failures) console.log("  " + f);
  }
  if (suggestions.length) {
    console.log("\nModèles non suivis les mieux classés chez Artificial Analysis (à ajouter dans data.js si pertinent) :");
    for (const s of suggestions) console.log(`  ${s.shortName.padEnd(40)} index ${s.intelligenceIndex.toFixed(1)} · ${s.modelCreatorName}`);
  }

  if (failures.length === cfg.models.length) {
    console.error("\nAucune source joignable, scores.js n'est pas modifié.");
    process.exit(1);
  }
  if (DRY) { console.log("\n--dry-run : rien n'a été écrit."); return; }

  const out = { updated: new Date().toISOString().slice(0, 10), models };
  const js = `// Fichier généré par scripts/update-data.mjs — ne pas modifier à la main.\nwindow.APEX_SCORES = ${JSON.stringify(out, null, 2)};\n`;
  await writeFile(path.join(ROOT, "scores.js"), js);
  console.log(`\nscores.js écrit (${out.updated}).`);

  await writeHistory(cfg, models, out.updated);

  // Date de dernière modification pour les moteurs de recherche.
  const sitemapPath = path.join(ROOT, "sitemap.xml");
  try {
    const sitemap = await readFile(sitemapPath, "utf8");
    await writeFile(sitemapPath, sitemap.replace(/<lastmod>[^<]*<\/lastmod>/g, `<lastmod>${out.updated}</lastmod>`));
  } catch { /* pas de sitemap : rien à faire */ }
}

main().catch((err) => { console.error(err); process.exit(1); });
