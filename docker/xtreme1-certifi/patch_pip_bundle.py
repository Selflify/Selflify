"""Backport the released certifi CA data into optional pip-vendored copies."""
import importlib
import json
import shutil
from pathlib import Path
import certifi

source = Path(certifi.where()).resolve()
updated = []
try:
    vendor = importlib.import_module("pip._vendor.certifi")
except ImportError:
    vendor = None
if vendor is not None:
    target = Path(vendor.where()).resolve()
    if target != source:
        package = Path(vendor.__file__).resolve().parent
        if target == Path("/etc/ssl/certs/ca-certificates.crt"):
            # Ubuntu's pip copy points at the system store. Keep that store intact;
            # bind only pip's private certifi provider to the released CA data.
            assert package == Path("/usr/lib/python3/dist-packages/pip/_vendor/certifi"), "Unexpected distro pip package"
            core = package / "core.py"
            assert core.resolve().parent == package, "Unexpected pip core location"
            core.write_text(core.read_text() + "\n\n# Pinned public CA bundle for this private pip provider.\n"
                            "def where():\n    from pathlib import Path\n"
                            "    return str(Path(__file__).with_name('cacert.pem'))\n")
            target = package / "cacert.pem"
        else:
            assert target == package / "cacert.pem", "Unexpected pip CA location"
        assert not target.is_symlink(), "Unexpected pip CA symlink"
        shutil.copyfile(source, target)
        updated.append("pip._vendor.certifi")
print(json.dumps({"released_ca_data_backported_to": updated}))
