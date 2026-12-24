"""``python -m cslope ...``: the ``cslope`` command."""

import sys

from .cli import main

if __name__ == "__main__":
    sys.exit(main())
