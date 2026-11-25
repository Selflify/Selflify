#!/usr/bin/env python3
"""Reconcile host network policy after Docker restores legacy containers."""
import selectors
import subprocess


def reconcile():
    rows = subprocess.check_output(["lsns", "-t", "net", "-n", "-o", "PID"], text=True).splitlines()
    for row in rows:
        pid = row.strip()
        if not pid.isdigit() or int(pid) < 1:
            raise RuntimeError("Invalid network namespace owner.")
        result = subprocess.run(["nsenter", "-t", pid, "-n", "sysctl", "-w", "net.mptcp.enabled=0"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        if result.returncode:
            # Short-lived containers can disappear during enumeration; recheck live owners.
            exists = subprocess.run(["test", "-e", "/proc/" + pid], check=False)
            if exists.returncode == 0:
                raise RuntimeError("Cannot enforce network namespace policy.")


def watch():
    # Subscribe before the first scan, then rescan periodically to recover missed events.
    child = subprocess.Popen(["docker", "events", "--filter", "type=container", "--filter", "event=start",
                              "--format", "{{.Actor.ID}}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            reconcile()
            while child.poll() is None:
                ready = selector.select(timeout=10)
                if ready and not child.stdout.readline():
                    break
                reconcile()
        raise RuntimeError("Docker event stream closed; service must reconnect.")
    finally:
        if child.poll() is None:
            child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


if __name__ == "__main__":
    watch()
