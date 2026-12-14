"""Exact text dump of a wallet SQLite file, for committed fixtures (*.db files are ignored).

Usage: sqlite-dump.py dump <db> <out.sql> | sqlite-dump.py check <db> <out.sql>
Objects are emitted in sqlite_schema (creation) order with their stored SQL, rows with
their rowids, then sqlite_sequence and user_version. `check` loads the dump into memory
and compares schema (as a set: sqlite_sequence is placed where SQLite creates it), every row (with rowid) and user_version to the original.
"""
import sqlite3
import sys


def lit(v):
    if v is None:
        return 'NULL'
    if isinstance(v, bytes):
        return "X'" + v.hex() + "'"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return repr(v)
    return "'" + v.replace("'", "''") + "'"


def tables(db):
    return [r for r in db.execute(
        "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid")]


def rowid_table(sql):
    return 'WITHOUT ROWID' not in sql.upper()


def rows(db, name, sql):
    cols = [r[1] for r in db.execute(f'PRAGMA table_info("{name}")')]
    sel = ','.join(f'"{c}"' for c in cols)
    if rowid_table(sql):
        return cols, list(db.execute(f'SELECT _rowid_,{sel} FROM "{name}" ORDER BY _rowid_'))
    return cols, list(db.execute(f'SELECT {sel} FROM "{name}" ORDER BY 1'))


def dump(db):
    out = ['PRAGMA foreign_keys=OFF;', 'BEGIN;']
    for (sql,) in db.execute(
            "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid"):
        out.append(sql + ';')
    for name, sql in tables(db):
        cols, data = rows(db, name, sql)
        names = ','.join(f'"{c}"' for c in cols)
        for r in data:
            if rowid_table(sql):
                out.append(f'INSERT INTO "{name}"(_rowid_,{names}) VALUES({",".join(map(lit, r))});')
            else:
                out.append(f'INSERT INTO "{name}"({names}) VALUES({",".join(map(lit, r))});')
    if db.execute("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").fetchone():
        out.append('DELETE FROM sqlite_sequence;')
        for n, s in db.execute('SELECT name,seq FROM sqlite_sequence ORDER BY name'):
            out.append(f'INSERT INTO sqlite_sequence(name,seq) VALUES({lit(n)},{s});')
    out.append(f'PRAGMA user_version={db.execute("PRAGMA user_version").fetchone()[0]};')
    out.append('COMMIT;')
    return '\n'.join(out) + '\n'


def snapshot(db):
    schema = sorted(db.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema'))
    data = {name: rows(db, name, sql) for name, sql in tables(db)}
    seq = list(db.execute('SELECT * FROM sqlite_sequence ORDER BY name')) if db.execute(
        "SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").fetchone() else []
    return schema, data, seq, db.execute('PRAGMA user_version').fetchone()[0]


mode, src, out = sys.argv[1:]
db = sqlite3.connect(f'file:{src}?mode=ro', uri=True)
if mode == 'dump':
    open(out, 'w').write(dump(db))
else:
    mem = sqlite3.connect(':memory:', isolation_level=None)
    mem.executescript(open(out).read())
    assert snapshot(mem) == snapshot(db), 'dump does not reproduce the file'
    print('identical')
