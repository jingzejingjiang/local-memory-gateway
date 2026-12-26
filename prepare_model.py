"""Build a local ONNX graph with an external vocabulary matrix. Optional public-model download."""
import argparse
import hashlib
import json
import os
from pathlib import Path

MODEL = 'paraphrase-multilingual-MiniLM-L12-v2'
# onnx-community/paraphrase-multilingual-MiniLM-L12-v2-ONNX @ d4c06bf0
EXPECTED = {
    'model.onnx': '6fef515473041f6f40d7e5f630106e59ff50b22e1b1fccae39199b1d9f8ec03a',
    'side.onnx': '89ec417881c12409d665a82b1fbd53a304a54dc5bbafa9506f75e25f33c69a09',
    'side.weights': '1b53192c355a393de4e3eaa86c2f06ed4eb9643491d6e644c2efb23711a1b427',
}


def verify(file):
    with file.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != EXPECTED[file.name]:
            raise SystemExit('Unsupported model or corrupt cache: ' + file.name)


def fingerprint(files):
    return {f.name: [f.stat().st_size, f.stat().st_mtime_ns] for f in files}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument('--download', action='store_true', help='Fetch the pinned public model into an empty cache')
    actions.add_argument('--check', action='store_true', help='Verify all three files without changes')
    args = parser.parse_args()
    base = Path(os.environ.get('MEMORY_HOME') or os.environ.get('ZCODE_MEMORY_HOOK_ROOT')
                or Path(__file__).resolve().parent)
    cache = base / 'model-cache'
    source_dir = Path.home() / '.cache' / 'mcp_memory' / 'onnx_models' / MODEL
    if args.download:
        if source_dir.exists() and any(source_dir.iterdir()):
            raise SystemExit('Model directory already populated. No changes made.')
        from huggingface_hub import snapshot_download
        snapshot_download(
            repo_id='onnx-community/' + MODEL + '-ONNX',
            revision='d4c06bf0d7680171ac30042a1387e1fdb7a90021',
            token=False,
            local_dir=source_dir,
            allow_patterns=['onnx/model.onnx', 'tokenizer.json', 'config.json',
                            'special_tokens_map.json', 'tokenizer_config.json'],
        )
        verify(source_dir / 'onnx' / 'model.onnx')
        print('Model downloaded and ONNX checksum verified.')
        return
    src = source_dir / 'model.onnx'
    if not src.is_file():
        src = source_dir / 'onnx' / 'model.onnx'
    if not src.is_file():
        raise SystemExit('Model missing. Run prepare_model.py --download or complete one hybrid search first.')
    files = [src, cache / 'side.onnx', cache / 'side.weights']
    stamp = cache / 'verified.json'
    verify(src)
    if not args.check and not cache.exists():
        import onnx
        if onnx.__version__ != '1.24.0':
            raise SystemExit('Use onnx==1.24.0 for the one-time conversion')
        model = onnx.load(str(src))
        cache.mkdir(parents=True, exist_ok=False)
        onnx.save_model(model, str(files[1]), save_as_external_data=True,
                        all_tensors_to_one_file=True, location='side.weights',
                        size_threshold=20_000_000)
        for file in files[1:]:
            verify(file)
        with stamp.open('x', encoding='utf8') as f:
            json.dump(fingerprint(files), f)
    else:
        for file in files[1:]:
            verify(file)
        if json.loads(stamp.read_text('utf8')) != fingerprint(files):
            raise SystemExit('Cache metadata changed. Use the original model or a fresh MEMORY_HOME.')
    print('Verified ONNX graph and external weights. Enable mappedEmbeddings in memory.settings.json.')


if __name__ == '__main__':
    main()
