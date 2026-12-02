#!/usr/bin/env python3
"""Stage the shared, pinned graph application without any model weights."""
from pathlib import Path
import json
import shutil
import subprocess
import sys

from build_desktop_resources import EXTENSION
from graph_assets import ROOT, copy_graph_resources, inventory


def stage(target):
    if target.exists():
        shutil.rmtree(target)
    copy_graph_resources(target)
    # AAPT expands .gz assets while packaging. Preserve the pinned bytes under
    # .tgz and serve them at the same URLs the shared runtime requests.
    for archive in (target / 'web').rglob('*.tar.gz'):
        archive.rename(archive.with_name(archive.name.removesuffix('.tar.gz') + '.tgz'))
    for name in EXTENSION:
        destination = target / 'extension' / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / 'extension' / name, destination)
    for pattern in ('*-assets.json', '*-cache.js'):
        for source in sorted((ROOT / 'extension').glob(pattern)):
            shutil.copy2(source, target / 'extension' / source.name)
    (target / 'desktop').mkdir()
    for name in ('management.html', 'management.js', 'management.css', 'graph.js',
                 'graph-runtime.js', 'playback-source.js', 'focused-output.js', 'models.js', 'session.js', 'library-state.js'):
        shutil.copy2(ROOT / 'desktop' / name, target / 'desktop' / name)
    shutil.copytree(ROOT / 'android/web', target / 'android')
    sources = subprocess.check_output(['node', 'scripts/desktop-model-sources.mjs'], cwd=ROOT)
    (target / 'model-sources.json').write_bytes(sources)
    entries = inventory(target)
    (target / 'asset-inventory.json').write_text(json.dumps(entries, indent=2) + '\n')
    print(f'Staged {len(entries)} Android graph assets without model weights.')


if __name__ == '__main__':
    stage(Path(sys.argv[1]).resolve())
