"""Compatibility entry point; implementation lives in tools/setup_models.py."""

if __package__:
    from .tools.setup_models import ROOT, install, main
else:
    from tools.setup_models import ROOT, install, main

if __name__ == "__main__":
    main()
