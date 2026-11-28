"""Sends the events the Python half of the Workers SDK end-to-end run asserts on.

Usage: python3 sdk-python.py <dsn>
"""

import sys

import sentry_sdk


def first_failure(index):
    raise KeyError(f"py first failure {index}")


def second_failure():
    raise ValueError("py second failure")


sentry_sdk.init(dsn=sys.argv[1], release="fixture-release", traces_sample_rate=0)
for i in range(3):
    try:
        first_failure(i)
    except KeyError as error:
        sentry_sdk.capture_exception(error)
try:
    second_failure()
except ValueError as error:
    sentry_sdk.capture_exception(error)
sentry_sdk.capture_message("py fixture message")
sentry_sdk.flush(15)
print("python sentry-sdk", sentry_sdk.VERSION)
