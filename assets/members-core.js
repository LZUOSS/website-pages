// Pure member-wall helpers shared by assets/members.js and unit tests.
export const ORG_PUBLIC_MEMBERS_URL = 'https://api.github.com/orgs/LZUOSS/public_members?per_page=100';
const GITHUB_API_ORIGIN = 'https://api.github.com';
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LOCAL_AVATAR_RE = /^assets\/[A-Za-z0-9._/-]+$/;

export function normalizeLogin(value) {
  const login = String(value ?? '').trim().replace(/^@+/, '').trim();
  if (!LOGIN_RE.test(login)) return '';
  return login;
}

export function avatarInitials(login) {
  const clean = normalizeLogin(login);
  const alnum = clean.replace(/[^A-Za-z0-9]/g, '');
  return (alnum || clean || '?').slice(0, 2).toUpperCase();
}

export function safeProfileUrl(value, login) {
  const fallback = `https://github.com/${encodeURIComponent(login)}`;
  if (!value) return fallback;
  try {
    const url = new URL(String(value).trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : fallback;
  } catch {
    return fallback;
  }
}

export function isLocalAvatar(value) {
  const text = String(value ?? '').trim();
  return LOCAL_AVATAR_RE.test(text) && !text.includes('..');
}

export function safeAvatarUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (isLocalAvatar(text)) return text;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export function sizedGithubAvatar(value, size = 240) {
  const safe = safeAvatarUrl(value);
  if (!safe || isLocalAvatar(safe)) return safe;
  try {
    const url = new URL(safe);
    if (url.hostname === 'avatars.githubusercontent.com' && !url.searchParams.has('s') && !url.searchParams.has('size')) {
      url.searchParams.set('s', String(size));
      return url.href;
    }
    if (url.hostname === 'github.com' && url.pathname.endsWith('.png') && !url.searchParams.has('size')) {
      url.searchParams.set('size', String(size));
      return url.href;
    }
  } catch {
    return safe;
  }
  return safe;
}

export function defaultGithubAvatar(login, size = 240) {
  return `https://github.com/${encodeURIComponent(login)}.png?size=${size}`;
}

export function normalizeMember(entry, defaultSource = 'community_addition') {
  const isString = typeof entry === 'string';
  const rawLogin = isString ? entry : entry?.login;
  const login = normalizeLogin(rawLogin);
  if (!login) return null;

  const rawProfile = isString ? null : (entry?.profileUrl || entry?.html_url);
  const rawAvatar = isString ? null : (entry?.avatar || entry?.avatar_url);
  const explicitAvatar = sizedGithubAvatar(rawAvatar);
  const fallbackAvatar = isString ? null : sizedGithubAvatar(entry?.fallbackAvatar);
  const source = !isString && entry?.source ? String(entry.source) : defaultSource;

  return {
    key: login.toLowerCase(),
    login,
    profileUrl: safeProfileUrl(rawProfile, login),
    avatar: explicitAvatar || defaultGithubAvatar(login),
    hasExplicitAvatar: Boolean(explicitAvatar),
    fallbackAvatar,
    source,
  };
}

export function compareMembers(a, b) {
  const aKey = a.login.toLowerCase();
  const bKey = b.login.toLowerCase();
  if (aKey < bKey) return -1;
  if (aKey > bKey) return 1;
  if (a.login < b.login) return -1;
  if (a.login > b.login) return 1;
  return 0;
}

export function buildLocalAvatarMap(...lists) {
  const map = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const login = normalizeLogin(typeof entry === 'string' ? entry : entry?.login);
      if (!login) continue;
      const avatar = typeof entry === 'object' ? entry?.avatar : null;
      if (isLocalAvatar(avatar) && !map.has(login.toLowerCase())) {
        map.set(login.toLowerCase(), String(avatar).trim());
      }
    }
  }
  return map;
}

export function mergeMembers({publicMembers = [], manualMembers = [], cachedAvatars = new Map()} = {}) {
  const localMap = cachedAvatars instanceof Map
    ? cachedAvatars
    : new Map(Object.entries(cachedAvatars || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const merged = new Map();

  for (const raw of publicMembers) {
    const member = normalizeMember(raw, 'github_public');
    if (!member || merged.has(member.key)) continue;
    const localAvatar = localMap.get(member.key);
    const remoteAvatar = isLocalAvatar(member.avatar) ? defaultGithubAvatar(member.login) : member.avatar;
    const avatar = isLocalAvatar(localAvatar) ? localAvatar : member.avatar;
    const fallbackAvatar = avatar !== remoteAvatar
      ? remoteAvatar
      : (member.fallbackAvatar && member.fallbackAvatar !== avatar ? member.fallbackAvatar : null);
    merged.set(member.key, {
      login: member.login,
      profileUrl: member.profileUrl,
      avatar,
      fallbackAvatar,
    });
  }

  for (const raw of manualMembers) {
    const member = normalizeMember(raw, 'community_addition');
    if (!member) continue;
    const existing = merged.get(member.key);
    const localAvatar = isLocalAvatar(member.avatar)
      ? member.avatar
      : (isLocalAvatar(localMap.get(member.key)) ? localMap.get(member.key) : null);

    if (existing) {
      const remoteFallback = !isLocalAvatar(existing.avatar)
        ? existing.avatar
        : (existing.fallbackAvatar || defaultGithubAvatar(existing.login));
      let avatar = existing.avatar;
      let fallbackAvatar = existing.fallbackAvatar;
      if (localAvatar) {
        avatar = localAvatar;
        fallbackAvatar = remoteFallback !== localAvatar ? remoteFallback : null;
      } else if (member.hasExplicitAvatar && member.avatar !== existing.avatar) {
        avatar = member.avatar;
        fallbackAvatar = remoteFallback !== member.avatar ? remoteFallback : null;
      }
      merged.set(member.key, {
        login: existing.login,
        profileUrl: existing.profileUrl,
        avatar,
        fallbackAvatar,
      });
    } else {
      const defaultRemote = defaultGithubAvatar(member.login);
      let avatar = member.avatar;
      let fallbackAvatar = member.fallbackAvatar;
      if (member.hasExplicitAvatar) {
        if (isLocalAvatar(member.avatar) && !fallbackAvatar) {
          fallbackAvatar = defaultRemote;
        }
      } else if (localAvatar) {
        avatar = localAvatar;
        fallbackAvatar = defaultRemote;
      }
      merged.set(member.key, {
        login: member.login,
        profileUrl: member.profileUrl,
        avatar,
        fallbackAvatar: fallbackAvatar && fallbackAvatar !== avatar ? fallbackAvatar : null,
      });
    }
  }

  return [...merged.values()].sort(compareMembers);
}

export function resolveManualMembers({curatedMembers, snapshotMembers, domMembers = []}) {
  const snapshotKeys = new Set(
    (Array.isArray(snapshotMembers) ? snapshotMembers : [])
      .map(entry => normalizeLogin(entry?.login).toLowerCase())
      .filter(Boolean)
  );
  const domOnly = domMembers.filter(entry => {
    const key = normalizeLogin(entry?.login).toLowerCase();
    return key && !snapshotKeys.has(key);
  });

  if (Array.isArray(curatedMembers)) {
    return [...curatedMembers, ...domOnly];
  }
  if (Array.isArray(snapshotMembers)) {
    return [...snapshotMembers.filter(entry => entry?.source !== 'github_public'), ...domOnly];
  }
  return domMembers;
}

export function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of String(linkHeader).split(',')) {
    const match = part.match(/^\s*<([^>]+)>(.*)$/);
    if (!match || !/;\s*rel\s*=\s*"?next"?(?:\s*;|\s*$)/i.test(match[2])) continue;
    try {
      const url = new URL(match[1]);
      if (url.origin === GITHUB_API_ORIGIN) return url.href;
    } catch {
      return null;
    }
  }
  return null;
}

export function formatSyncDate(value = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}
