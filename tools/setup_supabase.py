"""One-time Supabase setup and data import for the Bakery Order Book.

Uses the Supabase Management API with an access token that the session's network
proxy adds to requests, so no key is stored in this file or printed.

    python3 tools/setup_supabase.py <project-ref> <site-url> [--owner-email you@example.com] [--skip-import]
    python3 tools/setup_supabase.py functions <project-ref>        # redeploy server functions only
    python3 tools/setup_supabase.py owner <project-ref> <email>    # give an account the Team button

Steps: create tables and security rules, turn off public sign-up, set the site address for
sign-in emails, write config.js, import export/ (records + photos), deploy the ask-claude
function, and optionally email an invite to the owner.
"""
import argparse
import glob
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.request
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
API = "https://api.supabase.com/v1"


def call(method, url, body=None, headers=None, raw=None, ctype="application/json"):
    h = {"Accept": "application/json"}
    if url.startswith(API):
        h["Authorization"] = "Bearer proxy-injected"  # replaced by the network proxy
    h.update(headers or {})
    data = raw
    if body is not None:
        data = json.dumps(body).encode()
    if data is not None:
        h["Content-Type"] = ctype
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            txt = r.read().decode() or "null"
            try:
                return json.loads(txt)
            except ValueError:
                return txt
    except urllib.error.HTTPError as e:
        msg = e.read().decode()[:500]
        raise SystemExit(f"{method} {url.split('?')[0]} failed ({e.code}): {msg}")


def deploy_functions(ref):
    for fn_dir in sorted(glob.glob(os.path.join(ROOT, "supabase", "functions", "*"))):
        slug = os.path.basename(fn_dir)
        with open(os.path.join(fn_dir, "index.ts"), "rb") as f:
            code = f.read()
        boundary = uuid.uuid4().hex
        meta = json.dumps({"name": slug, "entrypoint_path": "index.ts", "verify_jwt": True}).encode()
        body = (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n".encode()
            + meta
            + f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"index.ts\"\r\nContent-Type: application/typescript\r\n\r\n".encode()
            + code
            + f"\r\n--{boundary}--\r\n".encode()
        )
        call("POST", f"{API}/projects/{ref}/functions/deploy?slug={slug}", raw=body,
             ctype=f"multipart/form-data; boundary={boundary}")
        print(f"   deployed {slug}")


def make_owner(ref, email):
    keys = call("GET", f"{API}/projects/{ref}/api-keys?reveal=true")
    service = next(k["api_key"] for k in keys if k.get("name") == "service_role")
    svc = {"apikey": service, "Authorization": f"Bearer {service}"}
    url = f"https://{ref}.supabase.co"
    users = call("GET", f"{url}/auth/v1/admin/users?per_page=500", headers=svc)["users"]
    u = next((x for x in users if (x.get("email") or "").lower() == email.lower()), None)
    if not u:
        raise SystemExit(f"No account for {email} yet. Invite it first.")
    meta = dict(u.get("app_metadata") or {})
    meta["role"] = "owner"
    call("PUT", f"{url}/auth/v1/admin/users/{u['id']}", {"app_metadata": meta}, svc)
    print(f"   {email} is now an owner (sees the Team button)")


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "functions":
        return deploy_functions(sys.argv[2])
    if len(sys.argv) > 1 and sys.argv[1] == "owner":
        return make_owner(sys.argv[2], sys.argv[3])
    ap = argparse.ArgumentParser()
    ap.add_argument("ref")
    ap.add_argument("site_url")
    ap.add_argument("--owner-email")
    ap.add_argument("--skip-import", action="store_true")
    ap.add_argument("--skip-function", action="store_true")
    a = ap.parse_args()
    ref, site = a.ref, a.site_url.rstrip("/") + "/"
    url = f"https://{ref}.supabase.co"

    print("1/7 Reading project keys")
    keys = call("GET", f"{API}/projects/{ref}/api-keys?reveal=true")
    anon = next(k["api_key"] for k in keys if k.get("name") == "anon")
    service = next(k["api_key"] for k in keys if k.get("name") == "service_role")
    svc = {"apikey": service, "Authorization": f"Bearer {service}"}

    print("2/7 Creating tables, security rules and photo storage")
    with open(os.path.join(ROOT, "supabase", "schema.sql")) as f:
        call("POST", f"{API}/projects/{ref}/database/query", {"query": f.read()})

    print("3/7 Turning off public sign-up and setting the site address")
    call("PATCH", f"{API}/projects/{ref}/config/auth", {
        "disable_signup": True,
        "site_url": site,
        "uri_allow_list": site + "**",
        "external_email_enabled": True,
        "mailer_autoconfirm": False,
    })

    print("4/7 Writing config.js")
    with open(os.path.join(ROOT, "config.js"), "w") as f:
        f.write("// Public project address and key: safe to publish. Row-level security protects the data.\n")
        f.write("window.BAKERY_CONFIG = " + json.dumps({"url": url, "anonKey": anon}) + ";\n")

    if not a.skip_import:
        print("5/7 Importing records")
        rows = []
        for path in sorted(glob.glob(os.path.join(ROOT, "export", "**", "*.json"), recursive=True)):
            rel = os.path.relpath(path, os.path.join(ROOT, "export"))
            parts = rel[:-5].split(os.sep)
            if parts[0].startswith("_") or len(parts) < 2:
                continue
            with open(path) as f:
                doc = json.load(f)
            rows.append({"collection": "/".join(parts[:-1]), "id": parts[-1], "data": doc})
        counts = {}
        for r in rows:
            counts[r["collection"]] = counts.get(r["collection"], 0) + 1
        for i in range(0, len(rows), 200):
            call("POST", f"{url}/rest/v1/docs?on_conflict=collection,id", rows[i:i + 200],
                 {**svc, "Prefer": "resolution=merge-duplicates,return=minimal"})
        print("   " + ", ".join(f"{n} {c}" for c, n in sorted(counts.items())))

        print("6/7 Uploading photos")
        photos = sorted(glob.glob(os.path.join(ROOT, "export", "_photos", "*")))
        for p in photos:
            pid = os.path.splitext(os.path.basename(p))[0]
            ctype = mimetypes.guess_type(p)[0] or "application/octet-stream"
            with open(p, "rb") as f:
                call("POST", f"{url}/storage/v1/object/uploads/{pid}", raw=f.read(), ctype=ctype,
                     headers={**svc, "x-upsert": "true", "cache-control": "max-age=31536000"})
        print(f"   {len(photos)} photos")
    else:
        print("5-6/7 Skipping data import")

    if not a.skip_function:
        print("7/7 Deploying server functions (photo reading, team accounts)")
        deploy_functions(ref)

    if a.owner_email:
        print("Inviting the owner by email")
        call("POST", f"{url}/auth/v1/invite", {"email": a.owner_email, "data": {}}, svc)
        print("   Invite sent. Open the email and choose a password.")
        make_owner(ref, a.owner_email)
    print("Done.")


if __name__ == "__main__":
    sys.exit(main())
