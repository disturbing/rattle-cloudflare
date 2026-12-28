"""Exchange hosted observations without sharing deploy access."""
import os
import sys
import time
import http.client
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rattle"))
import check

MANIFEST = Path("assumptions.json")
CACHE = Path(".wrangler/observations/hosted.json")
URL = "https://raw.githubusercontent.com/disturbing/rattle-cloudflare/refs/heads/cloudflare-observations/hosted.json"
DAY = 86400


def due(data, hashes, path, now):
    """Weekly planning leaves eight days for scheduling delays and the next run."""
    ttl = data["sources"]["hosted"]["ttl_seconds"]
    records = check.evidence(path, "hosted", ttl, hashes, [], now)
    for key, item in data["assumptions"].items():
        record = records.get(key)
        if not record:
            return True
        lifetime = min(ttl, record["ttl"], item.get("max_age_seconds", ttl))
        if record["at"] + lifetime <= now + 8 * DAY:
            return True
    return False


def import_shared(data, hashes, cache, incoming, now):
    # Check each digest independently. A dependency upgrade may invalidate only one probe.
    ttl = data["sources"]["hosted"]["ttl_seconds"]
    old = check.evidence(cache, "hosted", ttl, hashes, [], now)
    fresh = check.evidence(incoming, "hosted", ttl, hashes, [], now)
    if not fresh:
        raise ValueError("No matching hosted samples")
    for key, record in fresh.items():
        previous = old.get(key)
        if previous:
            if previous["at"] >= record["at"]:
                continue
            if previous["status"] == "contradicted" and record["status"] == "unavailable":
                continue
        old[key] = record
    check.save(cache, dict(version=1, environment="hosted", records=old))


def sync():
    data, hashes = check.load(MANIFEST)
    try:
        with TemporaryDirectory() as folder:
            incoming = Path(folder) / "hosted.json"
            with urllib.request.urlopen(URL, timeout=8) as response:
                content = response.read(65537)
                if len(content) > 65536:
                    raise ValueError("Unexpected report size")
                incoming.write_bytes(content)
            import_shared(data, hashes, CACHE, incoming, int(time.time()))
            print("Read shared hosted evidence. Observation times are unchanged.")
    except (OSError, ValueError, TypeError, KeyError, http.client.HTTPException) as error:
        print("WARNING: Shared hosted evidence unavailable. Keeping the cache.",
              type(error).__name__, file=sys.stderr)


def credentials(env):
    return bool(env.get("CLOUDFLARE_ACCOUNT_ID") and
                (env.get("CLOUDFLARE_API_TOKEN") or
                 (env.get("CLOUDFLARE_API_KEY") and env.get("CLOUDFLARE_EMAIL"))))


def main(args):
    if args == ["due"]:
        data, hashes = check.load(MANIFEST)
        print("due=" + str(due(data, hashes, CACHE, int(time.time()))).lower())
        return 0
    if args == ["sync"]:
        sync()
        return 0
    if args == ["live"]:
        if not credentials(os.environ):
            print("Hosted observation skipped. Use npm run sync:hosted for read-only access. "
                  "Live runs need an explicit Cloudflare account ID and API credentials.", file=sys.stderr)
            return 2
        return check.main(["observe", str(MANIFEST), "--environment", "hosted", "--evidence", str(CACHE),
                           "--", "node", "contracts/cloudflare/observe.mjs", "hosted"])
    raise SystemExit("Use sync, due or live")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
