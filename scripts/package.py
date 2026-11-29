"""Build reproducible VSIX and source archives for a GitHub release."""
from pathlib import Path
import hashlib
import json
import subprocess
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs"
OUT.mkdir(parents=True, exist_ok=True)


def tracked_files():
    try:
        result = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=ROOT,
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(
            "Release packaging must run from a Git checkout so only tracked files are packaged."
        ) from error
    return sorted(
        Path(item.decode("utf-8"))
        for item in result.stdout.split(b"\0")
        if item
    )


TRACKED = tracked_files()


def sensitive_path_reason(relative):
    parts = {part.lower() for part in relative.parts}
    name = relative.name.lower()
    suffix = relative.suffix.lower()
    sensitive_dirs = {
        ".credentials", ".secrets", ".private", ".private-data", ".local",
        "credentials", "secrets", "private-data", "local-data",
    }
    sensitive_names = {
        ".env", ".netrc", ".npmrc", ".pypirc",
        "account.json", "accounts.json", "kiro-account.json", "kiro-accounts.json",
        "credentials.json", "secrets.json", "tokens.json", "auth.json",
    }
    sensitive_suffixes = {
        ".pem", ".key", ".p12", ".pfx", ".p7b", ".p7c",
        ".jks", ".keystore", ".sqlite", ".sqlite3", ".db",
    }
    if parts & sensitive_dirs:
        return "private-data directory"
    if name.startswith(".env") or name in sensitive_names:
        return "credential or environment file"
    if any(marker in name for marker in (
        "account-export", "credentials", "token-export",
        "secret-export", "diagnostics-export",
    )):
        return "credential export or diagnostics file"
    if suffix in sensitive_suffixes or name.endswith((".db-wal", ".db-shm")):
        return "private key, certificate or local database"
    return ""


PRIVATE_TRACKED = [
    (path, sensitive_path_reason(path))
    for path in TRACKED
    if sensitive_path_reason(path)
]
if PRIVATE_TRACKED:
    details = "\n".join(f"  - {path}: {reason}" for path, reason in PRIVATE_TRACKED)
    raise SystemExit(
        "Refusing to package tracked private-data files. Remove them from Git and rotate any exposed credentials:\n"
        + details
    )

for required in ("package.json", "README.md", "LICENSE"):
    if Path(required) not in TRACKED:
        raise SystemExit(f"Required release file is not tracked by Git: {required}")
for required_dir in ("src", "assets"):
    if not any(path.parts and path.parts[0] == required_dir for path in TRACKED):
        raise SystemExit(f"Required release directory has no tracked files: {required_dir}")

package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
name = package["name"]
version = package["version"]
vsix = OUT / f"{name}-{version}.vsix"
source_zip = OUT / f"{name}-{version}-source.zip"

VSIX_NS = "http://schemas.microsoft.com/developer/vsx-schema/2011"
CONTENT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
ET.register_namespace("", VSIX_NS)


def tag(name):
    return f"{{{VSIX_NS}}}{name}"


def add_tracked_tree(archive, folder, prefix):
    folder_parts = folder.relative_to(ROOT).parts
    for relative in TRACKED:
        if relative.parts[:len(folder_parts)] != folder_parts:
            continue
        file = ROOT / relative
        if file.is_file():
            suffix = Path(*relative.parts[len(folder_parts):]).as_posix()
            archive.write(file, f"{prefix}/{suffix}")


def add_dependency_tree(archive, folder, prefix):
    # Runtime dependencies are installed from package-lock.json, not user workspace data.
    for file in sorted(folder.rglob("*")):
        if file.is_file():
            archive.write(file, f"{prefix}/{file.relative_to(folder).as_posix()}")


manifest = ET.Element(tag("PackageManifest"), {"Version": "2.0.0"})
metadata = ET.SubElement(manifest, tag("Metadata"))
ET.SubElement(metadata, tag("Identity"), {
    "Language": "en-US",
    "Id": name,
    "Version": version,
    "Publisher": package["publisher"],
    "TargetPlatform": "universal",
})
ET.SubElement(metadata, tag("DisplayName")).text = package["displayName"]
ET.SubElement(metadata, tag("Description")).text = package["description"]
ET.SubElement(metadata, tag("Tags")).text = "Cursor,Kiro,BYOK,Agent"
ET.SubElement(metadata, tag("Categories")).text = "Other"
ET.SubElement(metadata, tag("GalleryFlags")).text = "Public"
properties = ET.SubElement(metadata, tag("Properties"))
for key, value in {
    "Microsoft.VisualStudio.Code.Engine": package["engines"]["vscode"],
    "Microsoft.VisualStudio.Code.ExtensionKind": "ui",
    "Microsoft.VisualStudio.Code.ExecutesCode": "true",
    "Microsoft.VisualStudio.Code.PreRelease": "false",
}.items():
    ET.SubElement(properties, tag("Property"), {"Id": key, "Value": value})

installation = ET.SubElement(manifest, tag("Installation"))
ET.SubElement(installation, tag("InstallationTarget"), {"Id": "Microsoft.VisualStudio.Code"})
ET.SubElement(manifest, tag("Dependencies"))
assets = ET.SubElement(manifest, tag("Assets"))
for asset_type, file in [
    ("Microsoft.VisualStudio.Code.Manifest", "package.json"),
    ("Microsoft.VisualStudio.Services.Content.Details", "README.md"),
    ("Microsoft.VisualStudio.Services.Content.License", "LICENSE"),
]:
    ET.SubElement(assets, tag("Asset"), {
        "Type": asset_type,
        "Path": "extension/" + file,
        "Addressable": "true",
    })

content_types = ET.Element(f"{{{CONTENT_NS}}}Types")
for extension, content_type in {
    "json": "application/json",
    "js": "application/javascript",
    "cjs": "application/javascript",
    "css": "text/css",
    "svg": "image/svg+xml",
    "md": "text/plain",
    "txt": "text/plain",
    "ps1": "text/plain",
    "map": "application/json",
    "vsixmanifest": "text/xml",
}.items():
    ET.SubElement(content_types, f"{{{CONTENT_NS}}}Default", {
        "Extension": extension,
        "ContentType": content_type,
    })
ET.SubElement(content_types, f"{{{CONTENT_NS}}}Override", {
    "PartName": "/extension/LICENSE",
    "ContentType": "text/plain",
})

with zipfile.ZipFile(vsix, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    archive.writestr(
        "extension.vsixmanifest",
        ET.tostring(manifest, encoding="utf-8", xml_declaration=True),
    )
    archive.writestr(
        "[Content_Types].xml",
        ET.tostring(content_types, encoding="utf-8", xml_declaration=True),
    )
    for filename in ("package.json", "README.md", "LICENSE"):
        archive.write(ROOT / filename, "extension/" + filename)
    for folder in ("src", "assets"):
        add_tracked_tree(archive, ROOT / folder, "extension/" + folder)
    lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
    for relative, info in lock["packages"].items():
        if relative.startswith("node_modules/") and not info.get("dev"):
            folder = ROOT / relative
            if folder.exists():
                add_dependency_tree(archive, folder, "extension/" + relative)

excluded = {"node_modules", ".cache", ".git", "dist", "coverage", "outputs", "__pycache__"}
excluded_suffixes = {".vsix", ".zip", ".log", ".sha256", ".pyc"}
with zipfile.ZipFile(source_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for relative in TRACKED:
        file = ROOT / relative
        if not file.is_file():
            continue
        if any(part in excluded for part in relative.parts) or file.suffix.lower() in excluded_suffixes:
            continue
        archive.write(file, f"{name}/" + relative.as_posix())

artifacts = (vsix, source_zip)
manifest_lines = []
for artifact in artifacts:
    digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
    artifact.with_suffix(artifact.suffix + ".sha256").write_text(
        f"{digest}  {artifact.name}\n", encoding="utf-8"
    )
    manifest_lines.append(f"{digest}  {artifact.name}")
    print(json.dumps({
        "file": str(artifact),
        "bytes": artifact.stat().st_size,
        "sha256": digest,
    }, ensure_ascii=False))

sums = OUT / "SHA256SUMS.txt"
sums.write_text("\n".join(manifest_lines) + "\n", encoding="utf-8")
print(json.dumps({"file": str(sums), "bytes": sums.stat().st_size}, ensure_ascii=False))
