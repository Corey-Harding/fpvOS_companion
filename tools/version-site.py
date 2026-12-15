#!/usr/bin/env python3
"""Give the complete deployed module graph and its assets revision-specific URLs,
and name the deployed commit in the page's footer."""
import argparse
from pathlib import Path
import re
import shutil

REPO = 'https://github.com/gehee/fpvOS_companion'


def version_site(site, revision):
    if not re.fullmatch(r'[0-9a-f]{40}', revision):
        raise ValueError('Expected the full Git commit SHA.')
    index = site / 'index.html'
    html = index.read_text()
    entry = '<script type="module" src="app.js"></script>'
    if html.count(entry) != 1:
        raise ValueError('Expected exactly one unversioned application entry point.')
    # Relative imports and import.meta.url asset paths stay within this revision.
    # Root assets remain available for HTML links and previously opened pages.
    prefix = f'releases/{revision}'
    destination = site / prefix
    destination.mkdir(parents=True)
    for source in site.glob('*.js'):
        shutil.copy2(source, destination / source.name)
    for name in ('devices', 'stages', 'transports', 'assets', 'export'):
        if (site / name).is_dir():
            shutil.copytree(site / name, destination / name,
                            ignore=shutil.ignore_patterns('wasm') if name == 'export' else None)
    html = html.replace(entry, f'<script type="module" src="{prefix}/app.js"></script>')
    # Export (export/): its module and styles, from the same revision.
    for unversioned in ('<script type="module" src="export/export-view.js"></script>',
                        '<link rel="stylesheet" href="export/export.css">'):
        if html.count(unversioned) == 1:
            html = html.replace(unversioned, unversioned.replace('"export/', f'"{prefix}/export/'))
    # The footer names the commit this page was deployed from.
    commit = '<span id="site-commit"></span>'
    if html.count(commit) == 1:
        html = html.replace(commit, f'<span id="site-commit">· companion <a href="{REPO}/commit/{revision}">{revision[:7]}</a></span>')
    index.write_text(html)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('site', type=Path)
    parser.add_argument('revision')
    args = parser.parse_args()
    version_site(args.site, args.revision)
