"""Outage notification lifecycle with no messaging transport."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from common import maintenance_result, read


class MaintenanceNotices(unittest.TestCase):
    def test_retries_and_restarts_stay_quiet_until_recovery(self):
        with tempfile.TemporaryDirectory() as folder, patch('common.notify') as notify:
            config = {'state': folder}
            maintenance_result(config, 'nightly', True)
            first_key = notify.call_args.args[1]
            maintenance_result(config, 'nightly', True)
            self.assertEqual(notify.call_count, 1)
            maintenance_result(config, 'nightly', False)
            self.assertEqual(notify.call_count, 2)
            maintenance_result(config, 'nightly', False)
            self.assertEqual(notify.call_count, 2)
            maintenance_result(config, 'nightly', True)
            self.assertEqual(notify.call_count, 3)
            self.assertNotEqual(notify.call_args.args[1], first_key)
            self.assertTrue(read(Path(folder)/'maintenance-status/nightly.json')['failed'])

    def test_failed_enqueue_retries_the_same_incident(self):
        with tempfile.TemporaryDirectory() as folder, patch('common.notify', side_effect=[RuntimeError(), None]) as notify:
            config = {'state': folder}
            with self.assertRaises(RuntimeError):
                maintenance_result(config, 'nightly', True)
            first_key = notify.call_args.args[1]
            maintenance_result(config, 'nightly', True)
            self.assertEqual(notify.call_args.args[1], first_key)
            self.assertTrue(read(Path(folder)/'maintenance-status/nightly.json')['notified'])

    def test_jobs_have_independent_outages(self):
        with tempfile.TemporaryDirectory() as folder, patch('common.notify') as notify:
            config = {'state': folder}
            maintenance_result(config, 'nightly', True)
            maintenance_result(config, 'deploy', True)
            self.assertEqual(notify.call_count, 2)
            maintenance_result(config, 'deploy', False)
            maintenance_result(config, 'nightly', True)
            self.assertEqual(notify.call_count, 2)


if __name__ == '__main__':
    unittest.main()
