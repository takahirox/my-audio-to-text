#!/usr/bin/env python3
"""Verify the staged asset inventory and native runtimes inside the APK."""
from hashlib import sha256
from pathlib import Path
import json
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
from graph_assets import FORBIDDEN_SUFFIXES  # noqa: E402

with ZipFile(sys.argv[1]) as apk:
    names = set(apk.namelist())
    inventory_file = 'assets/asset-inventory.json'
    inventory = json.loads(apk.read(inventory_file))
    assert {name for name in names if name.startswith('assets/')} == {
        'assets/' + entry['path'] for entry in inventory
    } | {inventory_file}
    for entry in inventory:
        path = entry['path']
        assert Path(path).suffix.lower() not in FORBIDDEN_SUFFIXES and '.onnx_data' not in path
        data = apk.read('assets/' + path)
        assert (len(data), sha256(data).hexdigest()) == (entry['bytes'], entry['sha256']), path
    for name in ('AndroidManifest.xml', 'assets/model-sources.json', 'assets/android/native-notices.txt',
                 'assets/extension/moonshine-small-ja-assets.json', 'assets/web/licenses/moonshine.txt'):
        assert name in names, name
    libraries = {name for name in names if name.startswith('lib/')}
    assert libraries == {
        f'lib/{arch}/{library}' for arch in ('arm64-v8a', 'x86_64')
        for library in ('libmoonshine-jni.so', 'libmoonshine.so', 'libonnxruntime.so')
    }
    print(f'Checked {len(inventory)} assets and {len(libraries)} native libraries.')
