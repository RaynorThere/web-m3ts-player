/** Public Google client configuration (none of these values are secrets). */

export const GOOGLE_CLIENT_ID = '460758318624-2n1ftlbec6am34uai4do99gg9o139l9q.apps.googleusercontent.com';
/** Google Cloud project number, used as the Picker "app id" so picked files are granted to this app. */
export const GOOGLE_APP_ID = '460758318624';
/** Browser API key restricted to the Picker API and this site's origins; injected at build time. */
export const GOOGLE_API_KEY: string = import.meta.env.VITE_GOOGLE_API_KEY ?? '';

export type DriveMode = 'file' | 'readonly';

/**
 * 'file' (default): the app only sees files picked in Google Picker.
 * 'readonly': the app may browse the whole Drive (for an account that holds only media).
 * Switch with ?drive=readonly / ?drive=file (remembered).
 */
export function driveMode(): DriveMode {
  const q = new URLSearchParams(location.search).get('drive');
  try {
    if (q === 'readonly' || q === 'file') localStorage.setItem('m2ts.driveMode', q);
    return (localStorage.getItem('m2ts.driveMode') as DriveMode) || 'file';
  } catch {
    return q === 'readonly' ? 'readonly' : 'file';
  }
}

export function driveScope(mode: DriveMode): string {
  return mode === 'readonly' ? 'https://www.googleapis.com/auth/drive.readonly' : 'https://www.googleapis.com/auth/drive.file';
}
