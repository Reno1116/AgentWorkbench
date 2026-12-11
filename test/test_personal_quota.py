import importlib.util
from pathlib import Path
import tempfile
import unittest
import json
import subprocess
import sys

spec = importlib.util.spec_from_file_location('quota', Path(__file__).parent.parent / 'integrations' / 'Export-PersonalQuota.py')
quota = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quota)


class PersonalQuotaTests(unittest.TestCase):
    def test_only_subscription_fields_leave_the_hook(self):
        result = quota.build_snapshot({'secret': 'DO_NOT_RETURN', 'rate_limits': {'five_hour': {'used_percentage': 0, 'resets_at': 1800000000}, 'seven_day': {'used_percentage': 100}}})
        self.assertEqual(result['windows'][0]['usedPercent'], 0)
        self.assertEqual(result['windows'][1]['usedPercent'], 100)
        self.assertNotIn('DO_NOT_RETURN', json.dumps(result))

    def test_missing_gateway_and_invalid_never_stamp_as_fresh(self):
        for value in [None, {}, {'spend_limit': {'used_percentage': 5}}, {'five_hour': {'used_percentage': True}}, {'five_hour': {'used_percentage': 101}}, {'five_hour': {'used_percentage': '0'}}]:
            self.assertIsNone(quota.build_snapshot({'rate_limits': value}))

    def test_atomic_export(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'personal-quota.json'
            quota.atomic_write(target, {'schema': 'old'})
            quota.atomic_write(target, {'schema': 'new'})
            self.assertEqual(json.loads(target.read_text())['schema'], 'new')
            self.assertEqual(len(list(Path(folder).iterdir())), 1)

    def test_identical_cached_payload_does_not_refresh_observation_time(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'personal-quota.json'
            old = {'schema': 'agent-dialogue.personal-quota.v1', 'updatedAt': '2026-01-01T00:00:00Z', 'windows': [{'minutes': 300, 'usedPercent': 30}]}
            quota.atomic_write(target, old)
            quota.atomic_write(target, dict(old, updatedAt='2026-01-02T00:00:00Z'))
            self.assertEqual(json.loads(target.read_text())['updatedAt'], old['updatedAt'])

    def test_wrapper_preserves_original_stdin_stdout_stderr_and_exit(self):
        with tempfile.TemporaryDirectory() as folder:
            original = Path(folder) / 'original.py'
            original.write_text('import sys\nb=sys.stdin.buffer.read()\nsys.stdout.buffer.write(b)\nsys.stderr.write("original-error")\nsys.exit(7)\n', encoding='utf-8')
            command = Path(folder) / 'original-command.txt'
            command.write_text('"' + sys.executable + '" "' + str(original) + '"', encoding='utf-8')
            exported = Path(folder) / 'quota.json'
            payload = json.dumps({'rate_limits': {'five_hour': {'used_percentage': 10}}, 'private_path': 'DO_NOT_EXPORT'}).encode('utf-8')
            result = subprocess.run([sys.executable, str(Path(quota.__file__)), '--original-command-file', str(command), '--output', str(exported)], input=payload, capture_output=True)
            self.assertEqual(result.returncode, 7)
            self.assertEqual(result.stdout, payload)
            self.assertEqual(result.stderr, b'original-error')
            self.assertNotIn('DO_NOT_EXPORT', exported.read_text())


if __name__ == '__main__':
    unittest.main()
