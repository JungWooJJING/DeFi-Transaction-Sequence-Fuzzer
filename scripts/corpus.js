const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const CORPUS_ROOT = process.env.CORPUS_DIR
  ? path.resolve(process.cwd(), process.env.CORPUS_DIR)
  : path.join(__dirname, "..", "corpus");

function envFlag(name, fallback = false) {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return fallback;
  }
  return !["0", "false", "no"].includes(String(value).toLowerCase());
}

function shouldSaveCorpus(options = {}) {
  return options.saveCorpus ?? envFlag("SAVE_CORPUS", true);
}

function shouldUseCorpus(options = {}) {
  return options.useCorpus ?? envFlag("USE_CORPUS", false);
}

function slug(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function hashItems(items) {
  return crypto.createHash("sha256").update(items.join("|")).digest("hex").slice(0, 12);
}

function compactTraceCoverage(traceCoverage) {
  if (!traceCoverage?.enabled) {
    return { enabled: false };
  }

  return {
    enabled: true,
    tracedTransactions: traceCoverage.tracedTransactions,
    uniquePcOps: traceCoverage.uniquePcOps,
    uniquePcs: traceCoverage.uniquePcs,
    uniqueOpcodes: traceCoverage.uniqueOpcodes,
    maxDepth: traceCoverage.maxDepth,
    coverageHash: traceCoverage.coverageHash
  };
}

function bigintReplacer(_key, value) {
  return typeof value === "bigint" ? value.toString() : value;
}

function corpusDir(kind) {
  return path.join(CORPUS_ROOT, kind);
}

function corpusPath(kind, target, seed, items) {
  const name = `${slug(target)}-seed-${seed}-${hashItems(items)}.json`;
  return path.join(corpusDir(kind), name);
}

function saveCorpusEntry(entry, options = {}) {
  if (!shouldSaveCorpus(options)) {
    return null;
  }

  const items = entry.sequence || entry.steps || [];
  if (!items.length) {
    return null;
  }

  const destination = corpusPath(entry.kind, entry.target, entry.seed ?? "unknown", items);
  const payload = {
    version: 1,
    savedAt: new Date().toISOString(),
    kind: entry.kind,
    target: entry.target,
    seed: entry.seed ?? null,
    round: entry.round ?? null,
    risk: entry.risk ?? null,
    summary: entry.summary ?? null,
    sequence: entry.sequence,
    steps: entry.steps,
    violations: entry.violations || [],
    minimizedLength: items.length,
    traceCoverage: compactTraceCoverage(entry.traceCoverage),
    source: entry.source || "finding"
  };

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, `${JSON.stringify(payload, bigintReplacer, 2)}\n`);

  return {
    saved: true,
    file: path.relative(process.cwd(), destination)
  };
}

function loadCorpus(kind, options = {}) {
  if (!shouldUseCorpus(options)) {
    return [];
  }

  const dir = corpusDir(kind);
  if (!fs.existsSync(dir)) {
    return [];
  }

  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      try {
        return {
          file: path.relative(process.cwd(), file),
          ...JSON.parse(fs.readFileSync(file, "utf8"))
        };
      } catch (err) {
        return {
          file: path.relative(process.cwd(), file),
          invalid: true,
          error: err.message
        };
      }
    })
    .filter((entry) => !entry.invalid);
}

module.exports = {
  loadCorpus,
  saveCorpusEntry,
  shouldSaveCorpus,
  shouldUseCorpus
};
