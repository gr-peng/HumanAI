"""Compatibility entry point; implementation is recording/processors/repair.py."""

if __package__:
    from .recording.processors.repair import *  # noqa: F403 - legacy imports
    from .recording.processors.repair import main
else:
    from recording.processors.repair import *  # noqa: F403 - legacy imports
    from recording.processors.repair import main

if __name__ == "__main__":
    main()
