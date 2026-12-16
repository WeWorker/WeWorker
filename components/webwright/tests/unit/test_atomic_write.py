from __future__ import annotations

import json
import threading
import time
from pathlib import Path

from webwright.server.records import atomic_write_json


def test_long_record_name_does_not_expand_the_temporary_path(tmp_path, monkeypatch):
    target = tmp_path / ("a" * 64 + "-1.json")
    replace = Path.replace
    sources = []

    def inspect(source, destination):
        assert source.parent == target.parent
        assert len(source.name) <= 30
        assert source != destination
        sources.append(source)
        return replace(source, destination)

    monkeypatch.setattr(Path, "replace", inspect)
    for step in (1, 2):
        atomic_write_json(target, {"step": step})
        assert json.loads(target.read_text(encoding="utf-8")) == {"step": step}
    assert len(set(sources)) == 2
    assert not any(source.exists() for source in sources)


def test_atomic_write_json_handles_concurrent_readers(tmp_path: Path) -> None:
    target = tmp_path / "concurrent.json"
    target.write_text('{"init": true}', encoding="utf-8")

    stop_reading = False
    read_count = 0

    def background_reader() -> None:
        nonlocal read_count
        while not stop_reading:
            try:
                _ = target.read_text(encoding="utf-8")
                read_count += 1
            except OSError:
                pass
            time.sleep(0.001)

    thread = threading.Thread(target=background_reader, daemon=True)
    thread.start()

    try:
        for i in range(50):
            atomic_write_json(target, {"step": i})
            time.sleep(0.002)
    finally:
        stop_reading = True
        thread.join(timeout=2)

    assert read_count > 0
    assert target.is_file()
