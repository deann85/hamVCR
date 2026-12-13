#!/usr/bin/env python3
"""
Builds and signs hamVCR's download area: the apt repository plus plain downloads, as static files
for https://hamvcr.com (the hamvcr-web container serves them).

    python3 packaging/make-repo.py dist/hamvcr_0.1.0_all.deb --out ~/hamvcr.com/public
    python3 packaging/make-repo.py --out DIR          # just re-sign / refresh

Written (keep old files in apt/pool and download/: people can still fetch them):
    apt/pool/main/h/hamvcr/hamvcr_<ver>_all.deb
    apt/dists/stable/{Release,InRelease,Release.gpg}, apt/dists/stable/main/binary-*/Packages{,.gz}
    hamvcr-archive-keyring.{gpg,asc}   the public signing key
    download/hamvcr_<ver>_all.deb, download/hamvcr_all.deb (latest), download/SHA256SUMS
    latest.json                        {"version", "published", "notes", "sha256"}
    install.sh                         the one-line installer

Options: --gnupghome DIR (default ~/.hamvcr-signing), --notes "text".
Adapted from allstarVCR's packaging/make-repo.py (MIT, Copyright (c) 2026 Jason Wills KO4DDG).
Standard library + the gpg command.
"""
import argparse
import email.utils
import functools
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ARCHES = ["all", "amd64", "arm64", "armhf", "i386"]
SUITE = "stable"
COMPONENT = "main"
PACKAGE = "hamvcr"


# ------------------------------------------------------------------ .deb reading
def deb_control(path):
    """Returns the control file text of a .deb (an ar archive holding control.tar.*)."""
    with open(path, "rb") as f:
        if f.read(8) != b"!<arch>\n":
            raise ValueError(f"{path}: not a .deb")
        while True:
            hdr = f.read(60)
            if len(hdr) < 60:
                break
            name = hdr[:16].decode().strip().rstrip("/")
            size = int(hdr[48:58].decode().strip())
            data = f.read(size)
            if size % 2:
                f.read(1)
            if name.startswith("control.tar"):
                with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as t:
                    for m in t.getmembers():
                        if m.name in ("./control", "control"):
                            return t.extractfile(m).read().decode()
    raise ValueError(f"{path}: no control file")


def parse_control(text):
    fields, key = {}, None
    for line in text.splitlines():
        if line.startswith((" ", "\t")) and key:
            fields[key] += "\n" + line
        elif ":" in line:
            key, val = line.split(":", 1)
            fields[key] = val.strip()
    return fields


# ------------------------------------------------------------------ Debian version compare
def _order(c):
    if c == "~":
        return -1
    if c.isdigit():
        return 0
    if c.isalpha():
        return ord(c)
    return ord(c) + 256


def _cmp_part(a, b):
    while a or b:
        na = re.match(r"^[^\d]*", a).group(0)
        nb = re.match(r"^[^\d]*", b).group(0)
        for i in range(max(len(na), len(nb))):
            ca = _order(na[i]) if i < len(na) else 0
            cb = _order(nb[i]) if i < len(nb) else 0
            if ca != cb:
                return -1 if ca < cb else 1
        a, b = a[len(na):], b[len(nb):]
        da = re.match(r"^\d*", a).group(0)
        db = re.match(r"^\d*", b).group(0)
        if int(da or 0) != int(db or 0):
            return -1 if int(da or 0) < int(db or 0) else 1
        a, b = a[len(da):], b[len(db):]
    return 0


def version_key(v):
    epoch, _, rest = v.rpartition(":") if ":" in v else ("0", "", v)
    upstream, _, rev = rest.rpartition("-") if "-" in rest else (rest, "", "0")
    return (int(epoch or 0), upstream, rev)


def vcmp(a, b):
    ea, ua, ra = version_key(a)
    eb, ub, rb = version_key(b)
    if ea != eb:
        return -1 if ea < eb else 1
    return _cmp_part(ua, ub) or _cmp_part(ra, rb)


# ------------------------------------------------------------------ helpers
def hashes(data):
    return {"MD5Sum": hashlib.md5(data).hexdigest(), "SHA256": hashlib.sha256(data).hexdigest()}


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode())


_MSYS = None


def gpg_path(p):
    """Git for Windows' gpg (MSYS) only understands /c/Users/...; native gpg (Gpg4win, Linux) takes the path as is."""
    global _MSYS
    p = os.path.abspath(p)
    if os.name != "nt":
        return p
    if _MSYS is None:
        out = subprocess.run(["gpg", "--version"], capture_output=True, text=True).stdout
        _MSYS = bool(re.search(r"^Home: /", out, re.M))
    if _MSYS and re.match(r"^[A-Za-z]:", p):
        return "/" + p[0].lower() + p[2:].replace("\\", "/")
    return p


def gpg(home, *args, inp=None):
    home = gpg_path(home)
    cmd = ["gpg", "--homedir", home, "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", "", *args]
    r = subprocess.run(cmd, input=inp, capture_output=True)
    if r.returncode:
        sys.exit(f"gpg failed: {' '.join(args[:2])}\n{r.stderr.decode(errors='replace')}")
    return r.stdout


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("debs", nargs="*", help=".deb files to add")
    ap.add_argument("--out", required=True, help="the site's public folder (or a staging copy of it)")
    ap.add_argument("--gnupghome", default=os.environ.get("HAMVCR_GNUPGHOME", os.path.expanduser("~/.hamvcr-signing")))
    ap.add_argument("--notes", default="", help="release notes (latest.json)")
    a = ap.parse_args()

    out = os.path.abspath(a.out)
    repo = os.path.join(out, "apt")
    pool = os.path.join(repo, "pool", COMPONENT, PACKAGE[0], PACKAGE)
    dl = os.path.join(out, "download")
    os.makedirs(pool, exist_ok=True)
    os.makedirs(dl, exist_ok=True)

    listing = gpg(a.gnupghome, "--list-secret-keys", "--with-colons").decode()
    fpr = next((l.split(":")[9] for l in listing.splitlines() if l.startswith("fpr:")), None)
    if not fpr:
        sys.exit(f"No signing key in {a.gnupghome}")

    for deb in a.debs:
        fields = parse_control(deb_control(deb))
        if fields.get("Package") != PACKAGE:
            sys.exit(f"{deb}: package is {fields.get('Package')!r}, expected {PACKAGE!r}")
        dest = os.path.join(pool, os.path.basename(deb))
        if os.path.exists(dest):
            with open(dest, "rb") as x, open(deb, "rb") as y:
                if x.read() != y.read():
                    sys.exit(f"{os.path.basename(deb)} is already published with different contents. Bump the version instead.")
        shutil.copyfile(deb, dest)
        shutil.copyfile(deb, os.path.join(dl, os.path.basename(deb)))
        print(f"added {os.path.basename(deb)} ({fields['Version']})")

    entries, versions = [], {}
    for name in sorted(os.listdir(pool)):
        if not name.endswith(".deb"):
            continue
        p = os.path.join(pool, name)
        with open(p, "rb") as f:
            data = f.read()
        ctl = deb_control(p).strip("\n")
        versions[parse_control(ctl)["Version"]] = name
        h = hashes(data)
        rel = os.path.relpath(p, repo).replace(os.sep, "/")
        entries.append(f"{ctl}\nFilename: {rel}\nSize: {len(data)}\nMD5sum: {h['MD5Sum']}\nSHA256: {h['SHA256']}\n")
    if not entries:
        sys.exit("No packages yet. Pass a .deb built by packaging/build-deb.sh")
    packages = "\n".join(entries).encode()

    dist = os.path.join(repo, "dists", SUITE)
    files = {}
    for arch in ARCHES:
        rel = f"{COMPONENT}/binary-{arch}"
        write(os.path.join(dist, rel, "Packages"), packages)
        gz = gzip.compress(packages, mtime=0)
        write(os.path.join(dist, rel, "Packages.gz"), gz)
        files[f"{rel}/Packages"] = packages
        files[f"{rel}/Packages.gz"] = gz

    now = email.utils.format_datetime(datetime.now(timezone.utc), usegmt=True)
    release = [
        "Origin: hamVCR",
        "Label: hamVCR",
        f"Suite: {SUITE}",
        f"Codename: {SUITE}",
        f"Date: {now}",
        f"Architectures: {' '.join(ARCHES)}",
        f"Components: {COMPONENT}",
        "Description: hamVCR digital voice recorder",
    ]
    for algo in ("MD5Sum", "SHA256"):
        release.append(f"{algo}:")
        for rel, data in sorted(files.items()):
            release.append(f" {hashes(data)[algo]} {len(data):>8} {rel}")
    release_text = ("\n".join(release) + "\n").encode()
    write(os.path.join(dist, "Release"), release_text)
    write(os.path.join(dist, "InRelease"), gpg(a.gnupghome, "--local-user", fpr, "--digest-algo", "SHA512", "--clearsign", inp=release_text))
    write(os.path.join(dist, "Release.gpg"), gpg(a.gnupghome, "--local-user", fpr, "--digest-algo", "SHA512", "--armor", "--detach-sign", inp=release_text))

    latest = max(versions, key=functools.cmp_to_key(vcmp))
    with open(os.path.join(pool, versions[latest]), "rb") as f:
        latest_data = f.read()
    shutil.copyfile(os.path.join(pool, versions[latest]), os.path.join(dl, "hamvcr_all.deb"))
    sums = []
    for name in sorted(os.listdir(dl)):
        if name.endswith(".deb"):
            with open(os.path.join(dl, name), "rb") as f:
                sums.append(f"{hashlib.sha256(f.read()).hexdigest()}  {name}")
    write(os.path.join(dl, "SHA256SUMS"), "\n".join(sums) + "\n")

    write(os.path.join(out, "hamvcr-archive-keyring.gpg"), gpg(a.gnupghome, "--export", fpr))
    write(os.path.join(out, "hamvcr-archive-keyring.asc"), gpg(a.gnupghome, "--armor", "--export", fpr))
    prev = {}
    try:
        with open(os.path.join(out, "latest.json")) as f:
            prev = json.load(f)
    except (OSError, ValueError):
        pass
    notes = a.notes or (prev.get("notes", "") if prev.get("version") == latest else "")
    write(os.path.join(out, "latest.json"), json.dumps({"version": latest, "published": now, "notes": notes, "sha256": hashlib.sha256(latest_data).hexdigest()}, indent=2) + "\n")
    shutil.copyfile(os.path.join(ROOT, "install.sh"), os.path.join(out, "install.sh"))
    print(f"Signed with {fpr}")
    print(f"Ready in {out} (latest hamvcr {latest}).")


if __name__ == "__main__":
    main()
