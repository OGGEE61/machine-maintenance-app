import { NextResponse, type NextRequest } from 'next/server';
import { clearWrongSitePasswords, clientKey, recordWrongSitePassword, siteLoginState } from '@/lib/rate-limit';

// Whole site behind one password while the app is a demo. Visitors get a login page asking only for
// the password, which must equal SITE_PASSWORD (if it is not set, nobody gets in). The right password
// sets a session cookie for 30 days; the cookie holds a hash of the password, so changing
// SITE_PASSWORD logs everyone out. Scripts and tests may send it as Basic auth instead (any username).
// 4 wrong passwords lock that connection out for 24 hours. The admin PIN still applies on top.
const LOGIN_PATH = '/site-login';
const SESSION_COOKIE = 'site_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;
const TITLE = 'Machine Maintenance App';

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const isLogin = pathname === LOGIN_PATH && request.method === 'POST';
  const password = process.env.SITE_PASSWORD;
  const session = password ? await sha256Hex(`machine-maintenance-app:${password}`) : null;
  if (!isLogin && session && request.cookies.get(SESSION_COOKIE)?.value === session) return NextResponse.next();

  const header = request.headers.get('authorization') ?? '';
  if (!isLogin && !header.startsWith('Basic ')) return loginPage(pathname + search);

  const form = isLogin ? await request.formData().catch(() => null) : null;
  const next = isLogin ? safeNext(form?.get('next')) : pathname + search;
  const given = isLogin ? String(form?.get('password') ?? '') : basicPassword(header);

  const key = `site:${clientKey(request)}`;
  // If the database is unreachable, the password is still required; only the lockout pauses.
  const state = await siteLoginState(key).catch(logGuardError);
  if (state?.lockedUntil) return lockedOut(next, state.lockedUntil);

  if (password && given === password) {
    if (state?.hasFailures) await clearWrongSitePasswords(key).catch(logGuardError);
    if (!isLogin) return NextResponse.next();
    const response = NextResponse.redirect(new URL(next, request.url), 303);
    response.cookies.set(SESSION_COOKIE, session!, {
      maxAge: SESSION_MAX_AGE, path: '/', httpOnly: true, secure: true, sameSite: 'lax',
    });
    return response;
  }
  const nowLockedUntil = await recordWrongSitePassword(key).catch(logGuardError);
  return nowLockedUntil ? lockedOut(next, nowLockedUntil) : loginPage(next, 'Wrong password. Try again.');
}

function basicPassword(header: string): string {
  try {
    const decoded = atob(header.slice(6));
    return decoded.slice(decoded.indexOf(':') + 1);
  } catch {
    return '';
  }
}

async function sha256Hex(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Only same-site paths, so the form cannot send visitors elsewhere
function safeNext(value: FormDataEntryValue | null | undefined): string {
  const next = String(value ?? '/');
  return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
}

function lockedOut(next: string, until: Date) {
  return loginPage(next, `Too many wrong passwords from your connection. Try again after ${until.toUTCString()}.`, 429, {
    'Retry-After': String(Math.ceil((until.getTime() - Date.now()) / 1000)),
  });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function loginPage(next: string, error = '', status = 401, headers: Record<string, string> = {}) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex">
  <title>${TITLE}</title>
  <style>
    :root { --bg: #000; --text: #fff; --muted: #888; --border: #222; --error: #f87171; }
    @media (prefers-color-scheme: light) {
      :root { --bg: #fff; --text: #000; --muted: #666; --border: #e5e5e5; --error: #b91c1c; }
    }
    * { box-sizing: border-box; margin: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg);
      color: var(--text); min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; line-height: 1.6; }
    main { width: 100%; max-width: 360px; }
    h1 { font-size: 1.25rem; font-weight: 600; letter-spacing: -0.02em; margin-bottom: 0.35rem; }
    p { color: var(--muted); font-size: 0.93rem; margin-bottom: 1.5rem; }
    label { display: block; font-size: 0.82rem; color: var(--muted); margin-bottom: 0.4rem; }
    input, button { width: 100%; font: inherit; padding: 0.65rem 0.8rem; border-radius: 6px; }
    input { background: var(--bg); color: var(--text); border: 1px solid var(--border); margin-bottom: 0.75rem; }
    input:focus-visible, button:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
    button { background: var(--text); color: var(--bg); border: 0; font-weight: 600; cursor: pointer; }
    .error { color: var(--error); font-size: 0.85rem; margin: -0.25rem 0 0.75rem; }
  </style>
</head>
<body>
  <main>
    <h1>${TITLE}</h1>
    <p>This demo is password-protected.</p>
    <form method="post" action="${LOGIN_PATH}">
      <input type="hidden" name="next" value="${escapeHtml(next)}">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus
        ${error ? 'aria-invalid="true" aria-describedby="error"' : ''}>
      ${error ? `<div class="error" id="error" role="alert">${escapeHtml(error)}</div>` : ''}
      <button type="submit">Enter</button>
    </form>
  </main>
</body>
</html>`;
  return new NextResponse(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function logGuardError(error: unknown): null {
  console.error('[site password] lockout check failed', error);
  return null;
}
