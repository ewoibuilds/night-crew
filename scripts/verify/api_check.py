"""Lists the breaking changes to a package's public API between two source trees.

Usage: python -I api_check.py BASE_DIR CANDIDATE_DIR PACKAGE

Both trees are read with griffe's static analysis; no code of either tree is imported or run.
Exit 0: no breaking change. Exit 1: breaking changes, one per line. Exit 2: a wrong call.
A tree that cannot be read ends with Python's own error, which fails the check as well.
"""

import sys

import griffe


def load(package: str, root: str) -> griffe.Object:
    return griffe.load(
        package,
        search_paths=[root],
        allow_inspection=False,
        try_relative_path=False,
        find_stubs_package=False,
    )


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        print("usage: api_check.py BASE_DIR CANDIDATE_DIR PACKAGE", file=sys.stderr)
        return 2
    base, candidate, package = argv[1:]
    old = load(package, base)
    new = load(package, candidate)
    breakages = [breakage.explain() for breakage in griffe.find_breaking_changes(old, new)]
    for line in breakages:
        print(line)
    return 1 if breakages else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
