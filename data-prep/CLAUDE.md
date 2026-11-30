# data-prep

Formatting and type checking:

- `uv run ruff format .` - format all Python files
- `uv run ruff check .` - lint (config in `pyproject.toml`)
- `uv run mypy .` - type check (config in `pyproject.toml`)

A `PostToolUse` hook (`.claude/settings.json` at the repo root) runs all three automatically against any `data-prep/*.py` file Claude edits or writes, and feeds failures back into the session so they get fixed immediately.

`get_region()` in `region.py` returns a `Region` NamedTuple, not a bare tuple - consume it via attribute access (`region.bbox`), never positional unpacking, so a future field reorder can't silently misassign a caller's variables.
