"""Regression tests for the native smoke harness's server ownership.

The harness must never leak an OpenCode server: a replacement booted after a
failed readiness check used to outlive the scenario, keeping its port and
blocking temporary-directory cleanup on Windows.
"""

import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import native_smoke


class FakeProcess:
    """A Popen stand-in that records how it was reaped."""

    def __init__(self, name, refuse_terminate=False):
        self.name = name
        self.pid = abs(hash(name)) % 100_000
        self.refuse_terminate = refuse_terminate
        self.terminated = False
        self.killed = False
        self.waits = 0
        self.returncode = None

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated = True
        if not self.refuse_terminate:
            self.returncode = 0

    def kill(self):
        self.killed = True
        self.returncode = -9

    def wait(self, timeout=None):
        self.waits += 1
        if self.returncode is None:
            if self.refuse_terminate and not self.killed:
                raise subprocess.TimeoutExpired(self.name, timeout)
            self.returncode = 0
        return self.returncode


def fake_retry(check, seconds):
    """One attempt, then the real timeout verdict — no real waiting."""
    if check():
        return True
    raise AssertionError(f"Timed out waiting for {check.__name__}")


def run_case(version, timeout, first_ready, second_ready, refuse_first=False):
    """Boot until ready with fakes; returns (error, spawned, ready_process, reports)."""
    original = native_smoke.retry
    native_smoke.retry = fake_retry
    processes = [FakeProcess("A", refuse_terminate=refuse_first), FakeProcess("B")]
    spawned = []
    reports = []
    attempts = {"count": 0}

    def spawn():
        process = processes[len(spawned)]
        return process

    def ready():
        attempts["count"] += 1
        outcome = first_ready if attempts["count"] == 1 else second_ready
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    error = None
    process = None
    try:
        process = native_smoke.boot_until_ready(
            spawn, ready, timeout, lambda: reports.append(True), spawned, sleep=lambda _: None)
    except BaseException as raised:
        error = raised
    finally:
        native_smoke.stop_all(spawned)
        native_smoke.retry = original
    return error, spawned, process, reports, processes


def assert_reaped(process):
    assert process.poll() is not None, f"{process.name} was left running"
    assert process.waits >= 1, f"{process.name} was never waited for"


def test_both_attempts_time_out_reaps_both():
    for version, timeout in ((1, 140), (2, 60)):
        error, spawned, process, reports, processes = run_case(version, timeout, False, False)
        assert isinstance(error, AssertionError), error
        assert process is None
        assert spawned == processes, spawned
        assert_reaped(processes[0])
        assert_reaped(processes[1])
        assert reports == [True], reports
        print(f"PASS v{version}: both readiness checks fail, both servers reaped, timeout propagates")


def test_second_attempt_succeeds_and_survives_until_teardown():
    for version, timeout in ((1, 140), (2, 60)):
        error, spawned, process, reports, processes = run_case(version, timeout, False, True)
        assert error is None, error
        assert process is processes[1]
        assert spawned == processes
        # A reaped first server, and the replacement reaped by the teardown.
        assert_reaped(processes[0])
        assert_reaped(processes[1])
        assert reports == []
        print(f"PASS v{version}: a successful second boot is returned and reaped at teardown")


def test_refused_terminate_is_killed_and_waited():
    for version, timeout in ((1, 140), (2, 60)):
        error, spawned, process, reports, processes = run_case(version, timeout, False, True, refuse_first=True)
        assert error is None, error
        assert processes[0].terminated and processes[0].killed, processes[0].__dict__
        # The kill fallback must wait, or the port stays taken.
        assert processes[0].waits >= 2, processes[0].waits
        assert_reaped(processes[0])
        assert_reaped(processes[1])
        print(f"PASS v{version}: a server that refuses to terminate is killed and waited for")


def test_non_assertion_error_in_second_check_reaps_and_propagates():
    for version, timeout in ((1, 140), (2, 60)):
        boom = ValueError("endpoint exploded")
        error, spawned, process, reports, processes = run_case(version, timeout, False, boom)
        assert error is boom, error
        assert process is None
        assert_reaped(processes[0])
        assert_reaped(processes[1])
        assert reports == [True], reports
        print(f"PASS v{version}: a non-timeout failure in the second check propagates and reaps")


def test_stop_all_never_masks_a_failure():
    class Exploding:
        pid = 4242

        def poll(self):
            raise RuntimeError("poll exploded")

    native_smoke.stop_all([Exploding()])
    print("PASS: a cleanup failure is reported without raising")


if __name__ == "__main__":
    test_both_attempts_time_out_reaps_both()
    test_second_attempt_succeeds_and_survives_until_teardown()
    test_refused_terminate_is_killed_and_waited()
    test_non_assertion_error_in_second_check_reaps_and_propagates()
    test_stop_all_never_masks_a_failure()
    print("PASS harness ownership")
