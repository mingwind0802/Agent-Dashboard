import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const src = readFileSync(new URL('../lib/codex_history.py', import.meta.url), 'utf8')
const python = process.platform === 'win32' ? 'python' : 'python3'
function run(body) {
  return execFileSync(python, ['-I', '-S', '-'], {
    input:
      src +
      String.raw`
import tempfile, gc
tmp = tempfile.TemporaryDirectory()
home = codex_Path(tmp.name)
os.environ.update(HOME=tmp.name, USERPROFILE=tmp.name, CODEX_HOME=str(home/'custom'))
assert codex_Path.home() == home
primary = home / '.codex'
first, second, third = ['11111111-1111-1111-1111-11111111111'+str(n) for n in (1, 2, 3)]
stamp = '2026-12-01T20:30:00.000Z'
def rollout(tid, base=primary, archived=False):
    folder = base / ('archived_sessions' if archived else 'sessions/2026/12/01')
    folder.mkdir(parents=True, exist_ok=True)
    return folder / ('rollout-2026-12-01T20-30-00-' + tid + '.jsonl')
def entry(path, kind, **payload):
    with path.open('ab') as f:
        f.write(json.dumps(dict(type=kind,timestamp=stamp,payload=payload)).encode() + b'\n')
def message(path, role, text, phase=None):
    entry(path, 'response_item', type='message', role=role, phase=phase, content=[
      dict(type='input_text',text=text), dict(type='input_image',image_url='not exported')])
def event(path, kind, text):
    entry(path, 'event_msg', type=kind, message=text)
` +
      body +
      `
codex_projection_conn.cache_clear()
gc.collect()
tmp.cleanup()
`,
    encoding: 'utf8',
    timeout: 15_000,
  }).trim()
}

test('Codex reads user and visible assistant turns from profiles and archives, including older events', () => {
  run(String.raw`
file = rollout(first)
entry(file, 'session_meta', id=first, cwd='/work', source='vscode')
message(file, 'system', 'not exported')
message(file, 'developer', 'not exported')
message(file, 'tool', 'not exported')
entry(file, 'response_item', type='reasoning', summary='not exported')
entry(file, 'response_item', type='function_call_output', output='not exported')
message(file, 'user', '# AGENTS.md instructions for /work')
message(file, 'user', '<environment_context>not exported</environment_context>')
message(file, 'user', '<subagent_notification>not exported</subagent_notification>')
message(file, 'user', '# Context from my IDE setup:\nnot exported\n## My request for Codex:\nTest this')
event(file, 'user_message', 'Test this')
message(file, 'assistant', 'not exported', 'analysis')
message(file, 'assistant', 'Working', 'commentary')
message(file, 'assistant', 'Example\n    return 42', 'final_answer')
message(file, 'user', 'undo')
message(file, 'assistant', 'discard')
entry(file, 'event_msg', type='thread_rolled_back', num_turns=1)
archive = rollout(second, home/'.codex-extra', True)
event(archive, 'user_message', 'Previous request')
event(archive, 'agent_message', 'Previous answer')
(home/'.codex-extra'/'session_index.jsonl').write_text(json.dumps(dict(id=second,thread_name='Previous thread')))
override = rollout(third, home/'custom')
message(override, 'user', 'custom')
rows = {row['id']:row for row in codex_index()}
assert set(rows) == {first, second, third}
assert rows[second]['archived'] and rows[second]['title'] == 'Previous thread'
assert rows[third]['profile'] == 'custom'
assert [m['text'] for m in codex_read(rows[second])] == ['Previous request', 'Previous answer']
assert codex_read(rows[first]) == [
    dict(role='user', text='Test this', at=stamp),
    dict(role='assistant', text='Working', at=stamp),
    dict(role='assistant', text='Example\n    return 42', at=stamp)]
assert rows[first]['path'] == '/work' and rows[first]['title'] == 'Test this'
assert rows[first]['source'] == 'vscode'
message(file, 'user', 'follow-up')
with file.open('ab') as f:
    f.write(b'{"type":"response_item","payload":{"type":"message"')
changed = next(r for r in codex_index() if r['id']==first)
assert changed['revision'] != rows[first]['revision']
assert codex_read(changed)[-1]['text'] == 'follow-up'
`)
})

test('Codex removes credential patterns from both titles and chat', () => {
  run(String.raw`
file = rollout(first)
message(file, 'user', 'Request Authorization: Bearer PRIVATE-A\npassword="PRIVATE-B"')
message(file, 'assistant', 'token=PRIVATE-C\n-----BEGIN PRIVATE KEY-----\nPRIVATE-D\n-----END PRIVATE KEY-----')
message(file, 'assistant', 'Basic approach: use API_KEY=PRIVATE-E or sk-PRIVATE-ABCDEFGHIJKLMN')
(primary/'session_index.jsonl').write_text(json.dumps(dict(id=first,thread_name='Title api_key=PRIVATE-F')))
row, = codex_index()
result = codex_read(row)
assert len(result) == 3 and result[2]['text'].startswith('Basic approach')
assert 'PRIVATE' not in json.dumps([row['title'],result])
assert row['title'].startswith('Title') and '[redacted]' in row['title']
`)
})

test('Codex reads only allowlisted chat items from shared SQLite and falls back for stale projections', () => {
  run(String.raw`
file = rollout(first)
message(file, 'user', 'raw')
message(rollout(second), 'user', 'internal')
shared = home/'.codex-shared-history'
shared.mkdir()
db = codex_sql.connect(str(shared/'state_5.sqlite'))
db.execute('PRAGMA journal_mode=WAL')
db.execute('CREATE TABLE threads(id,cwd,source,thread_source,title,updated_at,archived)')
db.execute("INSERT INTO threads VALUES (?, '/project', 'cli', NULL, 'Project', 1700000000, 0)", (first,))
db.execute("INSERT INTO threads VALUES (?, '/project', 'exec', 'guardian_review', 'Private', 1700000000, 0)", (second,))
db.commit()
db.close()
db = codex_sql.connect(str(shared/'thread_history_1.sqlite'))
db.execute('CREATE TABLE thread_history_projection_state(thread_id,next_rollout_byte_offset)')
db.execute('INSERT INTO thread_history_projection_state VALUES (?,?)', (first, file.stat().st_size))
db.execute('CREATE TABLE thread_items(thread_id,item_type,item_json,created_at_ms,rollout_ordinal)')
for i, item in enumerate([
  dict(type='userMessage',content=[dict(type='text',text='visible'),dict(type='image',url='not exported')]),
  dict(type='agentMessage',phase='analysis',text='not exported'),
  dict(type='reasoning',text='not exported'),
  dict(type='commandExecution',text='not exported'),
  dict(type='agentMessage',phase='final_answer',text='projected'),
]):
    db.execute('INSERT INTO thread_items VALUES (?,?,?,?,?)', (first,item['type'],json.dumps(item),1700000000000,i))
db.commit()
db.close()
row, = codex_index()
assert row['id'] == first and row['path'] == '/project' and row['title'] == 'Project'
assert not list(shared.glob('state_5.sqlite-*'))
assert codex_read(row) == [
    dict(role='user',text='visible',at='2023-11-14T22:13:20.000Z'),
    dict(role='assistant',text='projected',at='2023-11-14T22:13:20.000Z')]
strict, = codex_index(first)
assert strict['_offset'] == strict['_size'] and strict['_db']
assert [m['text'] for m in codex_read(strict)] == ['raw']
message(file, 'assistant', 'new turn')
new, = codex_index()
assert [m['text'] for m in codex_read(new)] == ['raw', 'new turn']
entry(file, 'session_meta', id=first, source='cli', thread_source='subagent')
strict, = codex_index(first)
codex_read(strict)
assert strict['source'] == 'subagent'
entry(file, 'session_meta', id=second, source='cli')
strict, = codex_index(first)
strict['_offset'] = strict['_size']
try:
    codex_read(strict)
    assert False, 'an aligned projection must not mask changed session identity'
except ValueError as error:
    assert 'identity' in str(error)
`)
})

test('Codex keeps rollout casing only for the same WSL drive directory and conversation', () => {
  run(String.raw`
from unittest.mock import patch
indexed = '/mnt/d/demo project/work'
original = '/mnt/d/Demo Project/work'
file = rollout(first)
def check(catalog=indexed, cwd=original, tid=first, same=True, directory=True, projected=False,
          expected=None, meta_first=True):
    file.write_bytes(b'')
    if not meta_first:
        entry(file, 'turn_context', cwd=cwd)
    entry(file, 'session_meta', id=tid, cwd=cwd, source='cli')
    message(file, 'assistant', 'raw', 'final_answer')
    db = codex_sql.connect(str(primary/'state_5.sqlite'))
    db.execute('CREATE TABLE IF NOT EXISTS threads(id PRIMARY KEY, cwd)')
    db.execute('INSERT OR REPLACE INTO threads VALUES (?,?)', (first, catalog))
    db.commit()
    db.close()
    if projected:
        db = codex_sql.connect(str(primary/'thread_history_1.sqlite'))
        db.execute('CREATE TABLE thread_history_projection_state(thread_id,next_rollout_byte_offset)')
        db.execute('INSERT INTO thread_history_projection_state VALUES (?,?)', (first, file.stat().st_size))
        db.execute('CREATE TABLE thread_items(thread_id,item_type,item_json,created_at_ms,rollout_ordinal)')
        item = dict(type='agentMessage', phase='final_answer', text='projected')
        db.execute('INSERT INTO thread_items VALUES (?,?,?,?,?)', (first, item['type'], json.dumps(item), 1700000000000, 0))
        db.commit()
        db.close()
    def samefile(a, b):
        assert {str(a), str(b)} == {catalog, cwd}
        return same
    for target in (None, first):
        row, = codex_index(target)
        assert row['path'] == catalog
        with patch('os.path.samefile', side_effect=samefile), patch('os.path.isdir', return_value=directory):
            if target and tid and tid != first:
                try:
                    codex_read(row, phases=True)
                    assert False, 'strict reads must reject a changed conversation'
                except ValueError as error:
                    assert 'identity' in str(error)
            else:
                reply, = codex_read(row, phases=True)
                assert reply['text'] == ('projected' if projected and not target else 'raw')
                assert reply['phase'] == 'final_answer'
        assert row['path'] == (expected or catalog), (target, row['path'], expected or catalog)

check(expected=original)
check(same=False)
check(directory=False)
check(tid=second)
check(tid=None)
check(meta_first=False)
check(cwd='/mnt/d/another project/work')
check(catalog='/home/test/demo', cwd='/home/test/Demo')
check(catalog='/mnt/share/demo', cwd='/mnt/share/Demo')
check(projected=True, expected=original)
`)
})

test('Codex drains a full zstd output buffer at EOF and still rejects truncated frames', () => {
  run(String.raw`
import io
class Decoder:
    def ZSTD_createDStream(self): return 1
    def ZSTD_initDStream(self, ctx): return 0
    def ZSTD_freeDStream(self, ctx): pass
    def ZSTD_isError(self, code): return 0
    def ZSTD_decompressStream(self, ctx, output, source):
        out, inp = output._obj, source._obj
        if inp.pos < inp.size:
            out.pos, inp.pos = out.size, inp.size
            return 1
        out.pos = 9
        return self.remaining
decoder = Decoder()
codex_zstd_lib = lambda: decoder
decoder.remaining = 0
assert list(map(len, codex_blocks(io.BytesIO(b'data')))) == [131072, 9]
decoder.remaining = 1
try:
    list(codex_blocks(io.BytesIO(b'data')))
    assert False, 'a truncated frame must not be accepted'
except ValueError as error:
    assert 'incomplete' in str(error)
`)
})

test('Codex streams zstd archives across block boundaries without a CLI', (t) => {
  const result = run(String.raw`
import base64
try:
    import compression.zstd
except ImportError:
    try: codex_zstd_lib()
    except OSError: print('unsupported')
if 'compression' in locals() or codex_zstd_lib.cache_info().currsize:
    # A synthetic user turn, 400KB of ignored tool output and an assistant answer.
    file = rollout(first, archived=True).with_suffix('.jsonl.zst')
    file.write_bytes(base64.b64decode('KLUv/aDtGwYAXAMAQsYTF4CpbYh2Q/aRkO9//sIzmAvVzBLNjtAD15GGZC4gJUHyySmorjMv4huo85qvSYLLjK4HkshlvgFVX+pcwCQFHpe5fMfgavLokev8U6wTAQgADv8ouQYQ1Q8HSArWFQdPBe2thCra1BNMAAAIcwEA/P85EAJMAAAIbgEA/P85EAIdAQCYaWFzc2lzdGFudGRvbmUifV19fQMA8DZE0BW+hggFs+3BFQ=='))
    row, = codex_index()
    assert row['archived']
    assert [m['text'] for m in codex_read(row)] == ['sample', 'done']
    print('ok')
`)
  if (result === 'unsupported') return t.skip('no zstd decoder installed')
  assert.equal(result, 'ok')
})
