"""Regenerate src/avm-opcodes.ts from go-algorand's langspec files.

Usage (from packages/asa-risk, with the gh CLI signed in):
    python -I scripts/gen-opcodes.py v5.1.2-stable
Reads langspec_v1..v14.json at that tag and writes src/avm-opcodes.ts.
"""
import base64
import json
import subprocess
import sys

TAG = sys.argv[1] if len(sys.argv) > 1 else "v5.1.2-stable"
MAX_VERSION = 14
ENC = {
    "uint8": "u8",
    "int8": "i8",
    "int16 (big-endian)": "label16",
    "varint (zigzag)": "labelv",
    "varuint": "varuint",
    "varuint length, bytes": "bytes",
    "varuint count, [varuint ...]": "varuints",
    "varuint count, [varuint length, bytes ...]": "bytess",
    "varuint count, [int16 (big-endian) ...]": "labels",
}


def langspec(v):
    out = subprocess.run(
        ["gh", "api", f"repos/algorand/go-algorand/contents/data/transactions/logic/langspec_v{v}.json?ref={TAG}", "--jq", ".content"],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(base64.b64decode(out))


specs = {v: langspec(v) for v in range(1, MAX_VERSION + 1)}
rows = {}
for v, d in specs.items():
    for o in d["Ops"]:
        code = o["Opcode"] if isinstance(o["Opcode"], list) else [o["Opcode"]]
        imms = tuple(ENC[i["Encoding"]] for i in o.get("ImmediateNote", []))
        k = (tuple(code), o["Name"], imms, len(o.get("Args", [])), len(o.get("Returns", [])))
        r = rows.setdefault(k, [v, v])
        r[1] = v

lines = [
    f"// Generated from go-algorand data/transactions/logic/langspec_v1..v{MAX_VERSION}.json (tag {TAG}).",
    "// Regenerate, never edit by hand (scripts/gen-opcodes.py).",
    "",
    "/**",
    " * Immediate encodings. `label16`: a branch offset, int16 big-endian (AVM v1-v12). `labelv`: a branch",
    " * offset as a zigzag varint (v13+). `labels`: switch/match targets, always int16. `varuints`/`bytess`:",
    " * a varuint count then the items.",
    " */",
    "export type Imm = 'u8' | 'i8' | 'label16' | 'labelv' | 'varuint' | 'bytes' | 'varuints' | 'bytess' | 'labels'",
    "",
    "export interface OpSpec {",
    "  /** One byte, or two for the 0xd4-prefixed ops. */",
    "  code: readonly number[]",
    "  name: string",
    "  imms: readonly Imm[]",
    "  /** Values popped and pushed by the spec; the variable-stack ops are handled by name in the analyser. */",
    "  pops: number",
    "  pushes: number",
    "  /** The AVM versions this encoding is valid in. */",
    "  from: number",
    "  to: number",
    "}",
    "",
    "export const OP_SPECS: readonly OpSpec[] = [",
]
for (code, name, imms, a, r), (f, t) in sorted(rows.items(), key=lambda x: (x[0][0], x[1][0])):
    lines.append(
        f"  {{ code: [{', '.join(hex(c) for c in code)}], name: '{name}', imms: [{', '.join(repr(i) for i in imms)}], pops: {a}, pushes: {r}, from: {f}, to: {t} }},"
    )
lines.append("]")
# `txn` lists only the scalar fields; the field ids (go-algorand's TxnField, fields.go) also count the
# array fields that `txna` reads, each right before its count. Without them every id from 26 on is off.
scalar = [o for o in specs[MAX_VERSION]["Ops"] if o["Name"] == "txn"][0]["ArgEnum"]
arrays = set([o for o in specs[MAX_VERSION]["Ops"] if o["Name"] == "txna"][0]["ArgEnum"])
before = {"NumAppArgs": "ApplicationArgs", "NumAccounts": "Accounts", "NumAssets": "Assets", "NumApplications": "Applications", "NumLogs": "Logs", "NumApprovalProgramPages": "ApprovalProgramPages", "NumClearStateProgramPages": "ClearStateProgramPages"}
assert set(before.values()) == arrays, arrays
txn = []
for name in scalar:
    if name in before:
        txn.append(before[name])
    txn.append(name)
# checked against fields.go at the tag
assert txn.index("OnCompletion") == 25 and txn.index("RekeyTo") == 32 and txn.index("RejectVersion") == 68, txn
lines += ["", "/** txn field ids (go-algorand's TxnField), as `txn`, `gtxn`, `itxn` and `itxn_field` use them. */", "export const TXN_FIELDS: readonly string[] = " + json.dumps(txn)]
with open("src/avm-opcodes.ts", "w", newline="\n") as f:
    f.write("\n".join(lines) + "\n")
print(len(rows), "rows")
