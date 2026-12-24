"""The files a thesis's main file pulls in (`list_thesis_files`, W4-01).

A thesis is usually one main file that joins its chapters with `\\input`,
`\\include` or `\\subfile`. This module finds those commands, outside comments,
in document order, so that the whole thesis can be audited one file at a time.
Like TeX without the `import` package, every name is relative to the main
file's directory, also inside an included file.

- `\\input{name}` and the primitive form `\\input name` read `name.tex` when the
  name has no extension, otherwise the name as given;
- `\\include{name}` always reads `name.tex`;
- `\\subfile{name}` (the `subfiles` package) reads `name.tex` without an extension.

Only `.tex` files are listed: an `\\input` of a `.tikz` or `.sty` file is not a
chapter. The verbatim-like environments of `latex.SKIP_ENVIRONMENTS` are not
searched, so a listing that shows an `\\input` is not followed.
"""

import re
from collections.abc import Iterator
from pathlib import PurePosixPath

from latex_mcp.latex import SKIP_ENVIRONMENTS

# Followed at most this deep, and at most this many files in all.
MAX_DEPTH = 8
MAX_FILES = 200

_COMMAND = re.compile(
    r"\\(?P<command>input|include|subfile)(?![A-Za-z@])\s*"
    r"(?:\{(?P<braced>[^{}]*)\}|(?P<bare>[^\s{}%\\]+))"
)
_VERBATIM = sorted(
    (re.escape(name) for name in SKIP_ENVIRONMENTS if "verbatim" in name or name in {
        "lstlisting", "minted", "comment"
    }),
    key=len,
    reverse=True,
)  # fmt: skip
_SKIPPED = re.compile(
    r"\\begin\{(?P<env>" + "|".join(_VERBATIM) + r")\}.*?\\end\{(?P=env)\}", re.DOTALL
)


def strip_comments(source: str) -> str:
    """The source with every comment (from an unescaped `%` to the end of its
    line) removed; the line breaks stay."""
    lines = []
    for line in source.split("\n"):
        cut = len(line)
        i = 0
        while i < len(line):
            if line[i] == "\\":
                i += 2
                continue
            if line[i] == "%":
                cut = i
                break
            i += 1
        lines.append(line[:cut])
    return "\n".join(lines)


def included_names(source: str) -> Iterator[tuple[str, str]]:
    """Each `(command, name)` the source includes, in order, outside comments and
    verbatim environments."""
    text = _SKIPPED.sub("", strip_comments(source))
    for match in _COMMAND.finditer(text):
        name = (match.group("braced") or match.group("bare") or "").strip()
        if name:
            yield match.group("command"), name


def file_name(command: str, name: str) -> str | None:
    """The `.tex` file the command reads, relative to the main file's directory,
    or None for a file that is not LaTeX source."""
    path = PurePosixPath(name.replace("\\", "/"))
    if command == "include" or not path.suffix:
        return f"{name}.tex"
    return name if path.suffix.lower() == ".tex" else None
