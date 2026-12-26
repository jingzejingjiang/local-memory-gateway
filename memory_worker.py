"""Process-local policy for shared memory. Preserve conflicts involving curated notes."""
import os
import json
from pathlib import Path


def select_graph(path):
    # A missing or replaced cache must never prevent access to the stock model.
    directory = os.environ.get('MEMORY_MAPPED_DIR')
    if not directory or not isinstance(path, (str, Path)):
        return path
    cache = Path(directory)
    source = Path(path)
    graph = cache / 'side.onnx'
    files = [source, graph, cache / 'side.weights']
    try:
        if source.name != 'model.onnx' or any(f.is_symlink() for f in files):
            return path
        verified = json.loads((cache / 'verified.json').read_text('utf8'))
        identity = {f.name: [f.stat().st_size, f.stat().st_mtime_ns] for f in files}
        if identity == verified:
            return str(graph)
    except (OSError, ValueError):
        pass
    return path


def configure_runtime(count):
    """Limit this upstream module's sessions only. Leave other ORT users alone."""
    from mcp_memory_service.embeddings import onnx_embeddings as embeddings

    runtime = embeddings.ort

    class LocalRuntime:
        def __getattr__(self, name):
            return getattr(runtime, name)

        def InferenceSession(self, path, sess_options=None, **kwargs):
            if count and sess_options is None:
                sess_options = runtime.SessionOptions()
                sess_options.intra_op_num_threads = count
                sess_options.inter_op_num_threads = 1
                sess_options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            graph = select_graph(path)
            if graph != path:
                try:
                    return runtime.InferenceSession(graph, sess_options=sess_options, **kwargs)
                except Exception:
                    # Stock session remains the fallback if external data is unsupported.
                    pass
            return runtime.InferenceSession(path, sess_options=sess_options, **kwargs)

    embeddings.ort = LocalRuntime()


def detect(self, new_hash, new_content, embedding):
    matches = _original(self, new_hash, new_content, embedding)
    if not matches:
        return matches
    def document(key):
        row = self.conn.execute("SELECT memory_type FROM memories WHERE content_hash=?", (key,)).fetchone()
        return row is not None and row[0] == "document"
    if not document(new_hash):
        return matches
    return [match for match in matches if not document(match["existing_hash"])]

if __name__ == "__main__":
    from mcp_memory_service.cli.main import main

    threads = int(os.environ.get("MEMORY_EMBEDDING_THREADS", "0"))
    if os.environ.get('MEMORY_COMPACT_TOKENIZER') == '1':
        import sys
        from mcp_memory_service.embeddings import onnx_embeddings as embeddings
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from compact_tokenizer import CompactTokenizer
        sys.path.pop(0)
        embeddings.Tokenizer = CompactTokenizer
    if threads or os.environ.get('MEMORY_MAPPED_DIR'):
        configure_runtime(threads)
    if os.environ.get('MEMORY_SKIP_DOCUMENT_CONFLICTS') == '1':
        from mcp_memory_service.storage.mixins.metadata import MetadataMixin
        _original = MetadataMixin._detect_conflicts
        MetadataMixin._detect_conflicts = detect
    main()
