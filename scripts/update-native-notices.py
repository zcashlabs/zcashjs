"""Bring the native notice inventory in line with the locked Rust dependency graph.

    python3 -I scripts/update-native-notices.py --previous REV --title TITLE [--check]

The graph is every registry and git package of the bindings/, bindings/lightwire and
bindings/transparent-address locks, read with `cargo metadata --locked --offline
--all-features` (run `cargo fetch --locked` in each first). REV is the git revision whose
locks the inventory last matched: an entry for a package version that was in REV's locks
and is in none of the current ones is removed; entries for neither (the retained baseline
inventory) are kept as they are. A git package whose locked source or revision changed is
replaced.

Each missing package gets an entry derived from its source: a registry crate's unpacked
source, after its .crate archive is checked against the locked checksum, through the
selection and notice rules of bindings/licenses/update.py; a git crate's checkout, after
its HEAD is checked against the locked full revision. A git crate's own notice files are
used (symlinks resolved inside the checkout), else the license files at its repository
root at that revision, cited by URL. New entries are appended to native-sources.json and
as one titled section of NATIVE.txt; removed packages and the notice texts only they used
are deleted. Every remaining notice must reproduce its hash. bindings/licenses/ is
written and licenses/ receives an identical copy. With --check nothing is written and the
exit status says whether the inventory is current.
"""
import argparse
import hashlib
import importlib.util
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LICENSES = ROOT / 'bindings/licenses'
WORKSPACES = ['bindings', 'bindings/lightwire', 'bindings/transparent-address']
CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index'
GIT = re.compile(r'^git\+(https://[^/@?#\\]+/[^@?#\\]+)\?rev=([0-9a-f]{40})#([0-9a-f]{40})$')

sys.dont_write_bytecode = True  # keep bindings/licenses/ free of __pycache__
spec = importlib.util.spec_from_file_location('update', LICENSES / 'update.py')
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)
sha = update.sha

# Reviewed for #453: declares MIT OR Apache-2.0, but neither the package nor its
# repository (jp4g/wallet-libraries at the locked revision) has a license file. As for
# update.UNPUBLISHED_MIT, the entry cites the standard MIT text; the copyright holders are
# the package authors.
GIT_UNPUBLISHED_MIT = {'zakura-pq-keys@0.0.1'}


def git_source(source):
    match = GIT.match(source)
    if not match or match[2] != match[3] or any(part in ('.', '..') for part in match[1].split('/')):
        sys.exit(f'unaccepted git source: {source}')
    return match[1], match[2]


def lock_packages(text):
    return {f"{p['name']}@{p['version']}": p for p in tomllib.loads(text)['package'] if 'source' in p}


def graph():
    """name@version -> (metadata package, lock entry) for every locked non-path package."""
    packages = {}
    for workspace in WORKSPACES:
        lock = lock_packages((ROOT / workspace / 'Cargo.lock').read_text())
        metadata = json.loads(subprocess.run(
            ['cargo', 'metadata', '--locked', '--offline', '--all-features', '--format-version', '1'],
            cwd=ROOT / workspace, check=True, capture_output=True, text=True).stdout)
        found = {f"{p['name']}@{p['version']}": p for p in metadata['packages'] if p['source']}
        assert found.keys() == lock.keys(), f'{workspace}: metadata and lock disagree'
        for key, package in found.items():
            assert package['source'] == lock[key]['source'], key
            if key in packages:
                assert packages[key][1]['source'] == lock[key]['source'] \
                    and packages[key][1].get('checksum') == lock[key].get('checksum'), f'{key}: differs between locks'
            packages[key] = (package, lock[key])
    return packages


def previous(revision):
    keys = set()
    for workspace in WORKSPACES:
        text = subprocess.run(['git', '-C', str(ROOT), 'show', f'{revision}:{workspace}/Cargo.lock'],
                              check=True, capture_output=True, text=True).stdout
        keys |= lock_packages(text).keys()
    return keys


def matches(entry, lock):
    if lock['source'].startswith('git+'):
        url, revision = git_source(lock['source'])
        return entry.get('archiveSha256', 0) is None and entry['source'] == url and entry.get('revision') == revision
    return lock['source'] == CRATES_IO and entry.get('archiveSha256') == lock['checksum'] and 'revision' not in entry


def registry_entry(key, package, lock, texts, new_texts, revisions, fallback):
    directory = Path(package['manifest_path']).parent
    registry = directory.parent
    archive = registry.parent.parent / 'cache' / registry.name / f'{directory.name}.crate'
    if sha(archive.read_bytes()) != lock['checksum']:
        sys.exit(f'{key}: {archive} does not match the locked checksum')
    receipt = {'packages': {key: {'checksum': lock['checksum']}}}
    result = update.entry_for(key, receipt, [registry], texts, new_texts, revisions, fallback)
    if isinstance(result, str) and package['license'] == 'MIT':
        # As for tonic-prost-build: a single-license crate whose repository keeps one
        # LICENSE file, taken from the package's recorded source revision.
        vcs = json.loads((directory / '.cargo_vcs_info.json').read_text())['git']
        repository = (package.get('repository') or '').removesuffix('.git').rstrip('/')
        if repository.startswith('https://github.com/'):
            url = f"https://raw.githubusercontent.com/{repository.removeprefix('https://github.com/')}/{vcs['sha1']}/LICENSE"
            request = update.urllib.request.Request(url, headers={'User-Agent': 'zcashjs-licenses'})
            try:
                with update.urllib.request.urlopen(request, timeout=30) as response:
                    data = response.read()
            except update.urllib.error.HTTPError as error:
                if error.code not in (404, 422):
                    raise
                return result
            if b'Permission is hereby granted' not in data:
                return f'{key}: {url} is not an MIT text'
            if sha(data) not in texts:
                new_texts[sha(data)] = data.decode('utf-8')
            return {'name': package['name'], 'version': package['version'], 'declaredLicense': 'MIT',
                    'selectedLicense': 'MIT', 'authors': package['authors'],
                    'source': package.get('repository') or package.get('homepage') or f"https://crates.io/crates/{package['name']}",
                    'archiveSha256': lock['checksum'], 'notices': [{'url': url, 'sha256': sha(data)}]}
    return result


def git_entry(key, package, lock, texts, new_texts):
    url, revision = git_source(lock['source'])
    directory = Path(package['manifest_path']).parent.resolve()
    checkout = next((p for p in [directory, *directory.parents] if (p / '.git').exists()), None)
    if checkout is None:
        return f'{key}: no git checkout'
    head = subprocess.run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], check=True,
                          capture_output=True, text=True).stdout.strip()
    if head != revision:
        return f'{key}: checkout {checkout} is at {head}, not {revision}'
    declared = package['license'] or ''
    selected = update.select(declared)
    if not declared or selected is None:
        return f'{key}: license expression needs a manual selection: {declared!r}'

    def files(where):
        found = []
        for path in sorted(p for p in where.iterdir() if update.NOTICE.match(p.name)):
            resolved = path.resolve()
            if not resolved.is_relative_to(checkout) or not resolved.is_file():
                return f'{key}: {path} leaves the checkout or is not a file'
            found.append((path, resolved.read_bytes()))
        return found

    own = files(directory)
    if isinstance(own, str):
        return own
    notices, used = [], own
    if own:
        notices = [{'path': path.name, 'sha256': sha(data)} for path, data in own]
    else:
        root = files(checkout)
        if isinstance(root, str):
            return root
        repository = url.removesuffix('.git')
        if root and repository.startswith('https://github.com/'):
            raw = f"https://raw.githubusercontent.com/{repository.removeprefix('https://github.com/')}/{revision}"
            notices = [{'url': f'{raw}/{path.name}', 'sha256': sha(data)} for path, data in root]
            used = root
        elif selected == 'CC0-1.0' and update.CC0 in texts and (directory / 'README.md').is_file():
            used = [(directory / 'README.md', (directory / 'README.md').read_bytes())]
            notices = [{'path': 'README.md', 'sha256': sha(used[0][1])},
                       {'source': 'hex-conservative 1.3.0/LICENSE (CC0-1.0 text)', 'sha256': update.CC0}]
        elif (key in update.UNPUBLISHED_MIT or key in GIT_UNPUBLISHED_MIT) and selected == 'MIT' \
                and update.MIT_TEXT in texts:
            notices = [{'source': 'standard MIT text (no license file published by the package or its source)',
                        'sha256': update.MIT_TEXT}]
        else:
            return f'{key}: no packaged or repository notice ({declared})'
    if selected == 'MIT' and used and not any(re.search(r'mit', p.name, re.I) or b'Permission is hereby granted' in d
                                              for p, d in used):
        return f'{key}: MIT selected but no MIT text'
    for _, data in used:
        if sha(data) not in texts:
            new_texts[sha(data)] = data.decode('utf-8')
    entry = {'name': package['name'], 'version': package['version'], 'declaredLicense': declared,
             'selectedLicense': selected, 'authors': package['authors'], 'source': url, 'revision': revision}
    repository = (package.get('repository') or '').removesuffix('.git').rstrip('/')
    if repository and repository != url.removesuffix('.git'):
        entry['upstream'] = repository
    return {**entry, 'archiveSha256': None, 'notices': notices}


def block(entry, separator=', '):
    if entry['archiveSha256'] is None:
        archive = f"none: git dependency at revision {entry['revision']}" \
            + (f", a fork of {entry['upstream']}" if entry.get('upstream') else '')
    else:
        archive = entry['archiveSha256']
    lines = [f"PACKAGE {entry['name']} {entry['version']}", f"SOURCE {entry['source']}", f'ARCHIVE SHA256 {archive}',
             f"DECLARED {entry['declaredLicense']}", f"SELECTED {entry['selectedLicense']}",
             f"AUTHORS {separator.join(entry['authors'])}"]
    return lines + [f"NOTICE {n.get('path') or n.get('url') or n['source']} SHA256 {n['sha256']}"
                    + (f" ({n['note']})" if n.get('note') else '') for n in entry['notices']]


def remove_text_blocks(native, digests):
    """NATIVE.txt without the notice-text blocks (header, text, separator) of digests."""
    found = list(update.HEADER.finditer(native))
    cuts = []
    for i, match in enumerate(found):
        if match[1] not in digests:
            continue
        end = found[i + 1].start() if i + 1 < len(found) else len(native)
        body = re.split(r'(?<=\n)\n[^\n]*dependency additions\n', native[match.end() + 1:end])[0]
        cuts.append((match.start(), match.end() + 1 + len(body)))
    for start, end in reversed(cuts):
        native = native[:start] + native[end:]
    return native


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--previous', required=True)
    parser.add_argument('--title', required=True)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    assert 'dependency additions' in args.title, 'section titles end in "dependency additions"'
    manifest_path, native_path = LICENSES / 'native-sources.json', LICENSES / 'NATIVE.txt'
    for name in ('native-sources.json', 'NATIVE.txt'):
        assert (ROOT / 'licenses' / name).read_bytes() == (LICENSES / name).read_bytes(), f'licenses/{name} differs'
    manifest = json.loads(manifest_path.read_text())
    with open(native_path, newline='') as handle:
        native = handle.read()
    texts = update.existing_texts(native)
    packages, before = graph(), previous(args.previous)

    kept, removed = [], []
    for entry in manifest['packages']:
        key = f"{entry['name']}@{entry['version']}"
        current = packages.get(key)
        if current and matches(entry, current[1]) or not current and key not in before:
            kept.append(entry)
        else:
            removed.append(entry)
    covered = {f"{e['name']}@{e['version']}" for e in kept}
    missing = sorted(key for key in packages if key not in covered)

    new_texts, revisions, results = {}, {}, {}
    for fallback in (False, True):
        for key in missing:
            if isinstance(results.get(key), dict):
                continue
            package, lock = packages[key]
            if lock['source'].startswith('git+'):
                results[key] = git_entry(key, package, lock, texts, new_texts)
            else:
                results[key] = registry_entry(key, package, lock, texts, new_texts, revisions, fallback)
    problems = [r for r in results.values() if isinstance(r, str)]
    if problems:
        sys.exit('\n'.join(['manual review needed:'] + problems))
    added = [results[key] for key in missing]
    summary = {'added': len(added), 'removed': len(removed),
               'replaced': len({f"{e['name']}@{e['version']}" for e in removed} & set(missing))}
    if args.check:
        print(json.dumps(summary))
        sys.exit(1 if added or removed else 0)
    if not added and not removed:
        print(json.dumps(summary))
        return

    for entry in removed:
        # The retained baseline inventory separates authors with '; ', later sections with ', '.
        text = next((t for t in ('\n'.join(block(entry, s)) + '\n' for s in (', ', '; ')) if native.count(t) == 1), '')
        assert text, f"cannot locate the NATIVE.txt block of {entry['name']} {entry['version']}"
        native = native.replace(text + '\n', '', 1) if native.count(text + '\n') == 1 else native.replace(text, '', 1)
    referenced = {n['sha256'] for e in kept + added for n in e['notices']}
    orphaned = {n['sha256'] for e in removed for n in e['notices']} - referenced
    native = remove_text_blocks(native, orphaned)
    if added:
        section = [f'\n{args.title}\n']
        for entry in added:
            section += [''] + block(entry)
        section.append('')
        for digest in sorted(new_texts):
            section += [f'\n===== NOTICE TEXT SHA256 {digest} =====', new_texts[digest]]
        native = native + ('' if native.endswith('\n') else '\n') + '\n'.join(section).lstrip('\n') + '\n'
    # Every notice text that stays or is added still reproduces its hash, each referenced once.
    after = update.existing_texts(native)
    assert after.keys() == (texts.keys() - orphaned) | new_texts.keys()
    assert referenced <= after.keys(), 'unrecorded notice text'
    manifest['packages'] = kept + added
    data = json.dumps(manifest, indent=2) + '\n'
    for directory in (LICENSES, ROOT / 'licenses'):
        (directory / 'NATIVE.txt').write_text(native, newline='')
        (directory / 'native-sources.json').write_text(data)
    summary.update(packages=len(manifest['packages']), newTexts=len(new_texts), removedTexts=len(orphaned))
    print(json.dumps(summary))


if __name__ == '__main__':
    main()
