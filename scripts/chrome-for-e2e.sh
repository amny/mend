#!/bin/sh
# Starts the installed Chrome for the E2E tests on macOS, without its stdout and stderr.
#
# About 20 seconds after launch, Chrome starts GoogleUpdater, which inherits those pipes and can
# outlive Chrome by minutes. Playwright waits for the pipes to close, so the run would hang after
# its last test. To see Chrome's own error output, remove the redirection below.
exec "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" "$@" >/dev/null 2>&1
