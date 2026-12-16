import {parseRoute} from './router-core.js';
import {
  ORG_PUBLIC_MEMBERS_URL,
  avatarInitials,
  buildLocalAvatarMap,
  formatSyncDate,
  mergeMembers,
  normalizeLogin,
  parseNextLink,
  resolveManualMembers,
} from './members-core.js';

const MAX_GITHUB_PAGES = 20;
const FETCH_TIMEOUT_MS = 12000;
const RETRY_COOLDOWN_MS = 30000;

const memberGrid = document.querySelector('#member-grid');
const memberSearch = document.querySelector('#member-search');
const memberCount = document.querySelector('#member-count');
const memberEmpty = document.querySelector('#member-empty');
const memberSync = document.querySelector('#member-sync');

if (memberGrid && memberSearch && memberCount && memberEmpty) {
  let memberCards = [...memberGrid.querySelectorAll('.member-card')];
  let liveSynced = false;
  let livePromise = null;
  let lastAttemptAt = 0;

  function bindAvatarFallback(img) {
    if (img.dataset.fallbackBound === '1') return;
    img.dataset.fallbackBound = '1';
    const handleError = () => {
      const fallback = img.dataset.fallbackSrc;
      if (fallback && img.getAttribute('src') !== fallback) {
        delete img.dataset.fallbackSrc;
        img.src = fallback;
        return;
      }
      img.hidden = true;
    };
    img.addEventListener('error', handleError);
    if (img.complete && img.naturalWidth === 0) handleError();
  }

  function applySearch() {
    const query = memberSearch.value.trim().replace(/^@+/, '').toLowerCase();
    let visible = 0;
    for (const card of memberCards) {
      const login = (card.dataset.login || '').toLowerCase();
      card.hidden = !login.includes(query);
      if (!card.hidden) visible++;
    }
    memberCount.textContent = query
      ? `${visible} / ${memberCards.length} 位成员`
      : `${memberCards.length} 位社区伙伴`;
    memberEmpty.hidden = visible > 0;
  }

  function readDomMembers() {
    return memberCards
      .map(card => {
        const handle = card.querySelector('strong')?.textContent || card.dataset.login || '';
        const login = normalizeLogin(handle) || normalizeLogin(card.dataset.login);
        const img = card.querySelector('.avatar-frame img');
        return {
          login,
          profileUrl: card.getAttribute('href') || '',
          avatar: img?.getAttribute('src') || '',
        };
      })
      .filter(member => member.login);
  }

  function createMemberCard(member) {
    const card = document.createElement('a');
    card.className = 'member-card';
    card.dataset.login = member.login.toLowerCase();
    card.href = member.profileUrl;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';
    card.setAttribute('aria-label', `访问 ${member.login} 的 GitHub 主页`);

    const frame = document.createElement('span');
    frame.className = 'avatar-frame';

    const fallback = document.createElement('span');
    fallback.className = 'avatar-fallback';
    fallback.setAttribute('aria-hidden', 'true');
    fallback.textContent = avatarInitials(member.login);
    frame.append(fallback);

    if (member.avatar) {
      const img = document.createElement('img');
      img.src = member.avatar;
      if (member.fallbackAvatar && member.fallbackAvatar !== member.avatar) {
        img.dataset.fallbackSrc = member.fallbackAvatar;
      }
      img.width = 120;
      img.height = 120;
      img.alt = `${member.login} 的 GitHub 头像`;
      img.loading = 'lazy';
      bindAvatarFallback(img);
      frame.append(img);
    }

    const handle = document.createElement('strong');
    handle.textContent = `@${member.login}`;

    const profile = document.createElement('span');
    profile.className = 'member-profile';
    profile.append('GitHub ');
    const arrow = document.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    profile.append(arrow);

    card.append(frame, handle, profile);
    return card;
  }

  function sameRenderedMembers(nextMembers) {
    if (memberCards.length !== nextMembers.length) return false;
    return nextMembers.every((member, index) => {
      const card = memberCards[index];
      const handle = card.querySelector('strong')?.textContent || '';
      const img = card.querySelector('.avatar-frame img');
      return (
        handle === `@${member.login}` &&
        (card.getAttribute('href') || '') === member.profileUrl &&
        (img?.getAttribute('src') || '') === (member.avatar || '')
      );
    });
  }

  function renderMembers(nextMembers) {
    if (sameRenderedMembers(nextMembers)) {
      nextMembers.forEach((member, index) => {
        const img = memberCards[index].querySelector('.avatar-frame img');
        if (img && member.fallbackAvatar && member.fallbackAvatar !== member.avatar && !img.dataset.fallbackSrc) {
          if (img.hidden) {
            img.hidden = false;
            img.src = member.fallbackAvatar;
          } else {
            img.dataset.fallbackSrc = member.fallbackAvatar;
          }
        }
      });
      applySearch();
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const member of nextMembers) {
      fragment.append(createMemberCard(member));
    }
    memberGrid.replaceChildren(fragment);
    memberCards = [...memberGrid.querySelectorAll('.member-card')];
    applySearch();
  }

  async function fetchJson(url) {
    try {
      const response = await fetch(url);
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async function fetchGithubPublicMembers() {
    const members = [];
    let url = ORG_PUBLIC_MEMBERS_URL;
    for (let pageIndex = 0; url && pageIndex < MAX_GITHUB_PAGES; pageIndex++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(url, {
          headers: {Accept: 'application/vnd.github+json'},
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) {
        throw new Error(`GitHub API HTTP ${response.status}`);
      }
      const page = await response.json();
      if (!Array.isArray(page)) {
        throw new Error('Unexpected GitHub public_members response');
      }
      members.push(...page);
      url = parseNextLink(response.headers.get('Link'));
    }
    return members;
  }

  for (const img of memberGrid.querySelectorAll('.avatar-frame img')) {
    bindAvatarFallback(img);
  }
  memberSearch.addEventListener('input', applySearch);

  const domMembers = readDomMembers();

  const localDataPromise = (async () => {
    const [curatedPayload, snapshotPayload] = await Promise.all([
      fetchJson('data/curated-members.json'),
      fetchJson('data/members.json'),
    ]);
    const curatedMembers = Array.isArray(curatedPayload)
      ? curatedPayload
      : (Array.isArray(curatedPayload?.members) ? curatedPayload.members : null);
    const snapshotMembers = Array.isArray(snapshotPayload?.members) ? snapshotPayload.members : null;
    const manualMembers = resolveManualMembers({curatedMembers, snapshotMembers, domMembers});
    const snapshotPublic = snapshotMembers
      ? snapshotMembers.filter(entry => entry?.source === 'github_public')
      : domMembers;
    const cachedAvatars = buildLocalAvatarMap(curatedMembers, snapshotMembers, domMembers);

    const baseline = mergeMembers({
      publicMembers: snapshotPublic,
      manualMembers,
      cachedAvatars,
    });
    if (!liveSynced && baseline.length) {
      renderMembers(baseline);
      if (memberSync && snapshotPayload?.syncedAt) {
        const formatted = formatSyncDate(snapshotPayload.syncedAt);
        if (formatted) memberSync.textContent = formatted;
      }
    }
    return {manualMembers, cachedAvatars};
  })();

  function isMembersRoute() {
    return parseRoute(location.hash) === 'members';
  }

  function syncLiveMembers() {
    if (liveSynced || livePromise) return livePromise;
    if (Date.now() - lastAttemptAt < RETRY_COOLDOWN_MS) return null;
    lastAttemptAt = Date.now();
    livePromise = (async () => {
      try {
        const [local, livePublic] = await Promise.all([
          localDataPromise,
          fetchGithubPublicMembers(),
        ]);
        const merged = mergeMembers({
          publicMembers: livePublic,
          manualMembers: local.manualMembers,
          cachedAvatars: local.cachedAvatars,
        });
        renderMembers(merged);
        if (memberSync) {
          const today = formatSyncDate(new Date());
          if (today) memberSync.textContent = today;
        }
        liveSynced = true;
      } catch {
        // Keep the pre-rendered/local snapshot on rate limit or network failure.
      } finally {
        livePromise = null;
      }
    })();
    return livePromise;
  }

  if (isMembersRoute()) syncLiveMembers();
  addEventListener('hashchange', () => {
    if (isMembersRoute()) syncLiveMembers();
  });
}
