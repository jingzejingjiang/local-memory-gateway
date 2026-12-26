"""Build only the reviewed portable files. Never traverse the home directory."""
from hashlib import sha256
from pathlib import Path
import re
import sys
import zipfile

ROOT = Path(__file__).resolve().parent
FILES = """
.gitignore README.md README.en.md LICENSE NOTICE prepare_model.py requirements.txt memory.settings.example.json
memory.mjs memory-config.mjs memory-stdio.mjs lazy-memory-mcp.mjs
worker-channel.mjs response-budget.mjs quick_memory.py memory_worker.py
test_idle_isolated.py test_quick_memory.py test-budget.mjs test-gateway.mjs
test-search.mjs test-quick-memory.mjs build-source.py
memory_index.py test_index.py compact_tokenizer.py test_compact_tokenizer.py
memory_vocab.py bridge/desktop_windows.go bridge/go.mod bridge/main.go bridge/main_test.go .github/workflows/build.yml
""".split()


def pack(output):
    files = {}
    for name in FILES:
        path = ROOT / name
        if '..' in Path(name).parts or not path.is_relative_to(ROOT) or path.resolve() != path or path.is_symlink():
            raise ValueError(name)
        raw = path.read_bytes()
        data = raw.decode('utf-8-sig').replace('\r\n', '\n')
        if re.search(r'(?i)(?:[a-z]:[/\\]+users[/\\]|/home/[a-z0-9_.-]+/|-----BEGIN [A-Z ]*PRIVATE KEY|(?:sk|ghp)[-_][a-z0-9_-]{20,})', data):
            raise ValueError('Review local identifiers in ' + name)
        files[name] = data.encode('utf8')
    with zipfile.ZipFile(output, 'x') as archive:
        for name, data in sorted(files.items()):
            item = zipfile.ZipInfo(name)
            item.create_system = 3
            item.external_attr = 0o100644 << 16
            archive.writestr(item, data, compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(output) as archive:
        if archive.testzip() or {name:archive.read(name) for name in archive.namelist()} != files:
            raise RuntimeError('Archive verification failed')
    print(sha256(output.read_bytes()).hexdigest(), output.name)


if __name__ == '__main__':
    pack(Path(sys.argv[1]))
