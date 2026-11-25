"""Network policy survives old container namespace recreation without data changes."""
import importlib.util
from pathlib import Path
import subprocess
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location("watch_mptcp", Path(__file__).with_name("watch-mptcp.py"))
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)


class PolicyTests(unittest.TestCase):
    def test_scans_every_namespace_without_recreating_containers(self):
        with patch.object(policy.subprocess, "check_output", return_value="1\n45\n"), \
             patch.object(policy.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run:
            policy.reconcile()
        self.assertEqual([call.args[0] for call in run.call_args_list], [
            ["nsenter", "-t", "1", "-n", "sysctl", "-w", "net.mptcp.enabled=0"],
            ["nsenter", "-t", "45", "-n", "sysctl", "-w", "net.mptcp.enabled=0"]])

    def test_a_live_namespace_failure_is_not_silently_accepted(self):
        with patch.object(policy.subprocess, "check_output", return_value="45\n"), \
             patch.object(policy.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 1),
                                                                 subprocess.CompletedProcess([], 0)]):
            with self.assertRaises(RuntimeError):
                policy.reconcile()

    def test_a_disappeared_container_does_not_break_reconciliation(self):
        with patch.object(policy.subprocess, "check_output", return_value="45\n"), \
             patch.object(policy.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 1),
                                                                 subprocess.CompletedProcess([], 1)]):
            policy.reconcile()

    def test_invalid_pid_cannot_reach_nsenter(self):
        with patch.object(policy.subprocess, "check_output", return_value="--help\n"), \
             patch.object(policy.subprocess, "run") as run:
            with self.assertRaises(RuntimeError):
                policy.reconcile()
        run.assert_not_called()


class WatchTests(unittest.TestCase):
    def test_stream_eof_causes_reconnect_and_cleans_up_child(self):
        child = MagicMock()
        child.poll.return_value = None
        child.stdout.readline.return_value = b""
        selector = MagicMock()
        selector.select.return_value = [object()]
        context = MagicMock()
        context.__enter__.return_value = selector
        with patch.object(policy.subprocess, "Popen", return_value=child), \
             patch.object(policy.selectors, "DefaultSelector", return_value=context), \
             patch.object(policy, "reconcile") as reconcile:
            with self.assertRaises(RuntimeError):
                policy.watch()
        reconcile.assert_called_once()
        child.terminate.assert_called_once()
        child.wait.assert_called_once_with(timeout=5)

    def test_periodic_scan_repairs_a_missed_start_without_an_event(self):
        child = MagicMock()
        child.poll.side_effect = [None, 1, 1]
        selector = MagicMock()
        selector.select.return_value = []
        context = MagicMock()
        context.__enter__.return_value = selector
        with patch.object(policy.subprocess, "Popen", return_value=child), \
             patch.object(policy.selectors, "DefaultSelector", return_value=context), \
             patch.object(policy, "reconcile") as reconcile:
            with self.assertRaises(RuntimeError):
                policy.watch()
        self.assertEqual(reconcile.call_count, 2)
        selector.select.assert_called_once_with(timeout=10)
