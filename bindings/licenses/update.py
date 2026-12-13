"""Add notices for packages a native build uses that the inventory does not cover yet.

    python3 -I licenses/update.py BUILD_JSON SECTION_TITLE REGISTRY_SRC...

BUILD_JSON is the receipt of `cargo xtask build` (its `packages` map name@version to the
crates.io checksum). REGISTRY_SRC directories hold the unpacked crate sources (for
example `<cargo home>/registry/src/index.crates.io-*`). Existing entries are kept as they
are. New entries are appended to native-sources.json and as one titled section of
NATIVE.txt, with each notice text stored once by SHA-256.

Selection policy (see README.md): MIT when the declared expression offers it, otherwise
the single declared license. Compound expressions, packages without notice files and an
MIT selection without an MIT text stop the update for a manual decision.
"""
import hashlib
import json
import re
import sys
import tomllib
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parents[2] / 'licenses'
NOTICE = re.compile(r'^(licen[cs]e|copying|copyright|notice|authors|unlicense)', re.I)
HEADER = re.compile(r'^===== NOTICE TEXT SHA256 ([0-9a-f]{64}) =====$', re.M)


def sha(data): return hashlib.sha256(data).hexdigest()


def existing_texts(text):
    """Notice texts already in NATIVE.txt, verified against their recorded hashes."""
    texts = {}
    matches = list(HEADER.finditer(text))
    for i, match in enumerate(matches):
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        body = text[match.end() + 1:end]
        # A block is the text plus one blank separator line; sections may follow it.
        body = re.split(r'(?<=\n)\n[^\n]*dependency additions\n', body)[0]
        candidates = [body, body.removesuffix('\n'), body.removesuffix('\n\n')]
        found = next((c for c in candidates if sha(c.encode()) == match[1]), None)
        assert found is not None, f'cannot reproduce notice {match[1]}'
        texts[match[1]] = found
    return texts


CC0 = '7179683e8000e6bdc9bbc60d85edf0a4ac8e76f951857f54fcb775d5886f1309'  # hex-conservative 1.3.0 LICENSE
# The standard MIT text (template copyright line), already recorded in NATIVE.txt.
MIT_TEXT = '002c2696d92b5c8cf956c11072baa58eaf9f6ade995c031ea635c6a1ee342ad1'
# Reviewed by hand (#88): these declare MIT OR Apache-2.0 but neither the package nor its
# recorded source revision publishes a license file. Their entries cite the standard MIT
# text; the copyright holders are the package authors named in the entry.
UNPUBLISHED_MIT = {'reinspiring@0.1.3-rc.1', 'valar-spiral-rs@0.5.3-rc.1'}


def recorded(directory):
    return json.loads((directory / '.cargo_vcs_info.json').read_text())['git']['sha1']


def borrow(directory, package, selected, revision=None, root_only=False):
    """The selected license file at the package's recorded (or a given) source revision."""
    info = directory / '.cargo_vcs_info.json'
    repository = (package.get('repository') or '').removesuffix('.git').rstrip('/')
    if not info.is_file() or not repository.startswith('https://github.com/'):
        return None
    vcs = json.loads(info.read_text())
    revision, path = revision or vcs['git']['sha1'], '' if root_only else vcs.get('path_in_vcs', '')
    names = {'MIT': ['LICENSE-MIT'], 'Apache-2.0': ['LICENSE-APACHE']}
    # MIT where granted; Apache-2.0 when that is the alternative the source revision ships.
    order = [selected] + (['Apache-2.0'] if selected == 'MIT' and 'Apache-2.0' in package.get('license', '') else [])
    for choice in order:
        for directory_name in ([path] if path else []) + ['']:
            for name in names.get(choice, []):
                url = f"https://raw.githubusercontent.com/{repository.removeprefix('https://github.com/')}/{revision}/{directory_name + '/' if directory_name else ''}{name}"
                try:
                    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'zcashjs-licenses'}), timeout=30) as response:
                        return choice, url, response.read()
                except urllib.error.HTTPError as error:
                    if error.code not in (404, 422): raise
    return None


def select(declared):
    options = [part.strip() for part in re.split(r'\s+OR\s+|/', declared)]
    if any(c in declared for c in '()') or ' AND ' in declared or ' WITH ' in declared:
        return None
    return 'MIT' if 'MIT' in options else options[0] if len(options) == 1 else None


def entry_for(key, receipt, registries, texts, new_texts, revisions, fallback):
    """One manifest entry, or a string naming why it needs manual review."""
    name, version = key.rsplit('@', 1)
    directory = next((Path(r) / f'{name}-{version}' for r in registries if (Path(r) / f'{name}-{version}').is_dir()), None)
    if directory is None:
        return f'{key}: source not found in the registry directories'
    package = tomllib.loads((directory / 'Cargo.toml').read_text())['package']
    declared = package.get('license')
    selected = select(declared or '')
    if not declared or selected is None:
        return f'{key}: license expression needs a manual selection: {declared!r}'
    files = sorted(p for p in directory.iterdir() if p.is_file() and NOTICE.match(p.name))
    notices = []
    if not files:
        # As for earlier releases: the license file from the package's own source
        # revision (.cargo_vcs_info.json), or for CC0 its README plus the CC0 text.
        if selected == 'CC0-1.0' and CC0 in texts and (directory / 'README.md').is_file():
            files = [directory / 'README.md']
            notices.append({'source': 'hex-conservative 1.3.0/LICENSE (CC0-1.0 text)', 'sha256': CC0})
        else:
            repository = (package.get('repository') or '').removesuffix('.git').rstrip('/')
            borrowed, note = borrow(directory, package, selected), None
            if borrowed is None and fallback:
                # The recorded revision is not published: the same repository's license
                # file at a sibling package's revision from this update.
                for revision in revisions.get(repository, []):
                    borrowed = borrow(directory, package, selected, revision=revision, root_only=True)
                    if borrowed:
                        note = f'recorded revision {recorded(directory)} is not published; same file at {revision}'
                        break
            if borrowed is None and key in UNPUBLISHED_MIT and selected == 'MIT' and MIT_TEXT in texts:
                notices.append({'source': 'standard MIT text (no license file published by the package or its source)',
                                'sha256': MIT_TEXT})
            elif borrowed is None:
                return f'{key}: no packaged or source-revision notice ({declared})'
            else:
                selected, url, data = borrowed
                if note is None:
                    revisions.setdefault(repository, []).append(url.split('/')[5])
                notices.append({'url': url, 'sha256': sha(data), **({'note': note} if note else {})})
                if sha(data) not in texts:
                    new_texts[sha(data)] = data.decode('utf-8')
    elif selected == 'MIT' and not any(re.search(r'mit', p.name, re.I) or b'Permission is hereby granted' in p.read_bytes() for p in files):
        return f'{key}: MIT selected but no MIT text packaged'
    for path in reversed(files):
        data = path.read_bytes()
        notices.insert(0, {'path': path.name, 'sha256': sha(data)})
        if sha(data) not in texts:
            new_texts[sha(data)] = data.decode('utf-8')  # verbatim, including CRLF
    return {'name': name, 'version': version, 'declaredLicense': declared, 'selectedLicense': selected,
            'authors': package.get('authors', []),
            'source': package.get('repository') or package.get('homepage') or f'https://crates.io/crates/{name}',
            'archiveSha256': receipt['packages'][key]['checksum'], 'notices': notices}


def main():
    receipt_path, title, *registries = sys.argv[1:]
    receipt = json.loads(Path(receipt_path).read_text())
    manifest_path, native_path = HERE / 'native-sources.json', HERE / 'NATIVE.txt'
    manifest = json.loads(manifest_path.read_text())
    with native_path.open(newline='') as handle:
        native = handle.read()
    texts = existing_texts(native)
    known = {f"{p['name']}@{p['version']}" for p in manifest['packages']}
    missing = sorted(key for key in receipt['packages'] if key not in known)
    new_texts, revisions, results = {}, {}, {}
    for fallback in (False, True):
        for key in missing:
            if not isinstance(results.get(key), dict):
                results[key] = entry_for(key, receipt, registries, texts, new_texts, revisions, fallback)
    problems = [r for r in results.values() if isinstance(r, str)]
    if problems:
        sys.exit('\n'.join(['manual review needed:'] + problems))
    added = [results[key] for key in missing]
    if not added:
        print(json.dumps({'added': 0})); return
    manifest['packages'] += added
    section = [f'\n{title}\n']
    for entry in added:
        section += [f"\nPACKAGE {entry['name']} {entry['version']}", f"SOURCE {entry['source']}",
                    f"ARCHIVE SHA256 {entry['archiveSha256']}", f"DECLARED {entry['declaredLicense']}",
                    f"SELECTED {entry['selectedLicense']}", f"AUTHORS {', '.join(entry['authors'])}"]
        section += [f"NOTICE {n.get('path') or n.get('url') or n['source']} SHA256 {n['sha256']}"
                    + (f" ({n['note']})" if n.get('note') else '') for n in entry['notices']]
    section.append('')
    for digest in sorted(new_texts):
        section += [f'\n===== NOTICE TEXT SHA256 {digest} =====', new_texts[digest]]
    updated = native + ('' if native.endswith('\n') else '\n') + '\n'.join(section).lstrip('\n') + '\n'
    # Every earlier and new notice must still reproduce its hash before anything is written.
    assert existing_texts(updated).keys() == texts.keys() | new_texts.keys()
    native_path.write_text(updated, newline='')
    manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({'added': len(added), 'newTexts': len(new_texts), 'packages': len(manifest['packages'])}))


if __name__ == '__main__':
    main()
