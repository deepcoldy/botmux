import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeShadowPrecision, getBudgetOverview } from './budget.js';
import { scanBusinessReposReadOnly } from './business-repos.js';
import { runSingleWriterCompile } from './compiler.js';
import { createCompilerDriver } from './compiler-drivers.js';
import { loadConfig } from './config.js';
import { loadEvalBridge } from './eval-bridge.js';
import {
  atomicWriteFile,
  countLines,
  readBoundedFileNoFollow,
  safeJsonParse,
} from './security.js';
import { PluginStorage } from './storage.js';
import {
  exportTraceBundle,
  loadAllTraces,
  scanIncrementalTraces,
  verifyAndImportTraceBundle,
} from './traces.js';
import { PLUGIN_ID, PLUGIN_VERSION, type EvalSnapshotInput } from './types.js';
import { buildWikiSummary, getWikiHeadShortSha, readWikiPage, readWikiTree, runBotmuxWikiLint } from './wiki-ops.js';

interface ParsedFlags {
  configPath?: string;
  wikiId?: string;
  dryRun: boolean;
  noScan: boolean;
  status?: string;
  outPath?: string;
  inPath?: string;
  mode?: string;
  since?: string;
  contributor?: string;
  verifyOnly: boolean;
  json: boolean;
}

function parseFlags(args: readonly string[]): ParsedFlags {
  const out: ParsedFlags = {
    dryRun: false,
    noScan: false,
    verifyOnly: false,
    json: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const next = () => {
      const val = args[i + 1];
      if (val === undefined) throw new Error(`${arg} requires a value`);
      i += 1;
      return val;
    };
    if (arg === '--config' || arg === '-c') out.configPath = next();
    else if (arg === '--wiki') out.wikiId = next();
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--no-scan') out.noScan = true;
    else if (arg === '--status') out.status = next();
    else if (arg === '--out') out.outPath = next();
    else if (arg === '--in') out.inPath = next();
    else if (arg === '--mode') out.mode = next();
    else if (arg === '--since') out.since = next();
    else if (arg === '--contributor') out.contributor = next();
    else if (arg === '--verify') out.verifyOnly = true;
    else if (arg === '--json') out.json = true;
  }
  return out;
}

const USAGE = [
  `Usage: ${PLUGIN_ID} <command> [options]`,
  '',
  'Commands:',
  '  status        Show trust level, budget, wiki summaries, and open loop counts',
  '  compile       Run single-writer dual-track compile (--wiki <id> --dry-run --no-scan)',
  '  lint          Run deterministic botmux wiki lint (--wiki <id>)',
  '  loops         List OpenLoops (--status active|watching|resolved|dismissed)',
  '  eval          Run A/B offline eval benchmark (--wiki <id>)',
  '  export-trace  Export redacted TraceBundleV1 (--out <file.json> --mode all|oncall|general --since <ISO>)',
  '  import-trace  Verify and import TraceBundleV1 (--in <file.json> [--verify])',
  '',
  'Common options: --config <path> --json',
].join('\n');

export async function runCli(subcommand: string | undefined, args: readonly string[]): Promise<string> {
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    return USAGE;
  }
  const normalized = subcommand.startsWith(`${PLUGIN_ID}:`)
    ? subcommand.slice(PLUGIN_ID.length + 1)
    : subcommand;

  const flags = parseFlags(args);
  const config = loadConfig({ configPath: flags.configPath });
  const storage = new PluginStorage(config.stateDir, config.budget.trustLevel);

  const pickWiki = () => {
    if (flags.wikiId) {
      const found = config.wikis.find((w) => w.id === flags.wikiId);
      if (!found) throw new Error(`Wiki not found: ${flags.wikiId}`);
      return found;
    }
    if (config.wikis.length === 0) throw new Error('No wiki configured');
    return config.wikis[0]!;
  };

  switch (normalized) {
    case 'status': {
      const state = storage.loadState();
      const loops = storage.loadOpenLoops();
      const proposals = storage.loadProposals();
      const payload = {
        pluginId: PLUGIN_ID,
        version: PLUGIN_VERSION,
        host: config.host,
        port: config.port,
        trustLevel: state.trustLevel,
        budget: getBudgetOverview(state, config.budget),
        wikis: config.wikis.map((w) => buildWikiSummary(w, state)),
        openLoopsTotal: loops.length,
        proposalsPending: proposals.filter((p) => p.status === 'pending').length,
        observations: state.observations,
      };
      return JSON.stringify(payload, null, 2);
    }

    case 'compile': {
      const wiki = pickWiki();
      const driver = createCompilerDriver(config.compiler);
      const scanned = flags.noScan
        ? { newTraces: [], nextCursor: undefined, traceKeysById: undefined }
        : scanIncrementalTraces({
            traceDirs: config.traceDirs,
            traceHubDir: config.traceHubDir,
            cursor: storage.loadTraceCursor(wiki.id),
            salt: storage.redactionSalt,
            allowedModes: wiki.traceModes,
          });
      const allowedRepoSet = new Set(wiki.template === 'team' ? (wiki.allowedBusinessRepos ?? []) : []);
      const scopedRepos = config.businessRepos.filter((r) => allowedRepoSet.has(r.name));
      const { snapshots, skillContents } = scopedRepos.length > 0
        ? scanBusinessReposReadOnly(
            scopedRepos,
            loadAllTraces({
              traceDirs: config.traceDirs,
              traceHubDir: config.traceHubDir,
              salt: storage.redactionSalt,
              redact: true,
            }).filter((t) => t.mode === 'oncall' && t.scope !== 'p2p'),
          )
        : { snapshots: [], skillContents: [] };
      const summary = await runSingleWriterCompile({
        wiki,
        storage,
        driver,
        botmuxBin: config.botmuxBin,
        botmuxArgs: config.botmuxArgs,
        newTraces: scanned.newTraces,
        traceKeysById: scanned.traceKeysById,
        nextTraceCursor: scanned.nextCursor,
        businessRepoSummaries: snapshots,
        businessRepoConfigs: scopedRepos,
        businessSkillContents: skillContents,
        dryRun: flags.dryRun,
      });
      return JSON.stringify(summary, null, 2);
    }

    case 'lint': {
      const wiki = pickWiki();
      const report = runBotmuxWikiLint(wiki, config.botmuxBin, config.botmuxArgs);
      if (!report.ok) {
        process.exitCode = 1;
      }
      return JSON.stringify(report, null, 2);
    }

    case 'loops': {
      let loops = storage.loadOpenLoops();
      if (flags.status && flags.status !== 'all') {
        loops = loops.filter((l) => l.status === flags.status);
      }
      return JSON.stringify({ total: loops.length, items: loops }, null, 2);
    }

    case 'eval': {
      const wiki = config.wikis.length > 0 ? pickWiki() : undefined;
      const bridge = await loadEvalBridge({
        evalDir: config.evalDir,
        stateDir: config.stateDir,
        evalModulePath: config.evalModulePath,
        thresholds: config.evalThresholds,
      });
      const traces = loadAllTraces({
        traceDirs: config.traceDirs,
        traceHubDir: config.traceHubDir,
        salt: storage.redactionSalt,
        redact: true,
      });
      const { skillContents } = scanBusinessReposReadOnly(config.businessRepos, traces);
      const skills = skillContents.map((s) => ({ name: s.name, bytes: s.bytes, content: s.content }));
      let candidateSnapshot: EvalSnapshotInput = { indexLines: 0, pages: [], skills };
      if (wiki) {
        const tree = readWikiTree(wiki);
        candidateSnapshot = {
          indexLines: countLines(tree.indexMd),
          pages: tree.pages.map((p) => {
            const full = readWikiPage(wiki, p.path);
            return { path: p.path, title: p.title, summary: p.summary, content: full.content };
          }),
          skills,
        };
      }
      const { noisyRate } = computeShadowPrecision(storage.loadFeedbackLog(30));
      const headSha = wiki ? getWikiHeadShortSha(wiki) : undefined;
      const result = bridge.engine.runBenchmark({
        baselineLabel: 'empty-wiki',
        candidateLabel: headSha ? `current-wiki (${headSha})` : 'current-wiki',
        ...(wiki ? { wikiId: wiki.id } : {}),
        baselineSnapshot: { indexLines: 0, pages: [], skills },
        candidateSnapshot,
        noisyRate,
        skillsCompared: false,
      });
      if (result.gate === 'fail') process.exitCode = 1;
      return JSON.stringify(result, null, 2);
    }

    case 'export-trace': {
      const bundle = exportTraceBundle({
        traceDirs: config.traceDirs,
        traceHubDir: config.traceHubDir,
        mode: flags.mode,
        since: flags.since,
        contributor: flags.contributor,
        redact: true,
        keepNames: false,
      });
      const text = `${JSON.stringify(bundle, null, 2)}\n`;
      if (flags.outPath) {
        atomicWriteFile(resolve(flags.outPath), text, 0o600);
        return JSON.stringify({ ok: true, out: resolve(flags.outPath), traceCount: bundle.traceCount, sha256: bundle.sha256 }, null, 2);
      }
      return text;
    }

    case 'import-trace': {
      if (!flags.inPath) throw new Error('import-trace requires --in <bundle.json>');
      const raw = readBoundedFileNoFollow(resolve(flags.inPath), 16 * 1024 * 1024).toString('utf8');
      const parsed = safeJsonParse(raw);
      const result = verifyAndImportTraceBundle({
        bundle: parsed,
        hubDir: config.traceHubDir,
        salt: storage.redactionSalt,
        verifyOnly: flags.verifyOnly,
        requireRedacted: config.requireRedactedImport === true,
      });
      return JSON.stringify({ ok: true, ...result }, null, 2);
    }

    default:
      throw new Error(`Unknown command: ${subcommand}\n\n${USAGE}`);
  }
}

interface PluginCommandCtx {
  args: string[];
}

function makeHandler(cmd: string) {
  return async (ctx: PluginCommandCtx) => runCli(cmd, ctx.args ?? []);
}

const exportedCommands: Record<string, (ctx: PluginCommandCtx) => Promise<string>> = {
  [PLUGIN_ID]: async (ctx: PluginCommandCtx) => runCli(ctx.args?.[0], (ctx.args ?? []).slice(1)),
  [`${PLUGIN_ID}:status`]: makeHandler('status'),
  [`${PLUGIN_ID}:compile`]: makeHandler('compile'),
  [`${PLUGIN_ID}:lint`]: makeHandler('lint'),
  [`${PLUGIN_ID}:loops`]: makeHandler('loops'),
  [`${PLUGIN_ID}:eval`]: makeHandler('eval'),
  [`${PLUGIN_ID}:export-trace`]: makeHandler('export-trace'),
  [`${PLUGIN_ID}:import-trace`]: makeHandler('import-trace'),
  status: makeHandler('status'),
  compile: makeHandler('compile'),
  lint: makeHandler('lint'),
  loops: makeHandler('loops'),
  eval: makeHandler('eval'),
  'export-trace': makeHandler('export-trace'),
  'import-trace': makeHandler('import-trace'),
};

export default exportedCommands;

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runCli(process.argv[2], process.argv.slice(3))
    .then((output) => {
      if (output) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    });
}
