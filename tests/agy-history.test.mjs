import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const source = readFileSync(new URL('../lib/agy_history.py', import.meta.url), 'utf8')
const python = process.platform === 'win32' ? 'python' : 'python3'

// Run in the same isolated Python mode as history sync, with only a fake HOME.
function check(script) {
  execFileSync(python, ['-I', '-S', '-'], {
    input:
      source +
      String.raw`
import json, os, sys, tempfile, sqlite3
from pathlib import Path

tmp = tempfile.TemporaryDirectory()
home = Path(tmp.name)
os.environ.update(USERPROFILE=tmp.name, HOME=tmp.name)
assert Path.home() == home
cli, app, ide = [home/'.gemini'/name for name in ('antigravity-cli', 'antigravity', 'antigravity-ide')]
a, b, c, d = ['11111111-1111-1111-1111-11111111111'+str(n) for n in range(4)]
stamp = '2026-12-12T02:03:04.123456Z'

def conversation(cid, profile=cli, suffix='.db'):
    directory = profile/'conversations'
    directory.mkdir(parents=True, exist_ok=True)
    src = directory/(cid+suffix)
    src.write_bytes(b'opaque')
    return src

def transcript(cid, profile=cli, full=False):
    directory = profile/'brain'/cid/'.system_generated'/'logs'
    directory.mkdir(parents=True, exist_ok=True)
    return directory / ('transcript_full.jsonl' if full else 'transcript.jsonl')

def event(log, content, source='USER_EXPLICIT', kind='USER_INPUT', status='DONE', at=stamp, **extra):
    data = dict(source=source, type=kind, status=status, created_at=at, content=content, **extra)
    with log.open('ab') as f:
        f.write(json.dumps(data).encode()+b'\n')

def rows():
    return {r['id']: r for r in agy_index()}
` +
      script +
      '\ntmp.cleanup()\n',
    encoding: 'utf8',
    timeout: 15_000,
  })
}

test('AGY lists active CLI, app and IDE conversations once without opening private session blobs', () => {
  check(String.raw`
conversation(a)
conversation(a, suffix='.pb')
conversation(a, app)
conversation(b, app, '.pb')
conversation(c, ide)
conversation(d, suffix='.db.backup')
conversation('bad-id')
event(transcript(a), 'First\n  question')
event(transcript(d), 'orphan')
def audit(name, args):
    if name == 'open' and isinstance(args[0], str):
        assert Path(args[0]).parent.name != 'conversations'
sys.addaudithook(audit)
sessions = list(agy_index())
assert len(sessions) == 3
out = {r['id']: r for r in sessions}
assert out[a]['profile'] == 'antigravity-cli' and out[a]['title'] == 'First question'
assert out[b]['profile'] == 'antigravity' and out[c]['profile'] == 'antigravity-ide'
assert out[b]['metadataOnly'] and out[b]['reason'] and agy_read(out[b]) == []
assert all(r['updated'].endswith('Z') and r['revision'] for r in sessions)
`)
})

test('AGY reads only completed explicit user turns and visible answers from the full transcript', () => {
  check(String.raw`
conversation(a)
event(transcript(a), 'abbreviated duplicate')
full = transcript(a, full=True)
event(full, 'ignore<USER_REQUEST>  Start  </USER_REQUEST><ADDITIONAL_METADATA>ignore', attachment='ignore')
event(full, 'ignored', status='RUNNING')
event(full, 'ignored', source='USER_IMPLICIT')
event(full, 'ignored', 'MODEL', 'THINKING')
event(full, 'ignored', 'TOOL', 'TOOL_RESULT')
event(full, 'ignored', 'SYSTEM', 'PLANNER_RESPONSE')
event(full, '<USER_REQUEST>incomplete')
event(full, '<ADDITIONAL_METADATA>ignore')
event(full, {'text': 'ignore'})
event(full, 'answer\n    code', 'MODEL', 'PLANNER_RESPONSE', thinking='ignore', tool_calls=['ignore'])
event(full, 'Next<ADDITIONAL_METADATA>ignore', at='invalid')
event(full, 'done', 'MODEL', 'PLANNER_RESPONSE', at='2026-12-12T02:03:04+08:00')
with full.open('ab') as f:
    f.write(b'[]\nnot json\n{"partial":')
row, = agy_index()
assert row['title'] == 'Start'
assert agy_read(row) == [
    dict(role='user',text='Start',at=stamp),
    dict(role='assistant',text='answer\n    code',at=stamp),
    dict(role='user',text='Next',at=''),
    dict(role='assistant',text='done',at='2026-12-12T02:03:04+08:00')]
`)
})

test('AGY imports summary metadata, distinguishes the manager and children, and ignores stale summaries', () => {
  check(String.raw`
conversation(a)
conversation(b)
conversation(c)
work = home / 'path with spaces'
db = sqlite3.connect(str(cli/'conversation_summaries.db'))
db.execute('CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,agent_name,parent_conversation_id,last_modified_time)')
db.executemany('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?)', [
    (a, '  Manager\n  thread ', json.dumps([work.as_uri()]), 'dispatch-manager', None, 7),
    (b, 'Child', json.dumps(['file://other-host/path']), 'worker', a, 8),
    (c, 'Task', json.dumps(['../relative']), 'worker', None, 9),
    (d, 'Stale', None, None, None, 10)])
db.commit()
db.close()
out = rows()
assert set(out) == {a, b, c}
assert out[a]['title'] == 'Manager thread' and Path(out[a]['path']) == work
assert out[a]['managerSession'] and not out[a].get('subagent')
assert out[b]['subagent'] and not out[b].get('managerSession')
assert not out[b]['path'] and not out[c]['path']
assert not list(cli.glob('conversation_summaries.db-*'))
`)
})

test('AGY reads live manager and subagent flags before summary WAL checkpoint', () => {
  check(String.raw`
conversation(a)
conversation(b)
db = sqlite3.connect(str(cli/'conversation_summaries.db'))
try:
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('CREATE TABLE conversation_summaries(conversation_id,agent_name,parent_conversation_id)')
    db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    before = rows()
    db.executemany('INSERT INTO conversation_summaries VALUES (?,?,?)', [
        (a, 'dispatch-manager', None), (b, 'worker', a)])
    db.commit()
    wal = cli/'conversation_summaries.db-wal'
    size = wal.stat().st_size
    out = rows()
    assert out[a]['managerSession'] and out[b]['subagent']
    assert all(before[cid]['revision'] != out[cid]['revision'] for cid in (a, b))
    assert next(agy_index(a))['managerSession']
    assert size > 0 and wal.stat().st_size == size
finally:
    db.close()
`)
})

test('AGY detects WAL and transcript updates and handles empty, incomplete or removed logs', () => {
  check(String.raw`
src = conversation(a)
(cli/'conversation_summaries.db').write_bytes(b'not sqlite')
log = transcript(a)
transcript(a, full=True).touch()
event(log, 'pending', status='RUNNING')
first = rows()[a]
assert first['metadataOnly'] and agy_read(first) == []
event(log, 'ready')
second = rows()[a]
assert second['revision'] != first['revision']
assert second['title'] == 'ready' and len(agy_read(second)) == 1
src.with_name(src.name+'-wal').write_bytes(b'changed')
third = rows()[a]
assert third['revision'] != second['revision']
log.unlink()
assert agy_read(third) == [] and third['metadataOnly'] and third['reason']
`)
})

test('AGY skips an entire oversized record and resumes at the next complete line', () => {
  check(String.raw`
conversation(a)
log = transcript(a)
with log.open('wb') as f:
    f.write(b'{"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"')
    block = b'x' * (1024 * 1024)
    for _ in range(16):
        f.write(block)
    f.write(b'"}\n')
event(log, 'later turn')
assert agy_read(rows()[a]) == [dict(role='user',text='later turn',at=stamp)]
`)
})
