"""Runs pytest with the library imported from one folder only, and can measure which lines of some files ran.

Usage: python -I base_tests.py LIBRARY_DIR [COVERAGE_RC COVERAGE_JSON] -- PYTEST_ARGS...

Started with -I, Python puts neither the current folder, the script's folder nor PYTHONPATH on sys.path, so
LIBRARY_DIR, put first here, is where the library is imported from. With COVERAGE_RC, coverage.py measures the run
with that config file (which names its data file and the files to measure) and writes its JSON report to
COVERAGE_JSON; a run that measured nothing writes a report without files. The exit code is pytest's.
Exit 64: a wrong call.
"""

import os
import sys

WRONG_CALL = 64


def run_pytest(args):
    import pytest

    return int(pytest.main(args))


def measured(rc, report, args):
    import coverage

    cov = coverage.Coverage(config_file=rc)
    cov.start()
    try:
        code = run_pytest(args)
    finally:
        cov.stop()
        cov.save()
    try:
        cov.json_report(outfile=report)
    except Exception as error:
        # coverage.py names it NoDataError in every version; only "nothing was measured" becomes an empty report.
        if type(error).__name__ != "NoDataError":
            raise
        with open(report, "w", encoding="utf-8") as out:
            out.write('{"files": {}}')
    return code


def main(argv):
    if "--" not in argv:
        print("usage: base_tests.py LIBRARY_DIR [COVERAGE_RC COVERAGE_JSON] -- PYTEST_ARGS...", file=sys.stderr)
        return WRONG_CALL
    split = argv.index("--")
    head, args = argv[:split], argv[split + 1 :]
    if len(head) not in (1, 3) or not os.path.isabs(head[0]):
        print("base_tests.py: give an absolute LIBRARY_DIR, and COVERAGE_RC with COVERAGE_JSON or neither", file=sys.stderr)
        return WRONG_CALL
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [head[0]] + [path for path in sys.path if path and os.path.abspath(path) != here]
    if len(head) == 3:
        return measured(head[1], head[2], args)
    return run_pytest(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
