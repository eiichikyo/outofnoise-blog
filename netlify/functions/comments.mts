import type { Context, Config } from '@netlify/functions';
import { getStore } from '@netlify/blobs';

const MAX_NAME = 30;
const MAX_BODY = 500;
const MAX_EMAIL = 100;
const ID_RE = /^[\w-]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Comment {
  id: string;
  parentId: string | null;
  replyTo: string | null;
  name: string;
  email: string | null;   // 選填，只有管理員可見
  body: string;
  createdAt: string;
}

// 管理員驗證：請求標頭需帶 Authorization: Bearer <ADMIN_TOKEN>
function isAdmin(req: Request): boolean {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return false;
  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return token.length > 0 && token === expected;
}

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url);
  const slug = url.searchParams.get('slug') ?? '';

  if (!slug || slug.length > 200 || /[\/\\\s\x00-\x1f]/.test(slug)) {
    return Response.json({ error: 'invalid slug' }, { status: 400 });
  }

  const store = getStore({ name: 'comments', consistency: 'strong' });
  const prefix = `${encodeURIComponent(slug)}/`;
  const admin = isAdmin(req);

  // 讀取留言
  if (req.method === 'GET') {
    const { blobs } = await store.list({ prefix });
    const items = await Promise.all(
      blobs.map((b) => store.get(b.key, { type: 'json' }) as Promise<Comment | null>)
    );
    const comments = items
      .filter((c): c is Comment => c !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      // 非管理員不回傳 email
      .map((c) => (admin ? c : { ...c, email: null }));

    return Response.json({ comments, admin });
  }

  // 新增留言或回覆
  if (req.method === 'POST') {
    let data: {
      name?: unknown;
      email?: unknown;
      body?: unknown;
      website?: unknown;
      parentId?: unknown;
    };
    try {
      data = await req.json();
    } catch {
      return Response.json({ error: 'invalid json' }, { status: 400 });
    }

    // 蜜罐欄位：機器人會填寫，填了就假裝成功但不儲存
    if (typeof data.website === 'string' && data.website.trim() !== '') {
      return Response.json({ ok: true }, { status: 201 });
    }

    const name = typeof data.name === 'string' ? data.name.trim() : '';
    const body = typeof data.body === 'string' ? data.body.trim() : '';
    const email = typeof data.email === 'string' ? data.email.trim() : '';

    if (!name) {
      return Response.json({ error: '請填寫暱稱' }, { status: 400 });
    }
    if (!body) {
      return Response.json({ error: '內容不可為空' }, { status: 400 });
    }
    if (body.length > MAX_BODY || name.length > MAX_NAME) {
      return Response.json({ error: '內容或暱稱過長' }, { status: 400 });
    }
    if (email && (email.length > MAX_EMAIL || !EMAIL_RE.test(email))) {
      return Response.json({ error: 'email 格式不正確' }, { status: 400 });
    }

    let parentId: string | null = null;
    let replyTo: string | null = null;
    if (data.parentId !== undefined && data.parentId !== null && data.parentId !== '') {
      if (typeof data.parentId !== 'string' || !ID_RE.test(data.parentId)) {
        return Response.json({ error: '回覆對象無效' }, { status: 400 });
      }
      const parent = (await store.get(`${prefix}${data.parentId}`, { type: 'json' })) as Comment | null;
      if (!parent) {
        return Response.json({ error: '要回覆的留言不存在' }, { status: 400 });
      }
      // 只支援兩層：回覆回覆時，掛到頂層留言下，並記錄被回覆者
      parentId = parent.parentId ?? parent.id;
      replyTo = parent.name;
    }

    const id = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const comment: Comment = {
      id,
      parentId,
      replyTo,
      name,
      email: email || null,
      body,
      createdAt: new Date().toISOString(),
    };

    await store.setJSON(`${prefix}${id}`, comment);
    return Response.json({ comment: { ...comment, email: null } }, { status: 201 });
  }

  // 刪除留言（僅管理員）
  if (req.method === 'DELETE') {
    if (!admin) {
      return Response.json({ error: '無權限' }, { status: 401 });
    }

    const id = url.searchParams.get('id') ?? '';
    if (!ID_RE.test(id)) {
      return Response.json({ error: '留言 id 無效' }, { status: 400 });
    }

    const target = (await store.get(`${prefix}${id}`, { type: 'json' })) as Comment | null;
    if (!target) {
      return Response.json({ error: '留言不存在' }, { status: 404 });
    }

    const keys = [`${prefix}${id}`];

    // 刪除頂層留言時，一併刪除底下的回覆
    if (!target.parentId) {
      const { blobs } = await store.list({ prefix });
      const entries = await Promise.all(
        blobs.map(async (b) => ({
          key: b.key,
          comment: (await store.get(b.key, { type: 'json' })) as Comment | null,
        }))
      );
      for (const e of entries) {
        if (e.comment?.parentId === id) keys.push(e.key);
      }
    }

    await Promise.all(keys.map((k) => store.delete(k)));
    return Response.json({ deleted: keys.length });
  }

  return new Response('Method Not Allowed', { status: 405 });
};

export const config: Config = {
  path: '/api/comments',
};