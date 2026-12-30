import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function findAdmissionPositions(functionName: string) {
  const source = readFileSync(join(process.cwd(), 'src/daemon.ts'), 'utf8');
  const file = ts.createSourceFile('daemon.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = file.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === functionName);
  if (!declaration?.body) throw new Error(`${functionName} not found`);

  let workflow = -1;
  let firstBareValidation = -1;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === 'handleV3SavedWorkflowCommandIfAny' && workflow < 0) workflow = node.pos;
      if (node.expression.text === 'validateBarePersonalSubstituteAdmission' && firstBareValidation < 0) {
        firstBareValidation = node.pos;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration.body);
  return { workflow, firstBareValidation };
}

// 源码结构护栏(K3)：两条准入闭包暂无完整离线行为 seam；Saved Workflow 会持久化并启动任务，
// 必须守住“首次 bare fresh 校验先于 workflow”的防越权不变量；continuity 后复核不能代替首次校验。
describe('bare personal substitute Saved Workflow admission', () => {
  it.each([
    'handleNewTopicAdmittedInner',
    'handleThreadReplyAdmittedInner',
  ])('%s validates fresh bare trust before Saved Workflow can execute and return', functionName => {
    const { workflow, firstBareValidation } = findAdmissionPositions(functionName);
    expect(workflow).toBeGreaterThanOrEqual(0);
    expect(firstBareValidation).toBeGreaterThanOrEqual(0);
    expect(
      firstBareValidation,
      'Saved Workflow must not reach persistStartIntent/driveDetached before fresh bare admission',
    ).toBeLessThan(workflow);
  });
});
