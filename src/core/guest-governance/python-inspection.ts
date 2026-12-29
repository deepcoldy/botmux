import { spawnSync } from 'node:child_process';

// Parse under an isolated interpreter. No evaluation, workspace imports or
// execution of the proposed analysis. New syntax is denied until reviewed.
const inspectPython = String.raw`
import ast, collections, json, sys

tree = ast.parse(sys.stdin.read())
nodes = set("""
 Module Import ImportFrom alias FunctionDef arguments arg Return Assign AugAssign
 For If With withitem Raise Assert Expr Pass Break Continue
 BoolOp BinOp UnaryOp Lambda IfExp Dict Set ListComp SetComp DictComp GeneratorExp
 comprehension Compare Call keyword FormattedValue JoinedStr Constant Attribute
 Subscript Name List Tuple Slice Load Store And Or Add Sub Mult Div FloorDiv Mod Pow
 BitOr BitAnd BitXor UAdd USub Not Eq NotEq Lt LtE Gt GtE Is IsNot In NotIn
""".split())
functions = set("""
 divmod sum min max len range enumerate zip sorted reversed any all abs format repr
 ValueError AssertionError Exception getcontext round int float str list tuple dict
 set print map filter next iter isinstance bool Counter defaultdict Decimal mean
 median stdev pow bin
""".split())
methods = set("""
 items keys values get setdefault append extend add strip rstrip lstrip split
 splitlines join startswith endswith upper lower replace count index most_common
 update load loads dumps reader DictReader mean median stdev Counter defaultdict
 Decimal findall search match group read readlines fieldnames is_finite quantize
 getcontext prec elements fromkeys
""".split())
imports = set("csv json statistics collections decimal math re".split())
bindings = collections.Counter()
paths = set()

def require(ok):
    if not ok:
        raise ValueError()

# Count every binding form admitted by the grammar, even in nested scopes.
# Patterns, exception targets, named expressions and deletion are not admitted.
for n in ast.walk(tree):
    require(type(n).__name__ in nodes)
    if isinstance(n, ast.Name):
        require(not n.id.startswith("__") and n.id not in
                ("eval","exec","compile","getattr","setattr","globals","locals","vars","breakpoint","input","help","exit"))
        if isinstance(n.ctx, ast.Store):
            bindings[n.id] += 1
    if isinstance(n, ast.arg):
        bindings[n.arg] += 1
    if isinstance(n, ast.FunctionDef):
        require(not n.decorator_list and not n.name.startswith("_"))
        bindings[n.name] += 1
        functions.add(n.name)
    if isinstance(n, (ast.Import, ast.ImportFrom)):
        if isinstance(n, ast.ImportFrom):
            require(not n.level and n.module in imports)
        for a in n.names:
            require(not a.asname and a.name in (imports if isinstance(n, ast.Import) else methods | functions))
            bindings[a.name] += 1
    if isinstance(n, ast.Attribute):
        require(n.attr in methods)
    if isinstance(n, ast.comprehension):
        require(not n.is_async)
require(not bindings["open"])

def loop_scope(target, iterable, scope):
    if (isinstance(target, ast.Name) and bindings[target.id] == 1
            and isinstance(iterable, (ast.Tuple, ast.List)) and iterable.elts
            and all(isinstance(x, ast.Constant) and type(x.value) is str for x in iterable.elts)):
        return {**scope, target.id: [x.value for x in iterable.elts]}
    return scope

def visit(n, scope, parent=None):
    if isinstance(n, ast.For):
        visit(n.target, scope)
        visit(n.iter, scope)
        inner = loop_scope(n.target, n.iter, scope)
        for child in n.body:
            visit(child, inner)
        for child in n.orelse:
            visit(child, scope)
        return
    if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        for gen in n.generators:
            visit(gen.iter, scope)
            visit(gen.target, scope)
            scope = loop_scope(gen.target, gen.iter, scope)
            for cond in gen.ifs:
                visit(cond, scope)
        for child in ([n.key,n.value] if isinstance(n,ast.DictComp) else [n.elt]):
            visit(child, scope)
        return
    if isinstance(n, (ast.FunctionDef, ast.Lambda)):
        scope = {}
    if isinstance(n, ast.Name) and n.id == "open":
        require(isinstance(parent, ast.Call) and parent.func is n)
    if isinstance(n, ast.Call):
        if isinstance(n.func, ast.Name) and n.func.id == "open":
            require(len(n.args) in (1,2))
            if len(n.args) == 2:
                require(isinstance(n.args[1],ast.Constant) and n.args[1].value in ("r","rt"))
            require(all(k.arg in ("encoding","newline") and isinstance(k.value,ast.Constant)
                        and k.value.value in ("utf8","utf-8","UTF-8","utf-8-sig","",None) for k in n.keywords))
            path = n.args[0]
            if isinstance(path, ast.Constant) and type(path.value) is str:
                paths.add(path.value)
            else:
                require(isinstance(path,ast.Name) and path.id in scope)
                paths.update(scope[path.id])
        else:
            require(isinstance(n.func, ast.Attribute) or isinstance(n.func, ast.Name) and n.func.id in functions)
    for child in ast.iter_child_nodes(n):
        visit(child, scope, n)

visit(tree, {})
print(json.dumps(sorted(paths)))
`;

export function pythonReadPaths(code: string): string[] | undefined {
  const checked = spawnSync('/usr/bin/python3', ['-ISB', '-c', inspectPython], {
    input: code, cwd: '/', env: {}, timeout: 1200, maxBuffer: 32768, encoding: 'utf8',
  });
  if (checked.status !== 0) return;
  return JSON.parse(checked.stdout);
}
