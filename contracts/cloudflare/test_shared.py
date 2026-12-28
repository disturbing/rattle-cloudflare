"""Exercise scheduling and public evidence import without Cloudflare or network access."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import shared
from shared import DAY, check


class SharedEvidence(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cache = Path(folder.name) / 'cache.json'
        self.remote = Path(folder.name) / 'remote.json'
        self.data = dict(sources={'hosted': dict(ttl_seconds=30 * DAY)}, assumptions={'a': {}})
        self.hashes = {'a': 'v1'}

    def record(self, path, at, status='passed', env='hosted', digest='v1'):
        result = dict(at=at, status=status, detail='sample', digest=digest, ttl=30 * DAY)
        check.save(path, dict(version=1, environment=env, records={'a': result}))

    def sync(self):
        shared.import_shared(self.data, self.hashes, self.cache, self.remote, 50 * DAY)

    def test_weekly_planning(self):
        def due(day):
            return shared.due(self.data, self.hashes, self.cache, day * DAY)
        self.assertTrue(due(1))
        self.record(self.cache, DAY)
        self.assertFalse(due(22))
        self.assertTrue(due(23))
        self.assertTrue(due(29))
        self.hashes['a'] = 'v2'
        self.assertTrue(due(2))

    def test_copy_preserves_age_and_rejects_wrong_source_version_and_future(self):
        self.record(self.remote, DAY)
        self.sync()
        self.assertEqual(check.read(self.cache), check.read(self.remote))
        original = self.cache.read_bytes()
        for change in [dict(env='local'), dict(digest='v2'), dict(at=51 * DAY)]:
            self.record(self.remote, **dict({'at': 2 * DAY}, **change))
            with self.assertRaises(ValueError):
                self.sync()
            self.assertEqual(self.cache.read_bytes(), original)

    def test_old_pass_or_outage_does_not_clear_a_counterexample(self):
        self.record(self.cache, 3 * DAY, 'contradicted')
        for day, status in [(2, 'passed'), (4, 'unavailable'), (5, 'passed')]:
            self.record(self.remote, day * DAY, status)
            self.sync()
            expected = 'passed' if day == 5 else 'contradicted'
            self.assertEqual(check.read(self.cache)['records']['a']['status'], expected)

    def test_no_fallback_to_interactive_login(self):
        account = dict(CLOUDFLARE_ACCOUNT_ID='example')
        self.assertFalse(shared.credentials(account))
        self.assertFalse(shared.credentials(dict(account, CLOUDFLARE_API_KEY='example')))
        self.assertTrue(shared.credentials(dict(account, CLOUDFLARE_API_TOKEN='example')))
        self.assertTrue(shared.credentials(dict(account, CLOUDFLARE_API_KEY='example',
                                                 CLOUDFLARE_EMAIL='a@example.test')))


if __name__ == '__main__':
    unittest.main()
