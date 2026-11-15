"""Compatibility entry point; implementation is recording/processors/cloud.py."""

if __package__:
    from .recording.processors.cloud import *  # noqa: F403 - legacy imports
    from .recording.processors.cloud import main
else:
    from recording.processors.cloud import *  # noqa: F403 - legacy imports
    from recording.processors.cloud import main

if __name__ == "__main__":
    main()
