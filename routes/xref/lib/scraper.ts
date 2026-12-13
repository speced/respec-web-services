// Reads and parses definition data files from webref repository and writes:
// - xref.json containing parsed and formatted data by term
// - specs.json having data by spec shortname
// - specmap.json having spec details

import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { DfnsJSON, Definition as InputDfn, SpecsJSON } from "webref";

import { env } from "#utils/misc.ts";
import sh from "#utils/sh.ts";
import { CSS_TYPES_INPUT, SUPPORTED_TYPES } from "./constants.ts";
import type { SpecMapGroup } from "./store.ts";
import { uniq } from "./utils.ts";

const DATA_DIR = env("DATA_DIR");
const INPUT_REPO_SRC = "https://github.com/w3c/webref.git";
const INPUT_REPO_NAME = "webref";

const INPUT_DIR_BASE = path.join(DATA_DIR, INPUT_REPO_NAME);

const OUT_DIR_BASE = path.join(DATA_DIR, "xref");
const OUTFILE_BY_TERM = path.resolve(OUT_DIR_BASE, "./xref.json");
const OUTFILE_BY_SPEC = path.resolve(OUT_DIR_BASE, "./specs.json");
const OUTFILE_SPECMAP = path.resolve(OUT_DIR_BASE, "./specmap.json");
const OUTFILE_HEADINGS = path.resolve(OUT_DIR_BASE, "./headings.json");

type Status = "current" | "snapshot";
const dirToStatus = [
  ["ed", "current"],
  ["tr", "snapshot"],
] as const;

type ParsedDataEntry = ReturnType<typeof parseData>[0];

interface DataByTerm {
  [term: string]: Omit<ParsedDataEntry, "term" | "isExported">[];
}
interface DataBySpec {
  [shortname: string]: Omit<ParsedDataEntry, "shortname" | "isExported">[];
}

export interface HeadingEntry {
  id: string;
  href: string;
  title: string;
  number?: string;
  level: number;
}

export interface HeadingsBySpec {
  [shortname: string]: { [id: string]: HeadingEntry };
}

interface HeadingsJSON {
  headings?: HeadingEntry[];
}

const defaultOptions = { forceUpdate: false };
type Options = typeof defaultOptions;

export default async function main(options: Partial<Options> = {}) {
  options = { ...defaultOptions, ...options } as Options;
  const hasUpdated = await updateInputSource();
  if (!hasUpdated && !options.forceUpdate) {
    console.log("Nothing to update");
    return false;
  }

  const dataByTerm: DataByTerm = Object.create(null);
  const dataBySpec: DataBySpec = Object.create(null);
  const specificationsMap = {
    current: {} as SpecMapGroup,
    snapshot: {} as SpecMapGroup,
  };

  for (const [dir, status] of dirToStatus) {
    const { specMap, dfnSources } = await getAllData(
      path.join(INPUT_DIR_BASE, dir),
    );

    specificationsMap[status] = specMap;

    console.log(`Processing ${dfnSources.length} files...`);
    for (const source of dfnSources) {
      try {
        const terms = parseData(source, status);
        updateDataByTerm(terms, dataByTerm);
        updateDataBySpec(terms, dataBySpec);
      } catch (error) {
        console.error(`Error while processing ${source.spec}`);
        throw error;
      }
    }
  }

  for (const term of Object.keys(dataByTerm)) {
    dataByTerm[term] = uniq(dataByTerm[term]);
  }

  // Read headings data from webref (ed/ only, same as xref default)
  const headingsBySpec = await readAllHeadings(
    path.join(INPUT_DIR_BASE, "ed", "headings"),
  );

  console.log("Writing processed data files...");
  await mkdir(OUT_DIR_BASE, { recursive: true });
  await Promise.all([
    writeFile(OUTFILE_BY_TERM, JSON.stringify(dataByTerm, null, 2)),
    writeFile(OUTFILE_BY_SPEC, JSON.stringify(dataBySpec, null, 2)),
    writeFile(OUTFILE_SPECMAP, JSON.stringify(specificationsMap, null, 2)),
    writeFile(OUTFILE_HEADINGS, JSON.stringify(headingsBySpec, null, 2)),
  ]);
  return true;
}

/**
 * Shallow-clones Webref when `webref/` does not exist. Otherwise resets the
 * clone's branch to its upstream, discarding local edits, commits and untracked
 * files that git does not ignore. Rejects when `webref/` is not a repository of
 * its own, or when HEAD is not on a branch with an upstream. Returns whether
 * the clone changed: HEAD moved, or the clone held local changes.
 */
export async function updateInputSource() {
  await mkdir(DATA_DIR, { recursive: true });
  if (!existsSync(INPUT_DIR_BASE)) {
    const command = `git clone --depth 1 ${INPUT_REPO_SRC} ${INPUT_REPO_NAME}`;
    await sh(command, { output: "stream", cwd: DATA_DIR });
    return true;
  }

  // The ceiling keeps git out of DATA_DIR and everything above it, so a damaged
  // `webref/.git` cannot send `reset --hard` into an enclosing repository.
  const git = (args: string) =>
    sh(`git ${args}`, {
      output: "stream",
      cwd: INPUT_DIR_BASE,
      env: { GIT_CEILING_DIRECTORIES: realpathSync.native(DATA_DIR) },
    });
  // Second guard, for setups the ceiling cannot stop (`GIT_WORK_TREE`,
  // `core.worktree`): `reset --hard` and `clean -fd` destroy work in whichever
  // repository git finds.
  const toplevel = await git("rev-parse --show-toplevel");
  if (realpathSync.native(toplevel) !== realpathSync.native(INPUT_DIR_BASE)) {
    throw new Error(
      `${INPUT_DIR_BASE} is not the root of a git repository (git found ${toplevel})`,
    );
  }
  const before = await git("rev-parse HEAD");
  const wasDirty =
    (await git("status --porcelain --untracked-files=normal")) !== "";
  await git("fetch --depth 1 --prune");
  await git("reset --hard @{u}");
  // The headings reader ingests any `.json` in ed/headings/, so remove strays.
  await git("clean -fd");
  return wasDirty || before !== (await git("rev-parse HEAD"));
}

/**
 * Parse and format the contents of webref dfn files
 *
 * @param source content of an dfns data file
 */
function parseData(source: DfnsJSON, status: Status) {
  const { dfns, spec, series, url } = source;
  const specMetaData = { spec, shortname: series, url, status };
  const termData = [];
  for (const dfn of dfns) {
    for (const term of dfn.linkingText) {
      const mapped = mapDefinition(dfn, term, specMetaData);
      termData.push(mapped);
    }
  }

  const filtered = termData.filter(
    term => term.isExported && SUPPORTED_TYPES.has(term.type),
  );

  return uniq(filtered);
}

function mapDefinition(
  dfn: InputDfn,
  term: string,
  spec: { spec: string; shortname: string; url: string; status: Status },
) {
  const normalizedType = normalizeType(dfn.type);
  return {
    term: normalizeTerm(term, normalizedType),
    isExported: dfn.access === "public",
    type: normalizedType,
    spec: spec.spec.toLowerCase(),
    shortname: spec.shortname.toLowerCase(),
    status: spec.status,
    uri: dfn.href.replace(spec.url, ""), // This is full URL to term here
    normative: !dfn.informative,
    for: dfn.for.length > 0 ? dfn.for : undefined,
    htmlProse: dfn.htmlProse,
  };
}

function updateDataByTerm(terms: ParsedDataEntry[], data: DataByTerm) {
  for (const { term, isExported, ...termData } of terms) {
    if (!data[term]) data[term] = [];
    data[term].push(termData);

    if (termData.type === "method" && /\(.+\)/.test(term)) {
      // add another entry without the arguments
      const methodWithoutArgs = term.replace(/\(.+\)/, "()");
      if (!data[methodWithoutArgs]) data[methodWithoutArgs] = [];
      data[methodWithoutArgs].push(termData);
    }
  }
}

function updateDataBySpec(terms: ParsedDataEntry[], data: DataBySpec) {
  for (const { shortname, isExported, ...termData } of terms) {
    if (!data[shortname]) data[shortname] = [];
    data[shortname].push(termData);
  }
}

function normalizeType(type: string) {
  if (CSS_TYPES_INPUT.has(type)) return `css-${type}`;
  if (type === "abstract-op") return "dfn";
  return type;
}

function normalizeTerm(term: string, type: string) {
  if (type === "enum-value") {
    return term.replace(/^"|"$/g, "");
  }
  if (type === "method" && !term.endsWith(")")) {
    return `${term}()`;
  }
  return term;
}

async function getAllData(baseDir: string) {
  const SPECS_JSON = path.resolve(baseDir, "./index.json");
  console.log(`Getting data from ${SPECS_JSON}`);
  const urlFileContent = await readJSON<{ results: SpecsJSON[] }>(SPECS_JSON);
  const data: SpecsJSON[] = urlFileContent.results;

  const specMap: SpecMapGroup = Object.create(null);
  const dfnSources: DfnsJSON[] = [];

  for (const entry of data) {
    if (entry.dfns) {
      const dfnsData = await readJSON<{ dfns: InputDfn[] }>(
        path.join(baseDir, entry.dfns),
      );
      const dfns: InputDfn[] = dfnsData.dfns;
      dfnSources.push({
        series: entry.series.shortname,
        spec: entry.shortname,
        url: entry.nightly.url,
        dfns,
      });
    }

    specMap[entry.shortname.toLowerCase()] = {
      url: entry.nightly?.url || entry.release?.url || entry.url,
      title: entry.title,
      shortname: entry.series.shortname.toLowerCase(),
    };
  }

  return { specMap, dfnSources };
}

async function readJSON<T = unknown>(filePath: string): Promise<T> {
  const text = await readFile(filePath, "utf-8");
  return JSON.parse(text) as T;
}

/**
 * Read all headings data from webref's ed/headings/ directory.
 * Returns { shortname: { id: HeadingEntry } } — pre-indexed for O(1) lookup.
 */
async function readAllHeadings(headingsDir: string): Promise<HeadingsBySpec> {
  const result: HeadingsBySpec = Object.create(null);
  if (!existsSync(headingsDir)) {
    console.warn(`Headings directory not found: ${headingsDir}`);
    return result;
  }

  const files = await readdir(headingsDir);
  const jsonFiles = files.filter(f => f.endsWith(".json"));

  console.log(`Processing ${jsonFiles.length} heading files...`);
  for (const file of jsonFiles) {
    try {
      const data = await readJSON<HeadingsJSON>(path.join(headingsDir, file));
      // Shortname derived from filename (webref doesn't include it in the JSON)
      const shortname = file.replace(/\.json$/, "").toLowerCase();
      const byId: { [id: string]: HeadingEntry } = Object.create(null);
      for (const h of data.headings || []) {
        byId[h.id] = {
          id: h.id,
          href: h.href,
          title: h.title,
          number: h.number,
          level: h.level,
        };
      }
      result[shortname] = byId;
    } catch (error) {
      console.error(`Error reading headings from ${file}:`, error);
    }
  }

  return result;
}
