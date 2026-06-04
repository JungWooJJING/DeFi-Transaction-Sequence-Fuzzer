const crypto = require("crypto");

function envFlag(name, fallback = false) {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return fallback;
  }
  return !["0", "false", "no"].includes(String(value).toLowerCase());
}

function shouldTraceCoverage(options = {}) {
  return options.traceCoverage ?? envFlag("TRACE_COVERAGE", false);
}

function sortedNumbers(values) {
  return [...values].sort((a, b) => a - b);
}

function sortedStrings(values) {
  return [...values].sort();
}

class TraceCoverage {
  constructor(network, options = {}) {
    this.network = network;
    this.enabled = shouldTraceCoverage(options);
    this.includeDetail = options.includeDetail ?? envFlag("TRACE_COVERAGE_DETAIL", false);
    this.transactions = 0;
    this.tracedTransactions = 0;
    this.failedTraces = 0;
    this.totalStructLogs = 0;
    this.uniquePcOps = new Set();
    this.uniquePcs = new Set();
    this.uniqueOpcodes = new Set();
    this.opcodeCounts = new Map();
    this.maxDepth = 0;
    this.transactionSummaries = [];
  }

  async traceReceipt(receipt, label) {
    if (!this.enabled || !receipt?.hash) {
      return;
    }

    this.transactions += 1;
    try {
      const trace = await this.network.provider.send("debug_traceTransaction", [
        receipt.hash,
        {
          disableMemory: true,
          disableStack: true,
          disableStorage: true
        }
      ]);
      this.addTrace(receipt, label, trace);
    } catch (err) {
      this.failedTraces += 1;
      this.transactionSummaries.push({
        hash: receipt.hash,
        label,
        traced: false,
        error: err.message || String(err)
      });
    }
  }

  async traceReceipts(receipts) {
    for (const receipt of receipts) {
      await this.traceReceipt(receipt, receipt.label);
    }
  }

  addTrace(receipt, label, trace) {
    const structLogs = trace?.structLogs || [];
    const beforePcOps = this.uniquePcOps.size;
    const txPcOps = new Set();
    const txPcs = new Set();
    const txOpcodes = new Set();
    let txMaxDepth = 0;

    for (const entry of structLogs) {
      const pc = Number(entry.pc);
      const op = entry.op || "UNKNOWN";
      const depth = Number(entry.depth || 0);
      const pcOp = `${pc}:${op}`;

      this.uniquePcOps.add(pcOp);
      this.uniquePcs.add(pc);
      this.uniqueOpcodes.add(op);
      this.opcodeCounts.set(op, (this.opcodeCounts.get(op) || 0) + 1);
      this.maxDepth = Math.max(this.maxDepth, depth);

      txPcOps.add(pcOp);
      txPcs.add(pc);
      txOpcodes.add(op);
      txMaxDepth = Math.max(txMaxDepth, depth);
    }

    this.tracedTransactions += 1;
    this.totalStructLogs += structLogs.length;
    this.transactionSummaries.push({
      hash: receipt.hash,
      label,
      traced: true,
      gasUsed: receipt.gasUsed?.toString(),
      structLogs: structLogs.length,
      uniquePcOps: txPcOps.size,
      uniquePcs: txPcs.size,
      uniqueOpcodes: txOpcodes.size,
      newPcOps: this.uniquePcOps.size - beforePcOps,
      maxDepth: txMaxDepth
    });
  }

  summary() {
    if (!this.enabled) {
      return { enabled: false };
    }

    const pcOps = sortedStrings(this.uniquePcOps);
    const result = {
      enabled: true,
      transactions: this.transactions,
      tracedTransactions: this.tracedTransactions,
      failedTraces: this.failedTraces,
      totalStructLogs: this.totalStructLogs,
      uniquePcOps: this.uniquePcOps.size,
      uniquePcs: this.uniquePcs.size,
      uniqueOpcodes: this.uniqueOpcodes.size,
      maxDepth: this.maxDepth,
      coverageHash: crypto.createHash("sha256").update(pcOps.join("|")).digest("hex"),
      opcodes: sortedStrings(this.uniqueOpcodes),
      opcodeCounts: Object.fromEntries(
        [...this.opcodeCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      ),
      transactionsDetail: this.transactionSummaries
    };

    if (this.includeDetail) {
      result.pcOps = pcOps;
      result.pcs = sortedNumbers(this.uniquePcs);
    } else {
      result.pcOpsSample = pcOps.slice(0, 64);
      result.pcOpsSampleTruncated = pcOps.length > 64;
    }

    return result;
  }
}

function createTraceCoverage(network, options = {}) {
  return new TraceCoverage(network, options);
}

module.exports = {
  createTraceCoverage,
  shouldTraceCoverage
};
