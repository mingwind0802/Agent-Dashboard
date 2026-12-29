"""Project only chat messages, under the user's own account."""
import base64, json, os, sys, time, zlib
def emit(obj):
    packed = zlib.compress(json.dumps(obj, ensure_ascii=False, separators=(',',':')).encode('utf-8','replace'), 1)
    sys.stdout.buffer.write(b'ADH1:' + base64.b64encode(packed) + b'\n')
    sys.stdout.buffer.flush()

def scan(prefix, known, index, read):
    entries=list(index())
    entries.sort(key=lambda r:str(r.get('updated') or ''),reverse=True)
    emit(dict(kind='begin',tool=prefix,total=len(entries)))
    skipped=failed=processed=0
    for row in entries:
        try:
            # The dashboard stores reply threads separately. Never pull the
            # temporary CLI transcript back into topic search or handoffs.
            if prefix == 'agy' and str(row.get('path') or '').replace('\\', '/').rstrip('/').endswith('/manager-side-v1'):
                continue
            key = prefix+'/'+str(row.get('profile') or '')+'/'+str(row['id'])
            if key in known and known[key] == str(row['revision']):
                skipped+=1
                continue
            messages=read(row)
            if prefix == 'agy' and messages:
                first = next((m.get('text') for m in messages if m.get('role') == 'user'), '')
                if isinstance(first, str) and first.lstrip().startswith('{"contextType":"dashboard-reply-v1",'):
                    continue
            safe={k:str(row.get(k) or '') for k in ('id','title','path','profile','updated','revision','reason','source')}
            if row.get('managerSession'): safe['source']='manager'
            elif row.get('subagent'): safe['source']='subagent'
            if not isinstance(messages,list):
                raise TypeError()
            safe.update(kind='thread', tool=prefix, messages=[])
            for m in messages:
                if m.get('role') not in ('user', 'assistant') or not isinstance(m.get('text'), str) or not m['text'].strip():
                    continue
                item = dict(role=m['role'], at=str(m.get('at') or ''), text=m['text'])
                if m['role'] == 'user' and m.get('submission'):
                    item['submission'] = m['submission']
                if m['role'] == 'assistant' and m.get('phase') in ('commentary', 'final_answer', 'final'):
                    item['phase'] = m['phase']
                safe['messages'].append(item)
            emit(safe)
            processed+=1
        except Exception as e:
            failed+=1
            if failed<=3:
                emit(dict(kind='issue',tool=prefix,issue=type(e).__name__))
        if processed%10==0 and processed:
            time.sleep(.025)
    emit(dict(kind='end',tool=prefix,skipped=skipped,failed=failed,processed=processed))

if hasattr(os,'nice'):
    try: os.nice(10)
    except OSError: pass
for tool,index,read in providers:
    try: scan(tool,known,index,read)
    except Exception as e: emit(dict(kind='error',tool=tool,issue=type(e).__name__))
emit(dict(kind='done'))

