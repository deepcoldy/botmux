#!/bin/bash
# usage: upgrade.sh <live-binary-path> <staged-binary> <expected-sha256> <new-version> <expected-daemons> <expected-commit> [watchdog]
set -euo pipefail
LIVE=$1; NEW=$2; SHA=$3; VER=$4; N=$5; COMMIT=$6; WD=${7:-}
[[ $COMMIT =~ ^[0-9a-f]{40}$ ]] || { echo "ABORT expected commit must be full sha"; exit 1; }
# 产物自报的构建提交必须等于审核方指定的提交且非脏树；缺字段、非 JSON 一律中止。
check_provenance() {
  "$1" --version --json | python3 -c 'import json,sys
d=json.load(sys.stdin)
ok=d.get("version")==sys.argv[1] and d.get("gitSha")==sys.argv[2] and d.get("dirty") is False
print("PROVENANCE",d.get("version"),d.get("gitSha"),d.get("dirty"))
sys.exit(0 if ok else 1)' "$VER" "$COMMIT"
}
export PATH=$HOME/.botmux/bin:$PATH
# 每次升级独占一份临时目录（预检快照、会话计数），两份升级并发时互不读对方的文件。
UPGRADE_WORK=$(mktemp -d "${TMPDIR:-/tmp}/botmux-upgrade.XXXXXX"); export UPGRADE_WORK
trap 'rm -rf "$UPGRADE_WORK"' EXIT
# Linux 上装了常驻 botmux.service 时，启停一律走它：在临时 systemd 单元（systemd-run）里裸跑 botmux start，
# supervisor 会挂进临时单元的 cgroup，单元一退出整组被 SIGTERM。探测失败（不是「没有这个单元」）不能退化成裸启动。
SVC=
if [ "$(uname -s)" = Linux ] && command -v systemctl >/dev/null 2>&1; then
  if ! LOADSTATE=$(systemctl --user show botmux.service -p LoadState --value 2>&1); then
    echo "ABORT systemd probe failed: $LOADSTATE"; exit 1
  fi
  case "$LOADSTATE" in
    loaded) SVC=botmux.service ;;
    not-found) SVC= ;;
    *) echo "ABORT botmux.service LoadState=$LOADSTATE"; exit 1 ;;
  esac
fi
echo "service mode: ${SVC:-bare botmux start/stop}"
stop_fleet() { if [ -n "$SVC" ]; then systemctl --user stop "$SVC"; else botmux stop; fi; }
start_fleet() { if [ -n "$SVC" ]; then systemctl --user start "$SVC"; else botmux start; fi; }
sha() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
preflight() {
botmux observe > "$UPGRADE_WORK/observe.json" || return 1
python3 - "$N" <<'PY'
import json,sys,os
expected=int(sys.argv[1])
try:
    d=json.load(open(os.path.join(os.environ['UPGRADE_WORK'],'observe.json')))
    daemons=d['daemons']
except Exception as e:
    print('ABORT observe unreadable',e); sys.exit(1)
# 执行升级的会话自己必然在跑：用 UPGRADE_SELF_SESSION=<完整 sessionId> 显式豁免，只豁免这一个。
me=os.environ.get('UPGRADE_SELF_SESSION','')
probe=[dd.get('probe',{}).get('status') for dd in daemons]
# observe 只列在线 daemon：数量不等于预期就说明有 daemon 不在线或没被发现，不能当作完整状态。
if len(daemons)!=expected or any(p!='ok' for p in probe):
    print('ABORT daemons',len(daemons),'expected',expected,'probe',probe); sys.exit(1)
active=[]; unknown=[]; alive=0
for dd in daemons:
    for x in dd.get('sessions',[]):
        sid=x.get('identity',{}).get('sessionId','')
        tag=(x.get('identity',{}).get('botName'),sid[:8],x.get('closed'),x.get('liveness'),x.get('turn'),x.get('queued'))
        if x.get('liveness')=='alive': alive+=1
        if me and sid==me: continue
        closed,live,turn,queued=x.get('closed'),x.get('liveness'),x.get('turn'),x.get('queued')
        if closed is True: continue                                   # 已关闭
        if queued is True: active.append(tag); continue               # 排队中（observe 把它标成 not_running）
        if closed is not False or queued is not False: unknown.append(tag); continue
        if live=='not_running': continue                              # 已确认休眠
        if live=='alive' and turn=='idle': continue                   # 在线且空闲
        if live=='alive': active.append(tag); continue                # working / limited 等
        unknown.append(tag)
open(os.path.join(os.environ['UPGRADE_WORK'],'alive'),'w').write(str(alive))
print('daemons',len(daemons),'probe',probe,'alive',alive,'active',active,'unknown',unknown)
if active: print('ABORT active or queued turns'); sys.exit(1)
if unknown: print('ABORT session state unknown'); sys.exit(1)
PY
}
echo "== 0. active turns"
preflight || { echo "ABORT preflight"; exit 1; }
echo "== 1. backup"
[ "$(sha "$NEW" | cut -d' ' -f1)" = "$SHA" ] || { echo "ABORT sha mismatch"; exit 1; }
[ "$("$NEW" --version)" = "$VER" ] || { echo "ABORT version mismatch"; exit 1; }
check_provenance "$NEW" || { echo "ABORT staged binary provenance mismatch"; exit 1; }
BK=$HOME/.botmux/backups/secretary14-$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$BK/data"; chmod 700 "$HOME/.botmux/backups" "$BK"
OLDVER=$("$LIVE" --version); echo "$OLDVER" > "$BK/PRE_DEPLOY_VERSION"
cp -p "$LIVE" "$BK/botmux.prev"
python3 - "$BK/data" <<'PY'
import os,sqlite3,sys,glob
dd=os.path.expanduser('~/.botmux/data')
for p in sorted(glob.glob(dd+'/group-secretary*.sqlite')+glob.glob(dd+'/secretary-*.sqlite')+glob.glob(dd+'/*delivery-journal*.sqlite')):
    dst=os.path.join(sys.argv[1],os.path.basename(p)); s=sqlite3.connect(f'file:{p}?mode=ro',uri=True); t=sqlite3.connect(dst)
    with t: s.backup(t)
    c=t.execute('PRAGMA integrity_check').fetchone()[0]; t.close(); s.close()
    assert c=='ok',(p,c); print('BACKUP_OK',os.path.basename(p))
PY
for f in "$HOME"/.botmux/data/group-secretary*.json "$HOME"/.botmux/data/secretary-*.json "$HOME"/.botmux/data/federation*.json; do [ -e "$f" ] && cp -p "$f" "$BK/data/"; done
(cd "$BK" && find . -type f ! -name SHA256SUMS -exec $(command -v sha256sum || echo "shasum -a 256") {} + > SHA256SUMS)
echo "$BK" > "$HOME/.botmux/backups/LATEST-secretary14"; echo "BK=$BK prev=$OLDVER"
echo "== 2. stop + install"
preflight || { echo "ABORT preflight before stop"; exit 1; }
[ -n "$WD" ] && systemctl --user stop botmux-watchdog.timer
stop_fleet || { echo "ABORT stop failed; binary not replaced"; [ -n "$WD" ] && systemctl --user start botmux-watchdog.timer; exit 1; }
sleep 2
if pgrep -f "botmux __(supervisor|daemon)" >/dev/null; then echo "ABORT still running"; pgrep -fl "botmux __"; exit 1; fi
cp -p "$NEW" "$LIVE.new" && mv -f "$LIVE.new" "$LIVE"
[ "$("$LIVE" --version)" = "$VER" ] || { echo "ABORT installed version mismatch"; exit 1; }
check_provenance "$LIVE" || { echo "ABORT installed binary provenance mismatch"; exit 1; }
LOGMARK=$(date -u +%Y-%m-%dT%H:%M:%S)
echo "== 3. start"
start_fleet || { echo "ABORT start failed; rollback binary is in $BK/botmux.prev"; exit 1; }
[ -n "$WD" ] && systemctl --user start botmux-watchdog.timer && systemctl --user is-active botmux-watchdog.timer
sleep 40
echo "== 4. smoke"
botmux status
# 启动后再核一次线上磁盘二进制自报的提交与 dirty（与预期提交不符或 dirty!=false 即失败）。
check_provenance "$LIVE" || { echo "SMOKE FAIL live binary provenance; rollback binary is in $BK/botmux.prev"; exit 1; }
SVC_CGROUP=
if [ -n "$SVC" ]; then
  SVC_CGROUP=$(systemctl --user show -p ControlGroup --value "$SVC" 2>/dev/null) || SVC_CGROUP=
  [ -n "$SVC_CGROUP" ] || echo "SMOKE: systemd did not report ControlGroup for $SVC"
fi
SVC="$SVC" SVC_CGROUP="$SVC_CGROUP" python3 - "$N" "$VER" "$LOGMARK" <<'PY' || { echo "SMOKE FAILED — investigate; rollback binary is in $BK/botmux.prev"; exit 1; }
import subprocess,sys,os,glob,re,json
n=int(sys.argv[1]); ver=sys.argv[2]; mark=sys.argv[3]
fail=[]
ps=subprocess.run(['ps','-axo','pid=,args='],capture_output=True,text=True).stdout.splitlines()
procs=[l.split(None,1) for l in ps if re.search(r'botmux __(supervisor|daemon)\b',l)]
sup=[p for p in procs if '__supervisor' in p[1]]; dae=[p for p in procs if '__daemon' in p[1]]
print('supervisor',len(sup),'daemons',len(dae),'expected',n)
if len(sup)!=1 or len(dae)!=n: fail.append('process count')
# 常驻服务模式下 supervisor 必须落在 systemd 实报的 ControlGroup（或其子 cgroup）里；读不到任何一边都判失败。
svc=os.environ.get('SVC',''); want=os.environ.get('SVC_CGROUP','')
proc_root=os.environ.get('UPGRADE_PROC_ROOT','/proc')
if svc:
    if not want: fail.append('service ControlGroup unknown')
    for pid,_ in sup:
        try: lines=open('%s/%s/cgroup'%(proc_root,pid)).read().splitlines()
        except OSError as e: fail.append('supervisor cgroup unreadable'); print('CGROUP',pid,e); continue
        paths=[l.split(':',2)[2] for l in lines if l.count(':')>=2]
        ok=bool(want) and any(p==want or p.startswith(want.rstrip('/')+'/') for p in paths)
        print('CGROUP',pid,paths,'expected',want)
        if not ok: fail.append('supervisor outside %s cgroup'%svc)
st=subprocess.run([os.path.expanduser('~/.botmux/bin/botmux'),'status'],capture_output=True,text=True).stdout
# botmux-dashboard 行同样是「online pid - 版本」格式，不属于 daemon 版本列表。
vers=[m.group(1) for l in st.splitlines() if 'botmux-dashboard' not in l for m in [re.search(r'online\s+\d+\s+-\s+(\S+)',l)] if m]
print('status versions',vers)
if len(vers)!=n or vers.count(ver)!=n: fail.append('status versions')
hits=0
for f in glob.glob(os.path.expanduser('~/.botmux/logs/*.log')):
    for line in open(f,errors='replace'):
        if line[1:20]>=mark and re.search(r'database is locked|SQLITE_BUSY|SQLITE_LOCKED|secretary.*tick failed',line): hits+=1; print('LOGHIT',os.path.basename(f),line[:200].rstrip())
if hits: fail.append('log hits')
try:
    r=subprocess.run([os.path.expanduser('~/.botmux/bin/botmux'),'observe'],capture_output=True,text=True)
    d=json.loads(r.stdout); daemons=d['daemons']
    if r.returncode!=0: fail.append('observe exit %d'%r.returncode)
except Exception as e:
    print('observe unreadable',e); daemons=[]; fail.append('observe unreadable')
probe=[dd.get('probe',{}).get('status') for dd in daemons]
if len(daemons)!=n or any(p!='ok' for p in probe): fail.append('observe daemons/probe')
alive=sum(x.get('liveness')=='alive' for dd in daemons for x in dd.get('sessions',[]))
pre=int(open(os.path.join(os.environ['UPGRADE_WORK'],'alive')).read())
if alive<pre: fail.append('sessions not restored')
print('alive pre',pre,'post',alive,'loghits',hits,'observe daemons',len(daemons),'probe',probe)
print('SMOKE', 'PASS' if not fail else 'FAIL '+', '.join(fail))
sys.exit(0 if not fail else 1)
PY
