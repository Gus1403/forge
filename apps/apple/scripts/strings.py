#!/usr/bin/env python3
"""Writes Resources/Localizable.xcstrings from scripts/es.json and fails when a string in the sources has no Spanish.

Run after changing any text: python3 scripts/strings.py   (--check writes nothing)"""
import json, pathlib, re, sys

root = pathlib.Path(__file__).resolve().parent.parent
es = json.loads((root / 'scripts/es.json').read_text())
literal = r'"((?:[^"\\]|\\.)*)"'
calls = re.compile(r'(?:String\(localized: |\b(?:Text|Button|Label|Section|Toggle|LabeledContent|TextField|title|line|StatusView\(symbol: "[^"]*", title|action|return|navigationTitle|alert|confirmationDialog)(?:\(|: | ))' + literal)
found = {}
for path in sorted((root / 'Sources').rglob('*.swift')):
    if 'Core' in path.parts: continue
    for n, text in enumerate(path.read_text().split('\n'), 1):
        if text.strip().startswith('//'): continue
        # A Swift interpolation is a format argument in the catalog's key
        for raw in calls.findall(text):
            key = re.sub(r'\\\(Int\([^()]*(?:\([^()]*\))?[^()]*\)\)|\\\(model\.needsCount\)|\\\(status\)', '%lld', raw)
            key = re.sub(r'\\\([^()]*(?:\([^()]*\))*[^()]*\)', '%@', key)
            if re.search('[A-Za-z]', key): found.setdefault(key, f'{path.relative_to(root)}:{n}')
skip = {'Forge', 'forge://pair?…', 'faceid', 'touchid', 'lock', 'main'}
missing = {k: v for k, v in found.items() if k not in es and k not in skip}
unused = [k for k in es if k not in found]
for key, where in missing.items(): print(f'no Spanish: {key!r} ({where})')
for key in unused: print(f'unused: {key!r}')
if missing or unused: sys.exit(1)
out = {'sourceLanguage': 'en', 'version': '1.0', 'strings': {
    key: {'localizations': {'es': {'stringUnit': {'state': 'translated', 'value': es[key]}}}} for key in sorted(es)}}
text = json.dumps(out, ensure_ascii=False, indent=2) + '\n'
target = root / 'Resources/Localizable.xcstrings'
if '--check' in sys.argv:
    if target.read_text() != text: sys.exit('Localizable.xcstrings is out of date')
else: target.write_text(text)
print(f'{len(es)} strings, en + es')
