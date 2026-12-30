import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export function normalizeJsonControlCharacters(source) {
  let normalized = '';
  let insideString = false;
  let escaped = false;
  for (const character of source) {
    if (!insideString) {
      normalized += character;
      if (character === '"') insideString = true;
    } else if (escaped) {
      normalized += character;
      escaped = false;
    } else if (character === '\\') {
      normalized += character;
      escaped = true;
    } else if (character === '"') {
      normalized += character;
      insideString = false;
    } else if (character.charCodeAt(0) <= 0x1f) {
      normalized += `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
    } else {
      normalized += character;
    }
  }
  return normalized;
}

export function testRunDump(html) {
  const match = html.match(
    /<script\s+type=["']midscene_test_run_dump["'][^>]*>\s*(\{[\s\S]*?)<\/script>/,
  );
  return match ? JSON.parse(normalizeJsonControlCharacters(match[1])) : null;
}

function reportArtifactPath(root, candidate) {
  if (typeof candidate !== 'string' || !candidate || path.isAbsolute(candidate)) {
    throw new ReportArtifactEscapeError('Midscene report artifact path must be relative');
  }
  const resolved = path.resolve(root, candidate);
  const relative = path.relative(root, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ReportArtifactEscapeError('Midscene report artifact path escapes the report directory');
  }
  return resolved;
}

class ReportArtifactEscapeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReportArtifactEscapeError';
    this.code = 'MIDSCENE_ARTIFACT_PATH_ESCAPE';
  }
}

// Lexical checks alone are insufficient: readFile follows symlinks, including
// symlinked intermediate directories. Resolve the real target (and, for a
// missing file, its parent directory) before the file is read.
async function resolveInsideReport(root, resolved) {
  const realRoot = await realpath(root);
  let realTarget;
  try {
    realTarget = await realpath(resolved);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    realTarget = path.join(await realpath(path.dirname(resolved)), path.basename(resolved));
  }
  const relative = path.relative(realRoot, realTarget);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ReportArtifactEscapeError(
      `Midscene report artifact path escapes the report directory: ${resolved}`,
    );
  }
  return realTarget;
}

async function readReportJson(root, candidate) {
  const resolved = reportArtifactPath(root, candidate);
  const realPath = await resolveInsideReport(root, resolved);
  const source = await readFile(realPath, 'utf8');
  return JSON.parse(normalizeJsonControlCharacters(source));
}

async function externalReportManifest(reportFile) {
  const root = path.dirname(reportFile);
  const manifestPath = path.join(root, 'report.json');
  try {
    const realManifest = await resolveInsideReport(root, manifestPath);
    const manifest = JSON.parse(await readFile(realManifest, 'utf8'));
    return { root, manifest };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Read both legacy inline reports and 1.21 directory-mode report artifacts. */
export async function loadTestRunDump(html, reportFile) {
  const inline = testRunDump(html);
  if (inline) return inline;
  const external = await externalReportManifest(reportFile);
  if (typeof external?.manifest?.runner !== 'string') return null;
  return readReportJson(external.root, external.manifest.runner);
}

function externalImageExtension(mimeType) {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpg';
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  return null;
}

function collectExternalImages(value, root, images) {
  if (Array.isArray(value)) {
    for (const item of value) collectExternalImages(item, root, images);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (
    (value.type === 'midscene_screenshot_ref' || value.type === 'midscene_image_url_ref')
    && value.storage === 'file'
    && typeof value.id === 'string'
    && typeof value.path === 'string'
  ) {
    const extension = externalImageExtension(value.mimeType);
    if (extension && !images.has(value.id)) {
      images.set(value.id, {
        extension,
        file: reportArtifactPath(root, value.path),
      });
    }
  }
  for (const item of Object.values(value)) collectExternalImages(item, root, images);
}

function scriptAttributes(source) {
  const attributes = new Map();
  for (const match of source.matchAll(/([\w-]+)=["']([^"']*)["']/g)) {
    attributes.set(match[1], match[2]);
  }
  return attributes;
}

/**
 * Load group executions without reading screenshot bytes or the separate runner
 * summary.
 *
 * `tolerateErrors` is for the local dashboard, which lists partially written
 * reports and keeps the groups it can parse. The publication path (reportData)
 * leaves it false: a corrupt dump still rejects the whole report so the pages
 * builder skips it instead of publishing cases without evidence. Path
 * containment failures always propagate, even in tolerate mode.
 */
export async function loadReportDumps(html, reportFile, { tolerateErrors = false } = {}) {
  const dumps = [];
  const parseErrors = [];
  for (const match of html.matchAll(
    /<script\s+([^>]*\btype=["']midscene_web_dump["'][^>]*)>\s*(\{[\s\S]*?)<\/script>/g,
  )) {
    try {
      const attributes = scriptAttributes(match[1]);
      dumps.push({
        reportId:
          attributes.get('data-report-id') ??
          attributes.get('data-group-id') ??
          null,
        dump: JSON.parse(normalizeJsonControlCharacters(match[2].trim())),
      });
    } catch (error) {
      parseErrors.push(error);
    }
  }

  // Directory mode stores the same dump objects in report.json's group files
  // instead of inline script tags. Preserve each group's reportId so step deep
  // links resolve to the same execution evidence as inline reports.
  let manifest = null;
  if (dumps.length === 0 && reportFile) {
    const external = await externalReportManifest(reportFile);
    manifest = external?.manifest ?? null;
    for (const group of manifest?.groups ?? []) {
      const reportId = group?.attributes?.['data-report-id']
        ?? group?.attributes?.['data-group-id']
        ?? group?.id
        ?? null;
      for (const file of group?.dumps ?? []) {
        try {
          dumps.push({ reportId, dump: await readReportJson(external.root, file) });
        } catch (error) {
          // A symlink/escape is a security boundary, not a corrupt group: fail
          // closed for every caller.
          if (error instanceof ReportArtifactEscapeError) throw error;
          parseErrors.push(error);
        }
      }
    }
  }

  if (!tolerateErrors && parseErrors.length > 0) throw parseErrors[0];
  return { dumps, manifest, parseErrors };
}

async function reportData(html, reportFile) {
  const { dumps } = await loadReportDumps(html, reportFile);
  const images = new Map();
  for (const match of html.matchAll(
    /<script\s+type=["']midscene-image["']\s+data-id=["']([^"']+)["'][^>]*>\s*data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)\s*<\/script>/g,
  )) {
    images.set(match[1], {
      extension: match[2] === 'jpeg' ? 'jpg' : match[2],
      bytes: Buffer.from(match[3], 'base64'),
    });
  }

  // Content-addressed screenshot filenames intentionally do not contain the
  // screenshot UUID. Follow storage:file refs in the dumps instead of guessing
  // that the filename is the id, or every directory-mode preview disappears.
  const reportDir = path.dirname(reportFile);
  // Missing or unreadable screenshots must not discard the whole report: the
  // case results and every other image still publish. A containment failure
  // (symlink escaping the report directory) stays fail-closed and propagates.
  const readArtifactImage = async (filePath, extension) => {
    try {
      const realPath = await resolveInsideReport(reportDir, filePath);
      return { extension, bytes: await readFile(realPath) };
    } catch (error) {
      if (error instanceof ReportArtifactEscapeError) throw error;
      return null;
    }
  };

  const externalImages = new Map();
  for (const { dump } of dumps) collectExternalImages(dump, reportDir, externalImages);
  for (const [id, image] of externalImages) {
    if (images.has(id)) continue;
    const loaded = await readArtifactImage(image.file, image.extension);
    if (loaded) images.set(id, loaded);
  }

  const screenshots = path.join(reportDir, 'screenshots');
  let entries = [];
  try {
    entries = await readdir(screenshots);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  for (const name of entries.sort()) {
    const extension = name.split('.').at(-1)?.toLowerCase();
    const id = name.slice(0, name.lastIndexOf('.'));
    if (!id || !['jpg', 'jpeg', 'png', 'webp'].includes(extension)) continue;
    if (images.has(id)) continue;
    const loaded = await readArtifactImage(
      path.join(screenshots, name),
      extension === 'jpeg' ? 'jpg' : extension,
    );
    if (loaded) images.set(id, loaded);
  }
  return { dumps, images };
}

function allAttemptSteps(attempt) {
  return [
    ...(attempt?.beforeEach ?? []),
    ...(attempt?.steps ?? []),
    ...(attempt?.afterEach ?? []),
  ];
}

function hasAgentEvidence(step) {
  return Array.isArray(step?.agentDetails) && step.agentDetails.length > 0;
}

function executionForDetail(dumps, detail) {
  const preferred = dumps.filter(
    (entry) => !detail.reportId || entry.reportId === detail.reportId,
  );
  for (const entry of preferred.length ? preferred : dumps) {
    const execution = entry.dump?.executions?.find(
      (candidate) => candidate.id === detail.executionId,
    );
    if (execution) return execution;
  }
  return null;
}

// Named by the E2E helpers on failure (helpers.ts recordFailureState).
const FAILURE_STATE_MARK = '失败现场';

function taskScreenshotIds(task) {
  const ids = [];
  if (task?.uiContext?.screenshot?.id) ids.push(task.uiContext.screenshot.id);
  // recordToReport() keeps its screenshots on the task recorder.
  for (const item of task?.recorder ?? []) {
    if (item?.screenshot?.id) ids.push(item.screenshot.id);
  }
  return ids;
}

function screenshotForStep(step, data, { failed = false } = {}) {
  const candidates = [];
  const failureCandidates = [];
  for (const detail of step?.agentDetails ?? []) {
    const execution = executionForDetail(data.dumps, detail);
    const isFailureState = failed && String(execution?.name ?? '').includes(FAILURE_STATE_MARK);
    for (const task of execution?.tasks ?? []) {
      for (const screenshotId of taskScreenshotIds(task)) {
        if (!data.images.has(screenshotId)) continue;
        candidates.push(screenshotId);
        if (isFailureState) failureCandidates.push(screenshotId);
      }
    }
  }
  // A failed case's later actions (e.g. restoring a chat mode) would otherwise
  // supply the preview, showing the cleaned-up page instead of the failure.
  const selected = failureCandidates.at(-1) ?? candidates.at(-1);
  return selected ? data.images.get(selected) : null;
}

// Feishu lanes — mirror of test/e2e-browser/lanes.ts (plain .mjs cannot import
// TypeScript; test/midscene-lanes.test.ts keeps the two in step). Every
// cases/*.yaml file is the Midscene project `feishu-<file stem>`; cases that
// never ran have no report, so their project is derived from the YAML path.
function laneStem(file) {
  return path.basename(file).replace(/\.ya?ml$/i, '');
}

export function feishuLaneProject(caseFile) {
  return `feishu-${laneStem(caseFile)}`;
}

export function isFeishuLaneProject(projectName) {
  return typeof projectName === 'string' && projectName.startsWith('feishu-');
}

export function selectFeishuLaneFiles(files, selection) {
  const value = selection?.trim() || 'core';
  if (value === 'all') return [...files];
  if (value === 'core') return files.filter((file) => laneStem(file).startsWith('core-'));
  const wanted = value.split(',').map((stem) => stem.trim()).filter(Boolean);
  const unknown = wanted.filter((stem) => !files.some((file) => laneStem(file) === stem));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown FEISHU_E2E_CASES lane(s): ${unknown.join(', ')}. ` +
        `Known: core, all, ${files.map(laneStem).join(', ')}`,
    );
  }
  return files.filter((file) => wanted.includes(laneStem(file)));
}

/**
 * First line of the failing step's error, without the `Node "x" failed:`
 * wrapper, so a reader sees why a case failed even when no screenshot exists.
 */
export function failureReason(step) {
  const message = step?.error?.message;
  if (typeof message !== 'string' || message.length === 0) return null;
  const reason = message.replace(/^Node "[^"]+" failed:\s*/, '').split('\n')[0].trim();
  return reason.length > 200 ? `${reason.slice(0, 199)}…` : reason;
}

function projectSlug(projectName) {
  return projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export async function reportCases(run, projectNames, { html, reportFile }) {
  const names = Array.isArray(projectNames) ? projectNames : [projectNames];
  const projects = names.map((projectName) => {
    const project = run?.projects?.find((candidate) => candidate.name === projectName);
    if (!project) throw new Error(`Project ${projectName} is absent from the report`);
    return project;
  });
  const data = await reportData(html, reportFile);
  return projects.flatMap((project) => (project.documents ?? []).flatMap((document) =>
    (document.cases ?? []).map((testCase) => {
      const projectName = project.name;
      const attempt = testCase.attempts?.at(-1);
      const steps = allAttemptSteps(attempt);
      const passed = (testCase.status ?? attempt?.status) === 'success';
      const step = passed
        ? steps.findLast(hasAgentEvidence) ?? steps.at(-1)
        : steps.find((candidate) => candidate.status === 'failed' && hasAgentEvidence(candidate)) ??
          steps.find((candidate) => candidate.status === 'failed') ??
          steps.at(-1);
      const screenshot = screenshotForStep(step, data, { failed: !passed });
      const extension = screenshot?.extension ?? 'jpg';
      return {
        caseId: testCase.caseId,
        name: testCase.name,
        project: projectName,
        status: passed ? 'success' : testCase.status ?? attempt?.status ?? 'failed',
        durationMs: attempt?.durationMs,
        attempts: testCase.attempts?.length ?? 0,
        stepId: step?.id ?? null,
        failure: passed ? null : failureReason(step),
        previewFile: screenshot
          ? `case-preview-${projectSlug(projectName)}-${testCase.caseId}.${extension}`
          : null,
        screenshot,
      };
    }),
  ));
}

/**
 * Case results rebuilt from Midscene's per-attempt result files
 * (`<project>/documents/<doc>/cases/<caseId>/<attemptId>.json`). Midscene writes
 * them as each attempt ends, but the HTML report and summary only at the end of
 * the run — so when CI kills a run that hit its time limit, these files are the
 * only record of the cases that did finish. Latest attempt wins.
 */
export async function attemptResultCases(root, projectMatches = () => true) {
  const attempts = new Map();
  async function visit(directory) {
    let entries = [];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(candidate);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json') || !candidate.includes(`${path.sep}cases${path.sep}`)) continue;
      let result;
      try {
        result = JSON.parse(await readFile(candidate, 'utf8'));
      } catch {
        continue;
      }
      if (typeof result?.caseId !== 'string' || typeof result?.attemptId !== 'string') continue;
      if (!projectMatches(result.projectName)) continue;
      const key = `${result.projectName}\0${result.caseId}`;
      const list = attempts.get(key) ?? [];
      list.push(result);
      attempts.set(key, list);
    }
  }
  await visit(root);
  return [...attempts.values()].map((list) => {
    list.sort((left, right) => (left.attemptIndex ?? 0) - (right.attemptIndex ?? 0));
    const latest = list.at(-1);
    const passed = latest.status === 'success';
    const steps = allAttemptSteps(latest);
    const step = passed ? null : steps.find((candidate) => candidate.status === 'failed') ?? steps.at(-1);
    return {
      caseId: latest.caseId,
      name: latest.name,
      project: latest.projectName,
      status: passed ? 'success' : 'failed',
      durationMs: latest.durationMs,
      attempts: list.length,
      stepId: null,
      failure: passed ? null : failureReason(step) ?? latest.executionErrors?.[0]?.message ?? null,
      reportPath: null,
      previewPath: null,
    };
  });
}
