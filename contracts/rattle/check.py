#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Track sampled evidence for external dependencies, separate from a proof verdict."""

import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path


def require(ok, message):
    if not ok:
        raise ValueError(message)


def unique(pairs):
    require(len(dict(pairs)) == len(pairs), "duplicate JSON key")
    return dict(pairs)


def read(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)


def names(items):
    return (isinstance(items, dict) and items and
            all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", key) for key in items))


def positive(value):
    return type(value) is int and value > 0


def strings(items):
    return (isinstance(items, list) and items and all(isinstance(s, str) and s.strip() for s in items)
            and len(items) == len(set(items)))


def load(path):
    data = read(path)
    root = path.resolve().parent

    def local(name):
        file = (root / name).resolve()
        require(not Path(name).is_absolute() and file.is_relative_to(root), "path outside project")
        return file

    require(set(data) == {"version", "sources", "assumptions", "claims"} and
            type(data["version"]) is int and data["version"] == 1, "expected manifest version 1")
    for group in ("sources", "assumptions", "claims"):
        require(names(data[group]), "invalid or empty " + group)
    for key, source in data["sources"].items():
        require(isinstance(source, dict) and set(source) <= {"ttl_seconds", "optional", "refresh_hint"}
                and positive(source.get("ttl_seconds")) and type(source.get("optional", False)) is bool
                and strings([source.get("refresh_hint", "refresh")]), "bad source: " + key)
    require(any(not src.get("optional") for src in data["sources"].values()), "need a required source")
    hashes = {}
    for key, item in data["assumptions"].items():
        require(set(item) - {"max_age_seconds"} == {"statement", "observer"} and
                strings([item["statement"]]) and strings(item["observer"]) and
                positive(item.get("max_age_seconds", 1)), "bad assumption: " + key)
        files = [hashlib.sha256(local(f).read_bytes()).hexdigest() for f in item["observer"]]
        definition = json.dumps([key, item, files], sort_keys=True).encode()
        hashes[key] = hashlib.sha256(definition).hexdigest()
    used = set()
    for key, claim in data["claims"].items():
        require(set(claim) == {"statement", "source", "anchor", "requires"} and
                all(strings([claim[k]]) for k in ("statement", "source", "anchor")) and
                strings(claim["requires"]) and set(claim["requires"]) <= hashes.keys(), "bad claim: " + key)
        source = local(claim["source"]).read_text(encoding="utf-8")
        require(source.count(claim["anchor"]) == 1, "missing or ambiguous source anchor: " + key)
        used.update(claim["requires"])
    require(used == hashes.keys(), "unreferenced assumption")
    return data, hashes


def sample(command, environment, ids):
    # The user supplies a trusted command explicitly. Never execute a path from a manifest.
    request = dict(environment=environment, nonce=secrets.token_hex(24), assumptions=sorted(ids))
    try:
        proc = subprocess.run(command, input=json.dumps(request).encode(), stdout=subprocess.PIPE,
                              check=True, timeout=900)
        reply = json.loads(proc.stdout, object_pairs_hook=unique)
        require(reply["nonce"] == request["nonce"] and reply["environment"] == environment,
                "wrong observation source or challenge")
        results = reply["results"]
        require(isinstance(results, dict) and results.keys() == ids.keys(), "unexpected observer IDs")
        for result in results.values():
            require(set(result) == {"status", "detail"} and strings([result["detail"]]) and
                    result["status"] in ("passed", "contradicted", "unavailable"), "bad observation")
        return results
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        print("Observer failed or returned an invalid response", file=sys.stderr)
        return {key: dict(status="unavailable", detail="Observer failed") for key in ids}


def save(path, record):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(json.dumps(record, indent=2).encode())
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def evidence(path, environment, ttl, hashes, command, now):
    records = {}
    if path.exists():
        old = read(path)
        if old["environment"] == environment and type(old["version"]) is int and old["version"] == 1:
            records = old["records"]
            require(isinstance(records, dict), "bad evidence")
            for record in records.values():
                require(record["status"] in ("passed", "contradicted", "unavailable") and
                        positive(record["at"]) and positive(record["ttl"]) and
                        strings([record["detail"]]), "bad observation record")
        elif command:
            raise ValueError("use a separate evidence file for each source")
    current = {k: v for k, v in records.items() if k in hashes and v["digest"] == hashes[k]
               and positive(v["at"]) and v["at"] <= now}
    if command:
        for key, result in sample(command, environment, hashes).items():
            if result["status"] == "unavailable" and current.get(key, {}).get("status") == "contradicted":
                continue  # An outage cannot retract a counterexample.
            current[key] = dict(result, digest=hashes[key], at=now, ttl=ttl)
        save(path, dict(version=1, environment=environment, records=current))
    return current


def summarize(items):
    states = {item["status"] for item in items}
    if "contradicted" in states:
        return "contradicted"
    return "observed" if states == {"observed"} else "unconfirmed"


def assess(record, ttl, now):
    if not record:
        return dict(status="unconfirmed", detail="Missing, future or mismatched evidence")
    expires = record["at"] + min(ttl, record["ttl"])
    status, detail = "unconfirmed", record["detail"]
    if record["status"] == "contradicted":
        status = "contradicted"
    elif record["status"] == "passed":
        if now < expires:
            status = "observed"
        else:
            detail = "Expired"
    return dict(status=status, detail=detail, observed_at=record["at"], expires_at=expires)


def report(data, observations, now, strict=False):
    assumptions, claims, warnings = {}, {}, []
    for key, item in data["assumptions"].items():
        sources, blocking = {}, []
        for env, results in observations.items():
            source = data["sources"][env]
            ttl = source["ttl_seconds"]
            sources[env] = assess(results.get(key), min(ttl, item.get("max_age_seconds", ttl)), now)
            state = sources[env]
            if not strict and source.get("optional") and state["status"] == "unconfirmed":
                warnings.append(dict(source=env, assumption=key, reason=state["detail"],
                                     claims=[c for c, v in data["claims"].items() if key in v["requires"]],
                                     suggestion=source.get("refresh_hint", "Refresh " + env + " evidence.")))
            else:
                blocking.append(state)
        assumptions[key] = dict(status=summarize(blocking), sources=sources)
    for key, claim in data["claims"].items():
        claims[key] = dict(claim, status=summarize(assumptions[k] for k in claim["requires"]))
    return dict(assumptions=assumptions, claims=claims, warnings=warnings)


def main(argv, now=time.time):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["observe", "check"])
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--environment", action="append", required=True)
    parser.add_argument("--evidence", type=Path, action="append", required=True)
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--strict", action="store_true", help="require optional sources too")
    split = argv.index("--") if "--" in argv else len(argv)
    args = parser.parse_args(argv[:split])
    command = argv[split + 1:]
    try:
        data, hashes = load(args.manifest)
        envs = args.environment
        require(len(envs) == len(set(envs)) == len(args.evidence) and
                set(envs) <= data["sources"].keys(), "pair each known source with one evidence file")
        require((args.action == "observe" and command and len(envs) == 1) or
                (args.action == "check" and split == len(argv)), "observe one source with -- COMMAND")
        start = int(now())
        records = {env: evidence(path, env, data["sources"][env]["ttl_seconds"], hashes, command, start)
                   for env, path in zip(envs, args.evidence)}
        if not command:
            # Omitting a required path must never make a dependency disappear.
            for env in data["sources"]:
                records.setdefault(env, {})
        result = report(data, records, int(now()), strict=args.strict or bool(command))
        if args.json:
            print(json.dumps(result, indent=2))
        else:
            for key, item in result["assumptions"].items():
                for env, state in item["sources"].items():
                    expiry = ""
                    if state["status"] == "observed":
                        stamp = datetime.fromtimestamp(state["expires_at"], timezone.utc)
                        expiry = "until " + stamp.isoformat()
                    print(env, key, state["status"], expiry, "-", ascii(state["detail"]))
            for warning in result["warnings"]:
                print("WARNING", warning["source"], warning["assumption"], "-",
                      ascii(warning["reason"]), ascii(warning["suggestion"]), file=sys.stderr)
            for key, claim in result["claims"].items():
                print("dependencies for", key, claim["status"], "-", ascii(claim["statement"]))
        return {"observed": 0, "contradicted": 1, "unconfirmed": 2}[summarize(result["claims"].values())]
    except (KeyError, TypeError, ValueError, OverflowError, OSError) as error:
        print("Invalid assumptions or evidence:", error, file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
