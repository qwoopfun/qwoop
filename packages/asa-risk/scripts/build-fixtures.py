"""Builds test/fixtures/programs.json: real mainnet programs and small TEAL cases, each with algod's own
disassembly, so the tests check our decoder against go-algorand's and our verdicts against known answers.

Needs a LocalNet algod on localhost:4001 (AlgoKit's default) to compile the TEAL cases and to
disassemble every program. Mainnet programs are read from the free Nodely endpoint.

    python -I scripts/build-fixtures.py
"""
import base64
import json
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'test', 'fixtures', 'programs.json')
ALGOD = 'http://localhost:4001'
TOKEN = 'a' * 64  # AlgoKit LocalNet's well-known development token, not a secret
MAINNET = 'https://mainnet-api.4160.nodely.dev'

# name, app id, expected verdicts and why we believe them (independently of this analysis)
MAINNET_APPS = [
    ('qwoop-locker', 3816383772, False, False, 'Qwoop contracts are published without update or delete (immutable by rule)'),
    ('qwoop-burnvault', 3802287821, False, False, 'same'),
    ('qwoop-factory', 3802288143, False, False, 'same'),
    ('tinyman-v2-validator', 1002541853, False, False, 'Tinyman v2 source: update and delete are rejected'),
    ('tinylock-v1', 445602322, False, False, 'tinylock_py f1bdd21: Cond rejects UpdateApplication and DeleteApplication'),
    ('tinylock-v1.1', 551903720, False, False, 'same program as v1'),
    ('vestige-vault-954311396', 954311396, False, False, 'read by hand in algod\'s disassembly: live paths assert OnCompletion == NoOp; its one DeleteApplication block follows an unconditional b and no branch reaches it (dead code)'),
    ('vestige-vault-954312076', 954312076, False, False, 'the other Vestige vault program (ad7dfe84, 382 vaults), read by hand: same shape, its DeleteApplication block also follows an unconditional b'),
    ('pact-pool-620995314', 620995314, False, False, 'read by hand: !(... && OnCompletion == NoOp) jumps to `int 0; return` before any dispatch'),
    ('pact-pool-3786715772', 3786715772, False, False, 'read by hand: creation asserts NoOp; calls go through `... && OnCompletion == NoOp; assert` before the dispatch'),
    ('pact-cp-factory', 1072843805, None, False, 'update allowed to an admin address read from global state'),
]

# name, source, expected update, expected delete
CASES = [
    ('approve-all', '#pragma version 10\nint 1\nreturn\n', True, True),
    ('guard-first', '''#pragma version 10
txn OnCompletion
int UpdateApplication
==
bz not_update
err
not_update:
txn OnCompletion
int DeleteApplication
!=
assert
int 1
''', False, False),
    ('sender-bypass-before-guard', '''#pragma version 10
txn Sender
global CreatorAddress
==
bnz yes
txn OnCompletion
int NoOp
==
assert
yes:
int 1
''', None, None),
    ('arc4-switch', '''#pragma version 10
txn OnCompletion
switch noop optin closeout fail update delete
err
noop:
optin:
closeout:
int 1
return
fail:
err
update:
txn Sender
global CreatorAddress
==
return
delete:
err
''', None, False),
    ('match-on-oc', '''#pragma version 10
int NoOp
int DeleteApplication
txn OnCompletion
match a b
int 1
return
a:
int 1
return
b:
err
''', True, False),
    ('subroutine-guard', '''#pragma version 10
callsub check
int 1
return
check:
proto 0 0
txn OnCompletion
int UpdateApplication
<
assert
retsub
''', False, False),
    ('create-path', '''#pragma version 10
txn ApplicationID
bz create
txn OnCompletion
int NoOp
==
return
create:
int 1
return
''', False, False),
    ('update-only', '''#pragma version 10
txn OnCompletion
int UpdateApplication
==
return
''', True, False),
    ('scratch', '''#pragma version 10
txn OnCompletion
store 0
load 0
int UpdateApplication
!=
assert
int 1
''', False, True),
    ('loop', '''#pragma version 10
int 0
store 1
loop:
load 1
int 1
+
dup
store 1
int 10
<
bnz loop
txn OnCompletion
int NoOp
==
''', False, False),
    ('or-with-sender', '''#pragma version 10
txn OnCompletion
int NoOp
==
txn Sender
global CreatorAddress
==
||
assert
int 1
''', None, None),
    ('and-with-sender', '''#pragma version 10
txn OnCompletion
int NoOp
==
txn Sender
global CreatorAddress
==
&&
assert
int 1
''', False, False),
    ('admin-in-state', '''#pragma version 10
txn OnCompletion
int UpdateApplication
==
bz skip
txn Sender
byte "admin"
app_global_get
==
assert
skip:
int 1
''', None, True),
    ('varint-branches-v13', '''#pragma version 13
b start
back:
txn OnCompletion
int DeleteApplication
==
return
start:
txn OnCompletion
int UpdateApplication
==
bnz deny
b back
deny:
err
''', False, True),
    ('frame-args', '''#pragma version 10
txn OnCompletion
callsub is_noop
return
is_noop:
proto 1 1
frame_dig -1
int NoOp
==
retsub
''', False, False),
    ('dup-cover-uncover', '''#pragma version 10
int 7
txn OnCompletion
dup
cover 2
uncover 1
pop
int UpdateApplication
!=
assert
pop
int 1
''', False, True),
]


def http(url, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or {})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def algod(path, body, ctype=None):
    h = {'X-Algo-API-Token': TOKEN}
    if ctype:
        h['Content-Type'] = ctype
    return http(ALGOD + path, body, h)


def disasm(program):
    """algod's disassembly as [{op, targets}], targets as instruction indexes (-1 = end of program)."""
    text = algod('/v2/teal/disassemble', program, 'application/x-binary')['result']
    instrs, labels, pending = [], {}, []
    for line in text.splitlines():
        line = line.split('//')[0].strip()
        if not line or line.startswith('#pragma'):
            continue
        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*:', line):
            labels[line[:-1]] = len(instrs)
            continue
        parts = line.split()
        instrs.append({'op': parts[0], 'args': parts[1:]})
    branch = {'bnz', 'bz', 'b', 'callsub', 'switch', 'match'}
    for ins in instrs:
        if ins['op'] in branch:
            ins['targets'] = [labels[a] if labels[a] < len(instrs) else -1 for a in ins['args']]
        else:
            ins['targets'] = []
        del ins['args']
    return instrs


def main():
    out = {'note': 'Built by scripts/build-fixtures.py. disasm is go-algorand\'s own disassembly (algod /v2/teal/disassemble).', 'programs': []}
    for name, app, upd, dele, why in MAINNET_APPS:
        p = http(f'{MAINNET}/v2/applications/{app}')['params']
        b = base64.b64decode(p['approval-program'])
        out['programs'].append({'name': name, 'appId': str(app), 'approval': p['approval-program'], 'expect': {'updatable': upd, 'deletable': dele}, 'why': why, 'disasm': disasm(b)})
        print(name, len(b), file=sys.stderr)
    for name, src, upd, dele in CASES:
        r = algod('/v2/teal/compile', src.encode(), 'text/plain')
        b = base64.b64decode(r['result'])
        out['programs'].append({'name': name, 'teal': src, 'approval': r['result'], 'expect': {'updatable': upd, 'deletable': dele}, 'disasm': disasm(b)})
        print(name, len(b), file=sys.stderr)
    # one program per line keeps the file small and its diffs readable
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write('{"note": ' + json.dumps(out['note']) + ',\n "programs": [\n')
        f.write(',\n'.join('  ' + json.dumps(p, separators=(',', ':')) for p in out['programs']))
        f.write('\n ]\n}\n')




# ------------------------------------------------------------------------------------------------
# test/fixtures/lockers.json: lock records with their expected values from a second source

LOCKS_OUT = os.path.join(HERE, '..', 'test', 'fixtures', 'lockers.json')
VESTIGE_ARCHIVE = os.path.join(HERE, '..', '..', '..', 'docs', 'research', 'archive', '2026-12-20-lockers', 'vestige', 'vestige-vaults.json')
VAULT_PROGRAMS = os.path.join(os.path.dirname(VESTIGE_ARCHIVE), 'vault-programs.json')


def lock_fixtures():
    import random
    import urllib.parse
    out = {'note': 'Qwoop Locker boxes read on mainnet, expected values from api.qwoop.fun/v1/locks (the indexer\'s own records). Vestige vaults: global state and the fields Vestige\'s API decoded, archived 2026-12-20 before Vestige closes.', 'qwoop': [], 'vestige': []}
    api = http('https://api.qwoop.fun/v1/locks/assets/3802719869')
    for lock in api['locks'][:4]:
        name = base64.b64encode(b'l' + int(lock['lockId']).to_bytes(8, 'big')).decode()
        box = http(f'{MAINNET}/v2/applications/3816383772/box?name=b64:' + urllib.parse.quote(name))
        out['qwoop'].append({'value': box['value'], 'expect': {k: lock[k] for k in ('owner', 'amount', 'unlockAt', 'createdAt')}, 'assetId': api['assetId']})
    vaults = json.load(open(VESTIGE_ARCHIVE))
    programs = {str(p['appId']): p['approvalSha256'] for p in json.load(open(VAULT_PROGRAMS))}
    rnd = random.Random(20261220)
    pick = []
    for sha in sorted(set(programs.values())):
        mine = [v for v in vaults if programs[str(v['id'])] == sha]
        for kind in (0, 1, 2):
            k = [v for v in mine if v['type'] == kind]
            burns = [v for v in k if v['claimer'].startswith('AAAAAAAAAAAAAAAA')]
            pick += rnd.sample(k, min(6, len(k))) + burns[:2]
    for v in pick:
        e = json.loads(v['extra'])
        out['vestige'].append({'appId': str(v['id']), 'approvalSha256': programs[str(v['id'])], 'globalState': {'AA==': e['AA=='], 'AQ==': e['AQ==']},
                               'expect': {k: v[k] for k in ('asset_id', 'claimer', 'type', 'initial_amount', 'given_amount', 'time_per_step', 'next_release')}})
    with open(LOCKS_OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write('{"note": ' + json.dumps(out['note']) + ',\n "qwoop": [\n' + ',\n'.join('  ' + json.dumps(x, separators=(',', ':')) for x in out['qwoop']))
        f.write('\n ],\n "vestige": [\n' + ',\n'.join('  ' + json.dumps(x, separators=(',', ':')) for x in out['vestige']) + '\n ]\n}\n')
    print('lockers', len(out['qwoop']), len(out['vestige']), file=sys.stderr)


if __name__ == '__main__':
    main()
    lock_fixtures()
