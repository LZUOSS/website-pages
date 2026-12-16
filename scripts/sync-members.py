#!/usr/bin/env python3
"""Sync public members from GitHub org LZUOSS and merge with manual additions.
Usage: python3 scripts/sync-members.py [--allow-stale] [--force]
Uses only the Python standard library. Any unhandled failure leaves previous outputs untouched.
"""
import argparse
import html
import json
import os
import re
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
ORG = 'LZUOSS'
SOURCE_URL = f'https://api.github.com/orgs/{ORG}/public_members?per_page=100'
GITHUB_API_HOST = 'api.github.com'
USER_AGENT = 'LZUOSS-members-sync'
MAX_PAGES = 20
MAX_AVATAR_BYTES = 2 * 1024 * 1024
LOGIN_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
LOCAL_AVATAR_RE = re.compile(r'^assets/[A-Za-z0-9._/-]+$')
START_MARKER = '<!-- MEMBERS:START -->'
END_MARKER = '<!-- MEMBERS:END -->'


def normalize_login(value):
    login = str(value or '').strip().lstrip('@').strip()
    if not LOGIN_RE.fullmatch(login):
        return ''
    return login


def avatar_initials(login):
    clean = normalize_login(login)
    alnum = re.sub(r'[^A-Za-z0-9]', '', clean)
    return (alnum or clean or '?')[:2].upper()


def is_local_avatar(value):
    text = str(value or '').strip()
    return bool(LOCAL_AVATAR_RE.fullmatch(text)) and '..' not in text


def safe_profile_url(value, login):
    fallback = f'https://github.com/{quote(login, safe="")}'
    if not value:
        return fallback
    parts = urlsplit(str(value).strip())
    if parts.scheme in ('https', 'http') and parts.netloc:
        return urlunsplit(parts)
    return fallback


def safe_avatar_url(value):
    text = str(value or '').strip()
    if not text:
        return None
    if is_local_avatar(text):
        return text
    parts = urlsplit(text)
    if parts.scheme in ('https', 'http') and parts.netloc:
        return urlunsplit(parts)
    return None


def sized_github_avatar(value, size=240):
    safe = safe_avatar_url(value)
    if not safe or is_local_avatar(safe):
        return safe
    parts = urlsplit(safe)
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    if parts.netloc == 'avatars.githubusercontent.com' and 's' not in query and 'size' not in query:
        query['s'] = str(size)
        return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))
    if parts.netloc == 'github.com' and parts.path.endswith('.png') and 'size' not in query:
        query['size'] = str(size)
        return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))
    return safe


def default_github_avatar(login, size=240):
    return f'https://github.com/{quote(login, safe="")}.png?size={size}'


def parse_next_link(link_header):
    if not link_header:
        return None
    for part in str(link_header).split(','):
        match = re.match(r'^\s*<([^>]+)>(.*)$', part)
        if not match or not re.search(r';\s*rel\s*=\s*"?next"?(?:\s*;|\s*$)', match.group(2), re.I):
            continue
        url = match.group(1)
        parts = urlsplit(url)
        if parts.scheme == 'https' and parts.netloc == GITHUB_API_HOST:
            return url
    return None


def http_get(url, *, github_api=False):
    headers = {'User-Agent': USER_AGENT}
    if github_api:
        headers['Accept'] = 'application/vnd.github+json'
    request = Request(url, headers=headers)
    token = os.environ.get('GITHUB_TOKEN')
    parts = urlsplit(url)
    if github_api and token and parts.scheme == 'https' and parts.netloc == GITHUB_API_HOST:
        request.add_unredirected_header('Authorization', 'Bearer ' + token)
    with urlopen(request, timeout=30) as response:
        data = response.read(MAX_AVATAR_BYTES + 1)
        if not github_api and len(data) > MAX_AVATAR_BYTES:
            raise ValueError(f'Response exceeded {MAX_AVATAR_BYTES} bytes: {url}')
        return data, response.headers


def fetch_public_members(fetcher=http_get, start_url=SOURCE_URL):
    members = []
    url = start_url
    for _ in range(MAX_PAGES):
        if not url:
            break
        raw, headers = fetcher(url, github_api=True)
        payload = json.loads(raw.decode('utf-8'))
        if not isinstance(payload, list):
            raise ValueError('Expected JSON array from GitHub public_members API')
        members.extend(payload)
        url = parse_next_link(headers.get('Link') if headers else None)
    return members


def detect_image_ext(data, content_type=''):
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return '.png'
    if data.startswith(b'\xff\xd8\xff'):
        return '.jpg'
    if data.startswith((b'GIF87a', b'GIF89a')):
        return '.gif'
    if len(data) >= 12 and data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return '.webp'
    mime = content_type.split(';', 1)[0].strip().lower()
    return {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp',
    }.get(mime)


def atomic_write_bytes(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='wb', dir=path.parent, delete=False) as handle:
        handle.write(content)
        temp_path = handle.name
    os.replace(temp_path, path)


def atomic_write_text(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False, encoding='utf-8') as handle:
        handle.write(content)
        temp_path = handle.name
    os.replace(temp_path, path)


def cache_avatar(root, login, remote_url, existing_local=None, fetcher=http_get):
    """Download avatar into assets/members/<login>.<ext>. Returns (avatar_path, changed)."""
    try:
        data, headers = fetcher(remote_url, github_api=False)
        content_type = headers.get('Content-Type', '') if headers else ''
        ext = detect_image_ext(data, content_type)
        if not ext:
            raise ValueError(f'Unsupported image format ({content_type or "unknown"})')
    except Exception as error:
        if existing_local and (root / existing_local).is_file():
            print(f'WARNING: avatar fetch failed for {login}; kept {existing_local}: {error}', file=sys.stderr)
            return existing_local, False
        print(f'WARNING: avatar fetch failed for {login}; using remote URL: {error}', file=sys.stderr)
        return remote_url, False

    rel_path = f'assets/members/{login}{ext}'
    abs_path = root / rel_path
    if abs_path.is_file() and abs_path.read_bytes() == data:
        return rel_path, False
    atomic_write_bytes(abs_path, data)
    return rel_path, True


def load_curated_members(root):
    curated_path = root / 'data/curated-members.json'
    if not curated_path.exists():
        return []
    payload = json.loads(curated_path.read_text(encoding='utf-8'))
    if isinstance(payload, dict):
        payload = payload.get('members', [])
    if not isinstance(payload, list):
        raise ValueError('data/curated-members.json must be a JSON list')
    return payload


def load_previous_snapshot(root):
    members_path = root / 'data/members.json'
    if not members_path.exists():
        return None
    return json.loads(members_path.read_text(encoding='utf-8'))


def normalize_manual_entry(entry):
    if isinstance(entry, str):
        login = normalize_login(entry)
        if not login:
            raise ValueError(f'Invalid manual member login: {entry!r}')
        return {
            'login': login,
            'profileUrl': safe_profile_url(None, login),
            'avatar': None,
        }
    if not isinstance(entry, dict):
        raise ValueError(f'Invalid manual member entry: {entry!r}')
    login = normalize_login(entry.get('login'))
    if not login:
        raise ValueError(f'Invalid manual member login: {entry!r}')
    raw_avatar = entry.get('avatar') or entry.get('avatar_url')
    avatar = sized_github_avatar(raw_avatar) if raw_avatar else None
    if raw_avatar and not avatar:
        raise ValueError(f'Invalid avatar for {login}: {raw_avatar!r}')
    return {
        'login': login,
        'profileUrl': safe_profile_url(entry.get('profileUrl') or entry.get('html_url'), login),
        'avatar': avatar,
    }


def merge_and_sync_members(root, public_raw, manual_raw, previous_members, fetcher=http_get, download_avatars=True):
    prev_by_key = {}
    for item in previous_members or []:
        login = normalize_login(item.get('login'))
        if login:
            prev_by_key[login.lower()] = item

    manual_entries = [normalize_manual_entry(raw) for raw in manual_raw]
    pinned_local_avatars = {
        entry['login'].lower(): entry['avatar']
        for entry in manual_entries
        if entry['avatar'] and is_local_avatar(entry['avatar']) and (root / entry['avatar']).is_file()
    }

    merged = {}
    avatars_changed = False

    for raw in public_raw:
        if not isinstance(raw, dict):
            continue
        login = normalize_login(raw.get('login'))
        if not login:
            continue
        key = login.lower()
        if key in merged:
            continue
        profile_url = safe_profile_url(raw.get('html_url') or raw.get('profileUrl'), login)
        prev = prev_by_key.get(key)
        prev_local = prev.get('avatar') if prev and is_local_avatar(prev.get('avatar')) else None
        raw_avatar = raw.get('avatar_url') or raw.get('avatar')
        if key in pinned_local_avatars:
            avatar = pinned_local_avatars[key]
        elif is_local_avatar(raw_avatar):
            avatar = str(raw_avatar).strip()
        else:
            remote_avatar = sized_github_avatar(raw_avatar) or default_github_avatar(login)
            if download_avatars:
                avatar, changed = cache_avatar(root, login, remote_avatar, existing_local=prev_local, fetcher=fetcher)
                avatars_changed = avatars_changed or changed
            else:
                avatar = prev_local if prev_local and (root / prev_local).is_file() else remote_avatar

        merged[key] = {
            'login': login,
            'profileUrl': profile_url,
            'avatar': avatar,
            'source': 'github_public',
        }

    for entry in manual_entries:
        login = entry['login']
        key = login.lower()
        if key in merged:
            continue

        prev = prev_by_key.get(key)
        prev_local = prev.get('avatar') if prev and is_local_avatar(prev.get('avatar')) else None
        if key in pinned_local_avatars:
            avatar = pinned_local_avatars[key]
        else:
            remote_avatar = (
                entry['avatar']
                if entry['avatar'] and not is_local_avatar(entry['avatar'])
                else default_github_avatar(login)
            )
            if download_avatars:
                avatar, changed = cache_avatar(root, login, remote_avatar, existing_local=prev_local, fetcher=fetcher)
                avatars_changed = avatars_changed or changed
            else:
                avatar = prev_local if prev_local and (root / prev_local).is_file() else remote_avatar

        merged[key] = {
            'login': login,
            'profileUrl': entry['profileUrl'],
            'avatar': avatar,
            'source': 'community_addition',
        }

    members = sorted(merged.values(), key=lambda m: (m['login'].lower(), m['login']))
    return members, avatars_changed


def render_member_card(member):
    login = member['login']
    escaped_login = html.escape(login, quote=True)
    escaped_lower = html.escape(login.lower(), quote=True)
    escaped_profile = html.escape(member['profileUrl'], quote=True)
    escaped_avatar = html.escape(member['avatar'], quote=True)
    initials = html.escape(avatar_initials(login), quote=True)
    return (
        f'<a class="member-card" data-login="{escaped_lower}" href="{escaped_profile}" '
        f'target="_blank" rel="noopener noreferrer" aria-label="访问 {escaped_login} 的 GitHub 主页">'
        f'<span class="avatar-frame"><span class="avatar-fallback" aria-hidden="true">{initials}</span>'
        f'<img src="{escaped_avatar}" width="120" height="120" alt="{escaped_login} 的 GitHub 头像" loading="lazy">'
        f'</span><strong>@{escaped_login}</strong>'
        f'<span class="member-profile">GitHub <span aria-hidden="true">↗</span></span></a>'
    )


def update_index_html(index_text, members, sync_date):
    if START_MARKER not in index_text or END_MARKER not in index_text:
        raise ValueError(f'Missing {START_MARKER} / {END_MARKER} markers in index.html')
    cards = '\n'.join(render_member_card(m) for m in members)
    replacement = f'{START_MARKER}\n{cards}\n{END_MARKER}' if cards else f'{START_MARKER}\n{END_MARKER}'
    updated, count = re.subn(
        re.escape(START_MARKER) + r'.*?' + re.escape(END_MARKER),
        lambda _: replacement,
        index_text,
        count=1,
        flags=re.S,
    )
    if count != 1:
        raise ValueError('Failed to update member grid markers in index.html')

    updated, count_badge = re.subn(
        r'(<span class="badge" id="member-count"[^>]*>)[^<]*(</span>)',
        lambda m: f'{m.group(1)}{len(members)} 位社区伙伴{m.group(2)}',
        updated,
        count=1,
    )
    if count_badge != 1:
        raise ValueError('Missing #member-count badge in index.html')

    updated, count_time = re.subn(
        r'(<time id="member-sync">)[^<]*(</time>)',
        lambda m: f'{m.group(1)}{html.escape(sync_date)}{m.group(2)}',
        updated,
        count=1,
    )
    if count_time != 1:
        raise ValueError('Missing #member-sync time element in index.html')

    return updated


def cleanup_unused_avatars(root, previous_members, new_members, manual_raw):
    referenced = set()
    for item in new_members:
        if is_local_avatar(item.get('avatar')):
            referenced.add(item['avatar'])
    for raw in manual_raw:
        if isinstance(raw, dict) and is_local_avatar(raw.get('avatar')):
            referenced.add(str(raw['avatar']).strip())

    removed = []
    for item in previous_members or []:
        avatar = item.get('avatar')
        if is_local_avatar(avatar) and avatar.startswith('assets/members/') and avatar not in referenced:
            target = root / avatar
            if target.is_file():
                target.unlink()
                removed.append(avatar)
    return removed


def sync(root=ROOT, *, allow_stale=False, force=False, fetcher=http_get, now=None):
    previous = load_previous_snapshot(root)
    previous_members = previous.get('members', []) if previous else []
    manual_raw = load_curated_members(root)

    stale = False
    try:
        public_raw = fetch_public_members(fetcher=fetcher)
    except Exception as error:
        if not allow_stale or previous is None:
            raise
        stale = True
        public_raw = [m for m in previous_members if m.get('source') == 'github_public']
        print(f'WARNING: GitHub public_members sync failed; kept {len(public_raw)} previous records: {error}', file=sys.stderr)

    members, avatars_changed = merge_and_sync_members(
        root,
        public_raw,
        manual_raw,
        previous_members,
        fetcher=fetcher,
        download_avatars=not stale,
    )

    current_time = now if now is not None else datetime.now(ZoneInfo('Asia/Shanghai'))
    if current_time.tzinfo is None:
        current_time = current_time.replace(tzinfo=ZoneInfo('Asia/Shanghai'))
    sync_iso = current_time.isoformat(timespec='seconds')
    sync_date = current_time.strftime('%Y-%m-%d')

    index_path = root / 'index.html'
    index_text = index_path.read_text(encoding='utf-8')
    prev_iso = str(previous.get('syncedAt', '')) if previous else ''
    effective_iso = prev_iso if (stale and prev_iso) else sync_iso
    effective_date = effective_iso[:10] if len(effective_iso) >= 10 else sync_date

    updated_html = update_index_html(index_text, members, effective_date)
    members_changed = members != previous_members
    html_changed = updated_html != index_text
    sync_time_changed = (not stale) and (effective_iso != prev_iso)

    if not (members_changed or avatars_changed or html_changed or sync_time_changed or force):
        print(f'No member changes ({len(members)} members); kept existing snapshot.')
        return {'changed': False, 'count': len(members), 'stale': stale}

    output = {
        'sourceUrl': SOURCE_URL,
        'syncedAt': effective_iso,
        'members': members,
    }
    atomic_write_text(root / 'data/members.json', json.dumps(output, ensure_ascii=False, indent=2) + '\n')
    if html_changed or force:
        atomic_write_text(index_path, updated_html)
    removed = cleanup_unused_avatars(root, previous_members, members, manual_raw)
    print(f'Saved {len(members)} members ({len(manual_raw)} curated, {len(removed)} removed avatars).')
    return {'changed': True, 'count': len(members), 'stale': stale, 'removed': removed}


def main(argv=None):
    parser = argparse.ArgumentParser(description='Sync LZUOSS GitHub public members and manual additions.')
    parser.add_argument('--allow-stale', action='store_true', help='Retain previous public snapshot on GitHub API failure.')
    parser.add_argument('--force', action='store_true', help='Rewrite outputs even when stale and unchanged.')
    args = parser.parse_args(argv)
    sync(allow_stale=args.allow_stale, force=args.force)


if __name__ == '__main__':
    main()
