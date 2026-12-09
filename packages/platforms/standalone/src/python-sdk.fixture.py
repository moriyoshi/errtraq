"""Driven by python-sdk.e2e.test.ts: a real sentry-sdk talking to a loopback Errtraq ingest app.

Line numbers matter: the test asserts the frames this file produces. Edit with care.
"""

import os

import sentry_sdk


def lookup(key):
    return {}[key]


def load_config():
    try:
        lookup("missing")
    except KeyError as cause:
        raise ValueError("config is broken") from cause


def main():
    sentry_sdk.init(
        dsn=os.environ["ERRTRAQ_DSN"],
        release="py-e2e@1",
        environment="e2e",
        debug=True,
        traces_sample_rate=0.0,
        send_default_pii=False,
    )
    sentry_sdk.set_tag("suite", "python-e2e")
    sentry_sdk.set_user({"id": "u-42", "email": "py@example.com"})
    sentry_sdk.set_context("deploy", {"region": "test-1"})
    for _ in range(2):
        try:
            load_config()
        except ValueError:
            sentry_sdk.capture_exception()
    sentry_sdk.capture_message("hello from python", level="warning")
    sentry_sdk.flush(timeout=20)


if __name__ == "__main__":
    main()
