/* Lyra · GitHub 同步（Git Data API）
   为什么不用 Contents API：它是「一个文件一次提交」，一部作品几十段就是几十次请求，
   很快就会撞限流。这里用 blob → tree → commit → ref，一次提交改完所有文件。
   冲突检测靠「上次同步的 commit sha」：远端 head 变了，就先问用户怎么合。 */

(function () {
  'use strict';

  const KEY = 'lyra/github';
  const API = 'https://api.github.com';

  function cfgGet() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { c = {}; }
    return {
      repo: c.repo || '',
      branch: c.branch || 'main',
      path: (c.path || 'lyra').replace(/^\/+|\/+$/g, ''),
      token: c.token || '',
      lastSha: c.lastSha || '',
      lastAt: c.lastAt || 0,
    };
  }

  function cfgSet(patch) {
    const next = Object.assign(cfgGet(), patch);
    localStorage.setItem(KEY, JSON.stringify(next));
    return next;
  }

  function splitRepo(repo) {
    const raw = String(repo == null ? '' : repo).trim();
    const m = raw.match(/^([\w.-]+)\/([\w.-]+)$/);
    if (!m) {
      /* 把实际拿到的值回显出来，便于判断是「空」还是「格式错」 */
      throw new Error('仓库格式不对：当前值是「' + raw + '」。应为 用户名/仓库名，例如 zhangsan/my-notes');
    }
    return { owner: m[1], name: m[2] };
  }

  async function api(path, opt = {}) {
    const c = cfgGet();
    const headers = { accept: 'application/vnd.github+json' };
    if (c.token) headers.authorization = 'Bearer ' + c.token;
    if (opt.body) headers['content-type'] = 'application/json';
    const res = await fetch(API + path, {
      method: opt.method || 'GET',
      headers,
      body: opt.body ? JSON.stringify(opt.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      let msg = (data && data.message) || res.status + ' ' + res.statusText;
      if (res.status === 401) msg = '令牌无效或已过期（401）';
      if (res.status === 403) msg = '没有权限或触发限流（403）：' + msg;
      if (res.status === 404) msg = '找不到仓库或分支（404）：' + msg;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /* 读 ref 用 heads/x，改 ref 用 refs/heads/x —— 这两个前缀不一样，写错就是 404 */
  const seg = (branch) => String(branch).split('/').map(encodeURIComponent).join('/');
  const refGetPath = (branch) => 'heads/' + seg(branch);
  const refUpdatePath = (branch) => 'refs/heads/' + seg(branch);

  async function headSha(branch) {
    const c = cfgGet();
    const { owner, name } = splitRepo(c.repo);
    const b = branch || c.branch;
    const d = await api(`/repos/${owner}/${name}/git/ref/${refGetPath(b)}`);
    return { sha: d.object.sha, owner, name, branch: b };
  }

  async function treeOf(sha) {
    const c = cfgGet();
    const { owner, name } = splitRepo(c.repo);
    const d = await api(`/repos/${owner}/${name}/git/trees/${sha}?recursive=1`);
    return d.tree || [];
  }

  async function readBlob(sha) {
    const c = cfgGet();
    const { owner, name } = splitRepo(c.repo);
    const d = await api(`/repos/${owner}/${name}/git/blobs/${sha}`);
    const raw = d.encoding === 'base64'
      ? decodeURIComponent(escape(atob(String(d.content).replace(/\s/g, ''))))
      : d.content;
    return raw;
  }

  async function writeBlobs(files) {
    const c = cfgGet();
    const { owner, name } = splitRepo(c.repo);
    const out = [];
    const queue = files.slice();
    const work = async () => {
      while (queue.length) {
        const f = queue.shift();
        const d = await api(`/repos/${owner}/${name}/git/blobs`, {
          method: 'POST',
          body: { content: f.content, encoding: 'utf-8' },
        });
        out.push({ path: f.path, mode: '100644', type: 'blob', sha: d.sha });
      }
    };
    await Promise.all([work(), work(), work(), work()]);
    return out;
  }

  /* 一次提交：files=[{path,content}]，deletes=[path] */
  async function commit(files, deletes, message, opts = {}) {
    const c = cfgGet();
    const { owner, name } = splitRepo(c.repo);
    const head = opts.parentSha || (await headSha()).sha;
    const baseTree = (await api(`/repos/${owner}/${name}/git/trees/${head}`)).sha;

    const entries = await writeBlobs(files);
    (deletes || []).forEach((p) => entries.push({ path: p, mode: '100644', type: 'blob', sha: null }));

    const t = await api(`/repos/${owner}/${name}/git/trees`, {
      method: 'POST',
      body: { base_tree: baseTree, tree: entries },
    });
    const cm = await api(`/repos/${owner}/${name}/git/commits`, {
      method: 'POST',
      body: { message, tree: t.sha, parents: [head] },
    });
    await api(`/repos/${owner}/${name}/git/${refUpdatePath(c.branch)}`, {
      method: 'PATCH',
      body: { sha: cm.sha, force: false },
    });
    return { sha: cm.sha, parent: head, files: files.length, deletes: (deletes || []).length };
  }

  async function test() {
    const c = cfgGet();
    const { owner, name } = splitRepo(c.repo);
    const repo = await api(`/repos/${owner}/${name}`);
    let branch = c.branch;
    let head;
    try {
      head = await headSha(branch);
    } catch (e) {
      // 分支名猜错了很常见（main / master），自动退回仓库默认分支
      if (e.status === 404 && repo.default_branch && repo.default_branch !== branch) {
        branch = repo.default_branch;
        head = await headSha(branch);
      } else {
        throw e;
      }
    }
    return { repo: repo.full_name, private: repo.private, branch, sha: head.sha, defaultBranch: repo.default_branch };
  }

  window.LyraGitHub = { cfgGet, cfgSet, api, headSha, treeOf, readBlob, commit, test, splitRepo };
})();
