/**
 * Google sign-in for Drive access via Google Identity Services (token model).
 * The access token (valid ~1 h) is kept in localStorage so a TV reload does not require a new
 * sign-in; it is refreshed with a user gesture (e.g. when starting an episode).
 */

import { GOOGLE_CLIENT_ID, driveMode, driveScope } from '../config';

interface StoredToken {
  token: string;
  expires: number;
  scope: string;
}

/* Minimal typings for the parts of GIS we use. */
interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}
interface TokenClient {
  requestAccessToken(opts?: { prompt?: string }): void;
}
declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient(cfg: {
            client_id: string;
            scope: string;
            callback: (r: TokenResponse) => void;
            error_callback?: (e: { type: string; message?: string }) => void;
          }): TokenClient;
          revoke(token: string, done?: () => void): void;
        };
      };
    };
  }
}

const KEY = 'm2ts.token';

export function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Nie udało się załadować ${src}`));
    document.head.appendChild(s);
  });
}

function read(): StoredToken | null {
  try {
    const t = JSON.parse(localStorage.getItem(KEY) ?? 'null') as StoredToken | null;
    return t && t.scope === driveScope(driveMode()) ? t : null;
  } catch {
    return null;
  }
}

export const auth = {
  /** Valid token (with at least `minValidity` seconds left) or null. */
  token(minValidity = 60): string | null {
    const t = read();
    return t && t.expires - Date.now() > minValidity * 1000 ? t.token : null;
  },

  /** True if the user signed in before (a refresh will usually not need a password). */
  get known(): boolean {
    try {
      return !!localStorage.getItem(KEY);
    } catch {
      return false;
    }
  },

  /** Seconds until the stored token expires (0 if none). */
  remaining(): number {
    const t = read();
    return t ? Math.max(0, (t.expires - Date.now()) / 1000) : 0;
  },

  /**
   * Requests a token. Must be called from a user gesture (it opens Google's popup).
   * `prompt: ''` re-uses an existing grant without showing the consent screen.
   */
  async signIn(prompt: '' | 'consent' | 'select_account' = ''): Promise<string> {
    await loadScript('https://accounts.google.com/gsi/client');
    const scope = driveScope(driveMode());
    return new Promise<string>((resolve, reject) => {
      const client = window.google!.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope,
        callback: (r) => {
          if (r.error || !r.access_token) return reject(new Error(r.error_description || r.error || 'Logowanie przerwane'));
          const stored: StoredToken = { token: r.access_token, expires: Date.now() + (r.expires_in ?? 3600) * 1000, scope };
          try {
            localStorage.setItem(KEY, JSON.stringify(stored));
          } catch {
            /* ignore */
          }
          resolve(r.access_token);
        },
        error_callback: (e) => reject(new Error(e.type === 'popup_closed' ? 'Okno logowania zamknięte' : e.message || e.type)),
      });
      client.requestAccessToken({ prompt });
    });
  },

  /** A token valid for at least `minValidity` s, refreshing it (needs a user gesture) if necessary. */
  async ensure(minValidity: number): Promise<string> {
    return this.token(minValidity) ?? this.signIn(this.known ? '' : 'select_account');
  },

  signOut(): void {
    const t = read();
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
    if (t) window.google?.accounts.oauth2.revoke(t.token);
  },
};
