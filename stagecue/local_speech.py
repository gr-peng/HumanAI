"""Compatibility entry point; implementation is recording/processors/speech.py."""

if __package__:
    from .recording.processors.speech import *  # noqa: F403 - legacy imports
    from .recording.processors.speech import main
else:
    from recording.processors.speech import *  # noqa: F403 - legacy imports
    from recording.processors.speech import main

if __name__ == "__main__":
    main()
