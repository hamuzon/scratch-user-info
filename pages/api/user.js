// pages/api/user.js

const SCRATCH_API_BASE = 'https://api.scratch.mit.edu';
const PROJECT_LIMIT = 10;

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const body = await parseRequestBody(req, res);
  if (!body) {
    return;
  }

  const rawInput = String(body.username || '').trim();
  if (!rawInput) {
    return res.status(400).json({ error: 'username is required' });
  }

  try {
    const resolvedUsername = await resolveUsername(rawInput);
    if (!resolvedUsername) {
      return res.status(400).json({ error: 'username is required' });
    }

    const encodedUsername = encodeURIComponent(resolvedUsername);
    const requestedPage = Math.max(1, Math.floor(Number(body.page)) || 1);

    const userRes = await fetch(`${SCRATCH_API_BASE}/users/${encodedUsername}`);

    if (!userRes.ok) {
      return res.status(404).json({ error: 'User not found' });
    }

    const messageCountPromise = getMessageCount(resolvedUsername);
    const userInfo = await userRes.json();
    let projectCount = getProjectCount(userInfo);

    // Scratch API が project_count を返さない場合はプロジェクト一覧を全ページ取得してカウント
    if (projectCount === null) {
      projectCount = await getTotalProjectCount(encodedUsername);
    }

    const totalPages = getTotalPages(projectCount);
    let page = totalPages !== null ? Math.min(requestedPage, totalPages) : requestedPage;
    let rawProjects = await fetchProjectsPage(encodedUsername, page);

    if (totalPages === null && requestedPage > 1 && rawProjects.length === 0) {
      page = await findLastProjectPage(encodedUsername, requestedPage);
      rawProjects = page === requestedPage ? rawProjects : await fetchProjectsPage(encodedUsername, page);
    }

    const projects = rawProjects.map((project) => ({
      id: project.id,
      title: project.title,
      instructions: project.instructions,
      description: project.description,
      published_date: formatDatetime(project.history?.shared),
      modified_date: formatDatetime(project.history?.modified),
    }));
    const messageCountResult = await messageCountPromise;

    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    return res.status(200).json({
      user_info: userInfo,
      projects,
      project_count: projectCount,
      message_count: messageCountResult.count,
      message_count_error: messageCountResult.error,
      current_page: page,
      requested_page: requestedPage,
      total_pages: totalPages,
      resolved_username: resolvedUsername,
    });
  } catch (error) {
    console.error('API Handler Error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function getMessageCount(username) {
  try {
    const response = await fetch(
      `${SCRATCH_API_BASE}/users/${encodeURIComponent(username)}/messages/count`,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
        },
      }
    );
    if (!response.ok) {
      throw new Error(`Scratch messages/count returned ${response.status}`);
    }

    const data = await response.json();
    if (!Number.isInteger(data?.count) || data.count < 0) {
      throw new Error('Scratch messages/count returned an invalid count');
    }

    return { count: data.count, error: false };
  } catch (error) {
    console.error('Failed to fetch Scratch message count:', error);
    return { count: null, error: true };
  }
}

async function parseRequestBody(req, res) {
  let body = req.body;

  if (body == null) {
    body = await readRawBody(req);
  }

  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      res.status(400).json({ error: 'Invalid JSON' });
      return null;
    }
  }

  if (body && typeof body === 'object') {
    return body;
  }

  return {};
}

async function readRawBody(req) {
  if (!req || typeof req.on !== 'function') {
    return '';
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function getTotalProjectCount(encodedUsername) {
  const countLimit = 40;
  let total = 0;

  while (true) {
    const res = await fetch(
      `${SCRATCH_API_BASE}/users/${encodedUsername}/projects?limit=${countLimit}&offset=${total}`
    );
    if (!res.ok) return total;

    const pageProjects = await res.json();
    if (!Array.isArray(pageProjects) || pageProjects.length === 0) return total;

    total += pageProjects.length;
    if (pageProjects.length < countLimit) return total;
  }
}

async function fetchProjectsPage(encodedUsername, page) {
  const offset = (page - 1) * PROJECT_LIMIT;
  const projectsRes = await fetch(`${SCRATCH_API_BASE}/users/${encodedUsername}/projects?limit=${PROJECT_LIMIT}&offset=${offset}`);
  return projectsRes.ok ? projectsRes.json() : [];
}

async function findLastProjectPage(encodedUsername, requestedPage) {
  let low = 1;
  let high = requestedPage - 1;
  let lastPage = 1;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const projects = await fetchProjectsPage(encodedUsername, mid);

    if (projects.length > 0) {
      lastPage = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return lastPage;
}

async function resolveUsername(input) {
  const trimmed = input.trim();
  const normalized = trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/^\/+/, '')
    .replace(/(^|\/)@/g, '$1');

  const scratchUserMatch = normalized.match(/^(?:scratch\.mit\.edu\/)?users\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/i);
  if (scratchUserMatch?.[1]) {
    return scratchUserMatch[1];
  }

  const scratchApiUserMatch = normalized.match(/^(?:api\.scratch\.mit\.edu\/)?users\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/i);
  if (scratchApiUserMatch?.[1]) {
    return scratchApiUserMatch[1];
  }

  const scratchProjectMatch = normalized.match(/^(?:scratch\.mit\.edu\/)?projects\/(\d+)(?:[/?#].*)?$/i);
  if (scratchProjectMatch?.[1]) {
    return getProjectAuthorUsername(scratchProjectMatch[1]);
  }

  const turboWarpProjectMatch = normalized.match(/^(?:turbowarp\.org\/)?(\d+)(?:[/?#].*)?$/i);
  if (turboWarpProjectMatch?.[1]) {
    return getProjectAuthorUsername(turboWarpProjectMatch[1]);
  }

  const singleSegmentMatch = normalized.match(/^([A-Za-z0-9_-]{3,20})(?:[/?#].*)?$/);
  if (singleSegmentMatch?.[1]) {
    const candidate = singleSegmentMatch[1];

    if (/^\d+$/.test(candidate)) {
      // It might be a project ID, let's check it in parallel with treating it as a username
      const [authorFromProject, candidateExists] = await Promise.all([
        getProjectAuthorUsername(candidate),
        fetch(`${SCRATCH_API_BASE}/users/${encodeURIComponent(candidate)}`).then(r => r.ok)
      ]);
      
      if (candidateExists) return candidate;
      return authorFromProject || candidate;
    }

    return candidate;
  }

  return '';
}

async function getProjectAuthorUsername(projectId) {
  const projectRes = await fetch(`${SCRATCH_API_BASE}/projects/${projectId}`);
  if (!projectRes.ok) {
    return '';
  }

  const project = await projectRes.json();
  return project?.author?.username || '';
}

function getProjectCount(userInfo) {
  if (!userInfo) return null;

  return (
    userInfo?.profile?.stats?.project_count ??
    userInfo?.profile?.stats?.projects ??
    userInfo?.profile?.statistics?.project_count ??
    userInfo?.profile?.statistics?.projects ??
    userInfo?.stats?.project_count ??
    userInfo?.project_count ??
    null
  );
}

function getTotalPages(projectCount) {
  if (typeof projectCount !== 'number' || Number.isNaN(projectCount)) {
    return null;
  }

  return Math.max(1, Math.ceil(projectCount / PROJECT_LIMIT));
}

function formatDatetime(datetimeString) {
  try {
    const date = new Date(datetimeString);
    return date.toLocaleString('ja-JP', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '不明';
  }
}
