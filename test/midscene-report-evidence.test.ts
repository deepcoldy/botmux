import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadReportDumps, reportCases, testRunDump } from '../scripts/midscene-report-evidence.mjs';

const PNG = (marker: string) => `data:image/png;base64,${Buffer.from(marker).toString('base64')}`;

function reportHtml(status: 'success' | 'failed'): string {
  const run = {
    projects: [{
      name: 'feishu-core-group-modes',
      documents: [{ cases: [{
        caseId: 'case-1',
        name: 'Claude group reply mode topic',
        status,
        attempts: [{
          status,
          durationMs: 1000,
          steps: [{
            id: 'attempt:steps:0',
            status,
            agentDetails: [{ executionId: 'wait' }, { executionId: 'failure' }, { executionId: 'restore' }],
          }],
        }],
      }] }],
    }],
  };
  const dump = {
    executions: [
      { id: 'wait', name: 'WaitFor - reply', tasks: [{ uiContext: { screenshot: { id: 'shot-wait' } } }] },
      // recordToReport keeps its screenshot on the task recorder.
      { id: 'failure', name: 'Log - 失败现场', tasks: [{ type: 'Log', recorder: [{ screenshot: { id: 'shot-failure' } }] }] },
      { id: 'restore', name: 'Act - restore the chat mode', tasks: [{ uiContext: { screenshot: { id: 'shot-restore' } } }] },
    ],
  };
  return `
    <script type="midscene_test_run_dump">${JSON.stringify(run)}</script>
    <script type="midscene_web_dump">${JSON.stringify(dump)}</script>
    <script type="midscene-image" data-id="shot-wait">${PNG('wait')}</script>
    <script type="midscene-image" data-id="shot-failure">${PNG('failure')}</script>
    <script type="midscene-image" data-id="shot-restore">${PNG('restore')}</script>`;
}

describe('Midscene report evidence', () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('previews a failed case at its failure state, not the later clean-up', async () => {
    root = await mkdtemp(join(tmpdir(), 'botmux-evidence-'));
    const file = join(root, 'index.html');
    const html = reportHtml('failed');
    await writeFile(file, html);
    const [testCase] = await reportCases(testRunDump(html), 'feishu-core-group-modes', { html, reportFile: file });
    expect(testCase.screenshot?.bytes.toString()).toBe('failure');
  });

  it('previews a passed case at its last action', async () => {
    root = await mkdtemp(join(tmpdir(), 'botmux-evidence-'));
    const file = join(root, 'index.html');
    const html = reportHtml('success');
    await writeFile(file, html);
    const [testCase] = await reportCases(testRunDump(html), 'feishu-core-group-modes', { html, reportFile: file });
    expect(testCase.screenshot?.bytes.toString()).toBe('restore');
  });
});

describe('loadReportDumps error boundary', () => {
  let root: string;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('keeps corrupt inline dumps fatal to publication but tolerates them for the dashboard', async () => {
    root = await mkdtemp(join(tmpdir(), 'botmux-evidence-dumps-'));
    const file = join(root, 'index.html');
    const html = reportHtml('failed')
      + '<script type="midscene_web_dump">{"executions":[{"tasks":[</script>';
    await writeFile(file, html);

    // The publication path (reportCases/reportData) must still reject a report
    // whose evidence is truncated, so prepare-midscene-pages skips it.
    await expect(reportCases(testRunDump(html), 'feishu-core-group-modes', { html, reportFile: file }))
      .rejects.toThrow();
    await expect(loadReportDumps(html, file)).rejects.toThrow();

    const tolerated = await loadReportDumps(html, file, { tolerateErrors: true });
    expect(tolerated.dumps).toHaveLength(1);
    expect(tolerated.parseErrors).toHaveLength(1);
  });

  it('keeps a corrupt directory group fatal to publication but tolerates it for the dashboard', async () => {
    root = await mkdtemp(join(tmpdir(), 'botmux-evidence-groups-'));
    const dir = join(root, 'report');
    await mkdir(join(dir, 'data'), { recursive: true });
    await writeFile(join(dir, 'index.html'), '<title>directory</title>');
    await writeFile(join(dir, 'report.json'), JSON.stringify({
      status: 'complete',
      groups: [{ dumps: ['data/g1.json'] }, { dumps: ['data/g2.json'] }],
    }));
    await writeFile(join(dir, 'data', 'g1.json'), JSON.stringify({ executions: [] }));
    await writeFile(join(dir, 'data', 'g2.json'), '{');
    const entry = join(dir, 'index.html');

    await expect(loadReportDumps('', entry)).rejects.toThrow();
    const tolerated = await loadReportDumps('', entry, { tolerateErrors: true });
    expect(tolerated.dumps).toHaveLength(1);
    expect(tolerated.parseErrors).toHaveLength(1);
  });

  it('never downgrades a path containment escape, even with tolerance enabled', async () => {
    root = await mkdtemp(join(tmpdir(), 'botmux-evidence-escape-'));
    const dir = join(root, 'report');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'index.html'), '<title>escape</title>');
    await writeFile(join(dir, 'report.json'), JSON.stringify({
      groups: [{ dumps: ['../outside.json'] }],
    }));
    const entry = join(dir, 'index.html');
    await expect(loadReportDumps('', entry, { tolerateErrors: true }))
      .rejects.toThrow(/escapes the report directory/);
  });

  it('rejects a group directory symlinked outside the report root even with tolerance enabled', async () => {
    root = await mkdtemp(join(tmpdir(), 'botmux-evidence-symlink-'));
    const artifact = join(root, 'artifact');
    const outsideData = join(root, 'outside-data');
    await mkdir(join(artifact, 'data'), { recursive: true });
    await mkdir(outsideData, { recursive: true });
    await writeFile(join(outsideData, 'g1.json'), JSON.stringify({ executions: [] }));
    await rm(join(artifact, 'data'), { recursive: true, force: true });
    await symlink(outsideData, join(artifact, 'data'));
    await writeFile(join(artifact, 'index.html'), '<title>symlink</title>');
    await writeFile(join(artifact, 'report.json'), JSON.stringify({
      groups: [{ dumps: ['data/g1.json'] }],
    }));
    await expect(loadReportDumps('', join(artifact, 'index.html'), { tolerateErrors: true }))
      .rejects.toThrow(/escapes the report directory/);
  });
});
