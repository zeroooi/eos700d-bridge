#!/usr/bin/env python3
"""Copy Homebrew dylibs used by the vendored gphoto2 and make them relocatable."""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path


def run(*args: str) -> str:
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT)


def dependencies(binary: Path) -> list[str]:
    lines = run("otool", "-L", str(binary)).splitlines()[1:]
    found = []
    for line in lines:
        value = line.strip().split(" (compatibility version", 1)[0]
        if value.startswith("/opt/homebrew/"):
            found.append(value)
    return found


def rpath_dependencies(binary: Path) -> list[str]:
    lines = run("otool", "-L", str(binary)).splitlines()[1:]
    found = []
    for line in lines:
        value = line.strip().split(" (compatibility version", 1)[0]
        if value.startswith("@rpath/"):
            found.append(value.removeprefix("@rpath/"))
    return found


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def rpaths(binary: Path) -> set[str]:
    lines = run("otool", "-l", str(binary)).splitlines()
    result: set[str] = set()
    for index, line in enumerate(lines):
        if line.strip() == "cmd LC_RPATH" and index + 2 < len(lines):
            parts = lines[index + 2].strip().split()
            if len(parts) >= 2 and parts[0] == "path":
                result.add(parts[1])
    return result


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: bundle-gphoto-dependencies.py VENDOR_GPHOTO_ROOT", file=sys.stderr)
        return 2

    root = Path(sys.argv[1]).resolve()
    executable = root / "bin" / "gphoto2"
    if not executable.is_file():
        raise SystemExit(f"gphoto2 binary not found: {executable}")

    deps_dir = root / "lib" / "deps"
    deps_dir.mkdir(parents=True, exist_ok=True)
    binaries = [executable]
    binaries.extend(path for path in root.rglob("*")
                    if path.is_file() and path.suffix in {".dylib", ".so"})
    binaries = list(dict.fromkeys(binaries))
    copied: dict[str, Path] = {}

    # Resolve transitive dependencies while copying each dylib into the bundle.
    cursor = 0
    while cursor < len(binaries):
        binary = binaries[cursor]
        cursor += 1
        for install_name in dependencies(binary):
            requested_path = Path(install_name)
            if not requested_path.is_file():
                raise SystemExit(f"Homebrew dependency is missing: {install_name}")
            source = requested_path.resolve()
            # Keep the install-name used by Mach-O load commands. Homebrew
            # commonly exposes versioned dylibs through symlinks such as
            # libjpeg.8.dylib -> libjpeg.8.3.2.dylib. Copying only the resolved
            # target leaves @rpath/libjpeg.8.dylib unresolved in the app.
            load_name = requested_path.name
            destination = deps_dir / load_name
            previous = copied.get(load_name)
            if previous and previous != source:
                if sha256(previous) != sha256(source):
                    raise SystemExit(f"Conflicting dylibs share the name {load_name}")
            elif not destination.exists():
                shutil.copy2(source, destination)
                copied[load_name] = source
                binaries.append(destination)

    # Rewrite absolute Homebrew load commands and give each object a local path
    # to the gphoto libraries plus the colocated dependency folder.
    for binary in binaries:
        for old_name in dependencies(binary):
            new_name = f"@rpath/{Path(old_name).name}"
            subprocess.run(["install_name_tool", "-change", old_name, new_name, str(binary)], check=True)

        existing = rpaths(binary)
        for old_rpath in sorted(value for value in existing if value.startswith("/opt/homebrew/")):
            subprocess.run(["install_name_tool", "-delete_rpath", old_rpath, str(binary)], check=True)

        if binary.parent == deps_dir:
            wanted = ["@loader_path"]
            if binary.suffix == ".dylib":
                subprocess.run(["install_name_tool", "-id", f"@rpath/{binary.name}", str(binary)], check=True)
        elif binary == executable:
            wanted = ["@executable_path/../lib", "@executable_path/../lib/deps"]
        elif binary.parent == root / "lib":
            wanted = ["@loader_path", "@loader_path/deps"]
        else:
            wanted = ["@loader_path/../../", "@loader_path/../../deps"]

        existing = rpaths(binary)
        for value in wanted:
            if value not in existing:
                subprocess.run(["install_name_tool", "-add_rpath", value, str(binary)], check=True)

    for binary in binaries:
        leftovers = dependencies(binary)
        if leftovers:
            raise SystemExit(f"Unbundled absolute dependencies remain in {binary}: {leftovers}")
        for name in rpath_dependencies(binary):
            if not (root / "lib" / name).is_file() and not (deps_dir / name).is_file():
                raise SystemExit(f"Unbundled @rpath dependency {name} referenced by {binary}")

    # install_name_tool invalidates the original Mach-O signature. Re-sign the
    # relocated executable, libraries, and camera modules so macOS can load
    # them when the unsigned Electron app launches the gphoto2 sidecar.
    for binary in binaries:
        subprocess.run(
            ["codesign", "--force", "--sign", "-", "--timestamp=none", str(binary)],
            check=True,
        )
        subprocess.run(["codesign", "--verify", "--strict", str(binary)], check=True)

    print(f"Bundled and signed {len(copied)} Homebrew dynamic libraries into {deps_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
